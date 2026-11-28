package com.ysplayer.server;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import com.ysplayer.LogUtil;
import com.ysplayer.parser.CnrRadioParser;
import com.ysplayer.parser.Crypto;
import com.ysplayer.parser.CztvParser;
import com.ysplayer.parser.LocalHttpProxy;
import com.ysplayer.parser.ParseResult;
import com.ysplayer.parser.ParserManager;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.net.InetSocketAddress;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/**
 * PCLive1.5 本地 Java 解析服务（桌面端专属）。
 *
 * 用 JDK 自带 com.sun.net.httpserver 起一个轻量 HTTP 服务，把共享模块
 * （shared-java）暴露给 Electron 主进程调用。安卓端不引用本类，因此
 * 可安全使用桌面 JVM 专属 API。
 *
 * 接口：
 *   GET  /health           -> {"status":"ok","parsers":N}
 *   POST /parse            body {"url":"...","userAgent":"..."}
 *                          -> 成功 {"success":true,"url":..,"title":..,"quality":..,
 *                                 "headers":{..},"audioOnly":..,"qualities":[..]}
 *                          -> 失败 {"success":false,"error":"..."}
 *   POST /clear-cache      -> {"success":true}
 *   GET  /channel-list?ua=..          -> {"success":true,"channels":[{id,name,streamUrl}]}
 *   POST /sign-segment     body {"site":"cztv","playlist":"...","segment":"..."} -> {"success":true,"url":"..."}
 *   GET  /sign-salt?site=cztv         -> {"success":true,"salt":"..."}
 */
public final class ParseServer {

    private static final String TAG = "ParseServer";
    private static final long PARSE_TIMEOUT_MS = 45000L;
    private static final int MAX_BODY = 1024 * 1024;

    // 央广广播频道列表 UA 兜底值（桥接层通常显式传入桌面 UA）。
    private static final String DEFAULT_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            + "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

    // 通用流代理注册表：桌面端 stream-proxy 为任意站点流创建 LocalHttpProxy 后在此登记，
    // 便于按 proxyId 释放。共享 Java 侧（各 Parser 内部）仍各自持有实例，不经过本表。
    private static final Map<String, LocalHttpProxy> sProxies = new ConcurrentHashMap<>();
    private static final AtomicLong sProxySeq = new AtomicLong(0);

    private ParseServer() {
    }

    public static void main(String[] args) throws IOException {
        int port = 17800;
        if (args.length > 0) {
            try {
                port = Integer.parseInt(args[0].trim());
            } catch (NumberFormatException ignored) {
            }
        }
        LogUtil.init();
        ParserManager manager = ParserManager.getInstance();
        LogUtil.i(TAG + ": starting shared-java parse server on port " + port);

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        // 有界队列 + 背压：解析在站点上游挂起时可能长时间占用线程，固定 4 线程 + 无界队列
        // 会被高频 forceRefresh 打满并无限堆积，导致 /clear-cache 等快请求也无法执行、全局超时。
        // 扩到最多 16 线程、队列上限 64，队列满后由提交线程直接执行（CallerRunsPolicy）产生背压，
        // 避免无界堆积；配合各 Parser 短超时，被卡死的解析不再长期独占线程。
        ExecutorService pool = new ThreadPoolExecutor(
                4, 16, 60L, TimeUnit.SECONDS,
                new LinkedBlockingQueue<Runnable>(64),
                new ThreadPoolExecutor.CallerRunsPolicy());
        server.setExecutor(pool);

        server.createContext("/health", ex -> handleHealth(ex, manager));
        server.createContext("/parse", ex -> handleParse(ex, manager));
        server.createContext("/clear-cache", ex -> handleClearCache(ex, manager));
        server.createContext("/channel-list", ex -> handleChannelList(ex));
        server.createContext("/sign-segment", ex -> handleSignSegment(ex));
        server.createContext("/sign-salt", ex -> handleSignSalt(ex));
        server.createContext("/create-proxy", ex -> handleCreateProxy(ex));
        server.createContext("/close-proxy", ex -> handleCloseProxy(ex));

        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            server.stop(0);
            pool.shutdownNow();
            LogUtil.close();
        }));

        server.start();
        LogUtil.i(TAG + ": parse server ready at http://127.0.0.1:" + port);
    }

    private static void handleHealth(HttpExchange ex, ParserManager manager) throws IOException {
        JSONObject out = new JSONObject();
        out.put("status", "ok");
        out.put("parsers", manager.getParsers().size());
        writeJson(ex, 200, out);
    }

    private static void handleClearCache(HttpExchange ex, ParserManager manager) throws IOException {
        manager.clearAllCaches();
        JSONObject out = new JSONObject();
        out.put("success", true);
        writeJson(ex, 200, out);
    }

    // ==================== 桌面端站点扩展能力（共享代码不感知） ====================

    /** GET /channel-list?ua=... ：央广云听广播官方频道列表。 */
    private static void handleChannelList(HttpExchange ex) throws IOException {
        String ua = queryParam(ex, "ua");
        if (ua == null || ua.isEmpty()) ua = DEFAULT_UA;
        JSONArray channels = cnrFetchChannelList(ua);
        JSONObject out = new JSONObject();
        out.put("success", channels != null);
        out.put("channels", channels != null ? channels : new JSONArray());
        writeJson(ex, 200, out);
    }

    /** POST /sign-segment body {"site":"cztv","playlist":"...","segment":"..."} ：浙江新蓝网分片重签。 */
    private static void handleSignSegment(HttpExchange ex) throws IOException {
        JSONObject req;
        try {
            req = new JSONObject(readBody(ex));
        } catch (Exception e) {
            JSONObject out = new JSONObject();
            out.put("success", false);
            out.put("error", "invalid JSON body");
            writeJson(ex, 400, out);
            return;
        }
        String site = req.optString("site", "").trim();
        String playlist = req.optString("playlist", "").trim();
        String segment = req.optString("segment", "").trim();
        JSONObject out = new JSONObject();
        if (!"cztv".equals(site) || playlist.isEmpty() || segment.isEmpty()) {
            out.put("success", false);
            out.put("error", "unsupported site or missing params");
            writeJson(ex, 400, out);
            return;
        }
        String signed = cztvSignSegmentUrl(playlist, segment);
        out.put("success", signed != null);
        if (signed != null) {
            out.put("url", signed);
        } else {
            out.put("error", "sign failed (auth salt unavailable or invalid token)");
        }
        writeJson(ex, 200, out);
    }

    /** GET /sign-salt?site=cztv ：返回浙江新蓝网当前运行时签名盐（供桥接层同步重签分片）。 */
    private static void handleSignSalt(HttpExchange ex) throws IOException {
        String site = queryParam(ex, "site");
        JSONObject out = new JSONObject();
        String salt = null;
        if ("cztv".equals(site)) {
            try {
                Field f = CztvParser.class.getDeclaredField("sAuthSalt");
                f.setAccessible(true);
                salt = (String) f.get(null);
            } catch (Exception e) {
                salt = null;
            }
        }
        out.put("success", salt != null && !salt.isEmpty());
        out.put("salt", salt == null ? "" : salt);
        writeJson(ex, 200, out);
    }

    // ---- 通用流代理（桌面端 stream-proxy 统一接入 LocalHttpProxy） ----

    /**
     * POST /create-proxy body {"url":"...","headers":{...},"remoteHost":"..."}
     * 为任意站点流创建一个共享 Java LocalHttpProxy，返回本地代理地址。
     * 清单拉取与分片转发全部由 LocalHttpProxy 完成，桌面端仅需把本地地址交给播放器。
     */
    private static void handleCreateProxy(HttpExchange ex) throws IOException {
        JSONObject req;
        try {
            req = new JSONObject(readBody(ex));
        } catch (Exception e) {
            JSONObject out = new JSONObject();
            out.put("success", false);
            out.put("error", "invalid JSON body");
            writeJson(ex, 400, out);
            return;
        }
        String url = req.optString("url", "").trim();
        String remoteHost = req.optString("remoteHost", "").trim();
        JSONObject headersJson = req.optJSONObject("headers");
        JSONObject out = new JSONObject();
        if (url.isEmpty()) {
            out.put("success", false);
            out.put("error", "missing url");
            writeJson(ex, 400, out);
            return;
        }
        try {
            URL u = new URL(url);
            String host = remoteHost.isEmpty() ? u.getHost() : remoteHost;
            String base = url.substring(0, url.lastIndexOf('/') + 1);
            Map<String, String> headers = new HashMap<>();
            if (headersJson != null) {
                for (String k : headersJson.keySet()) {
                    String v = headersJson.optString(k);
                    if (v != null && !v.isEmpty()) {
                        headers.put(k, v);
                    }
                }
            }
            LocalHttpProxy proxy = new LocalHttpProxy(host, url, base, headers);
            proxy.start();
            String id = "p" + sProxySeq.incrementAndGet();
            sProxies.put(id, proxy);
            out.put("success", true);
            out.put("proxyId", id);
            out.put("proxyUrl", proxy.getLocalUrl());
            writeJson(ex, 200, out);
        } catch (Exception e) {
            LogUtil.e(TAG + ": create-proxy failed: " + e.getMessage());
            out.put("success", false);
            out.put("error", "create proxy failed: " + e.getMessage());
            writeJson(ex, 500, out);
        }
    }

    /** POST /close-proxy body {"proxyId":"p1"} ：释放通用流代理。 */
    private static void handleCloseProxy(HttpExchange ex) throws IOException {
        JSONObject req;
        try {
            req = new JSONObject(readBody(ex));
        } catch (Exception e) {
            JSONObject out = new JSONObject();
            out.put("success", false);
            out.put("error", "invalid JSON body");
            writeJson(ex, 400, out);
            return;
        }
        String id = req.optString("proxyId", "").trim();
        LocalHttpProxy proxy = sProxies.remove(id);
        if (proxy != null) {
            proxy.stop();
        }
        JSONObject out = new JSONObject();
        out.put("success", true);
        out.put("released", proxy != null);
        writeJson(ex, 200, out);
    }

    // ---- 反射适配（避免修改共享代码） ----

    /** 解析 URL query 中的单个参数。 */
    private static String queryParam(HttpExchange ex, String key) {
        String query = ex.getRequestURI().getRawQuery();
        if (query == null) return null;
        for (String pair : query.split("&")) {
            int eq = pair.indexOf('=');
            if (eq < 0) continue;
            if (key.equals(pair.substring(0, eq))) {
                try {
                    return URLDecoder.decode(pair.substring(eq + 1), "UTF-8");
                } catch (Exception e) {
                    return pair.substring(eq + 1);
                }
            }
        }
        return null;
    }

    /** 从 URL 对象解析 query 参数。 */
    private static String urlQueryParam(URL u, String key) {
        String q = u.getQuery();
        if (q == null) return null;
        for (String pair : q.split("&")) {
            int eq = pair.indexOf('=');
            if (eq < 0) continue;
            if (key.equals(pair.substring(0, eq))) {
                try {
                    return URLDecoder.decode(pair.substring(eq + 1), "UTF-8");
                } catch (Exception e) {
                    return pair.substring(eq + 1);
                }
            }
        }
        return null;
    }

    /**
     * 央广云听广播频道列表：反射调用共享代码 CnrRadioParser 的私有静态方法 ytGetChannels，
     * 并把私有嵌套类 RadioChannel 的字段读成 JSON。共享代码保持零改动。
     */
    private static JSONArray cnrFetchChannelList(String ua) {
        try {
            Method m = CnrRadioParser.class.getDeclaredMethod("ytGetChannels", String.class);
            m.setAccessible(true);
            List<?> list = (List<?>) m.invoke(null, ua);
            if (list == null) return new JSONArray();
            JSONArray arr = new JSONArray();
            for (Object ch : list) {
                JSONObject o = new JSONObject();
                o.put("id", readPrivateField(ch, "id"));
                o.put("name", readPrivateField(ch, "name"));
                o.put("streamUrl", readPrivateField(ch, "streamUrl"));
                arr.put(o);
            }
            return arr;
        } catch (Exception e) {
            LogUtil.w(TAG + ": cnr channel list via reflection failed: " + e.getMessage());
            return null;
        }
    }

    private static String readPrivateField(Object obj, String name) throws Exception {
        Field f = obj.getClass().getDeclaredField(name);
        f.setAccessible(true);
        Object v = f.get(obj);
        return v == null ? "" : String.valueOf(v);
    }

    /**
     * 浙江新蓝网分片重签：反射读取共享代码 CztvParser 运行时抓取的签名盐（sAuthSalt），
     * 按「清单 auth_key 时间戳 + 分片 pathname」重建 auth_key，签名算法与 CztvParser.signStreamUrl 一致。
     */
    private static String cztvSignSegmentUrl(String playlistUrl, String segmentPath) {
        try {
            Field f = CztvParser.class.getDeclaredField("sAuthSalt");
            f.setAccessible(true);
            String salt = (String) f.get(null);
            if (salt == null || salt.isEmpty()) return null;

            URL pl = new URL(playlistUrl);
            String authKey = urlQueryParam(pl, "auth_key");
            if (authKey == null) return null;
            int dash = authKey.indexOf('-');
            if (dash <= 0) return null;
            String timestamp = authKey.substring(0, dash);
            if (!timestamp.matches("\\d{10,16}")) return null;

            String digest = Crypto.md5(segmentPath + "-" + timestamp + "-0-0-" + salt);

            StringBuilder u = new StringBuilder(pl.getProtocol()).append("://").append(pl.getHost());
            if (pl.getPort() > 0) u.append(':').append(pl.getPort());
            u.append(segmentPath);
            u.append(segmentPath.contains("?") ? '&' : '?');
            u.append("auth_key=").append(timestamp).append("-0-0-").append(digest);
            return u.toString();
        } catch (Exception e) {
            LogUtil.w(TAG + ": cztv sign segment failed: " + e.getMessage());
            return null;
        }
    }

    private static void handleParse(HttpExchange ex, ParserManager manager) throws IOException {
        JSONObject req;
        try {
            req = new JSONObject(readBody(ex));
        } catch (Exception e) {
            JSONObject out = new JSONObject();
            out.put("success", false);
            out.put("error", "invalid JSON body");
            writeJson(ex, 400, out);
            return;
        }

        String url = req.optString("url", "").trim();
        String ua = req.optString("userAgent", "").trim();
        if (url.isEmpty()) {
            JSONObject out = new JSONObject();
            out.put("success", false);
            out.put("error", "missing url");
            writeJson(ex, 400, out);
            return;
        }

        final CountDownLatch latch = new CountDownLatch(1);
        final JSONObject[] holder = new JSONObject[1];

        try {
            manager.parse(url, ua, new ParseCallbackBridge(latch, holder));
            if (!latch.await(PARSE_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                JSONObject out = new JSONObject();
                out.put("success", false);
                out.put("error", "parse timeout");
                writeJson(ex, 504, out);
                return;
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            JSONObject out = new JSONObject();
            out.put("success", false);
            out.put("error", "interrupted");
            writeJson(ex, 500, out);
            return;
        }

        JSONObject result = holder[0];
        writeJson(ex, result == null ? 500 : 200, result == null
                ? new JSONObject().put("success", false).put("error", "no result") : result);
    }

    /** 把异步解析回调同步化，并统一序列化为响应 JSON。 */
    private static final class ParseCallbackBridge implements com.ysplayer.parser.ChannelParser.ParseCallback {
        private final CountDownLatch latch;
        private final JSONObject[] holder;

        ParseCallbackBridge(CountDownLatch latch, JSONObject[] holder) {
            this.latch = latch;
            this.holder = holder;
        }

        @Override
        public void onSuccess(ParseResult result) {
            try {
                JSONObject out = new JSONObject();
                out.put("success", true);
                if (result == null) {
                    out.put("url", JSONObject.NULL);
                } else {
                    out.put("url", result.getVideoUrl());
                    out.put("title", result.getTitle());
                    out.put("quality", result.getQuality());
                    out.put("audioOnly", result.isAudioOnly());

                    JSONObject headers = new JSONObject();
                    Map<String, String> h = result.getHeaders();
                    if (h != null) {
                        for (Map.Entry<String, String> en : h.entrySet()) {
                            headers.put(en.getKey(), en.getValue());
                        }
                    }
                    out.put("headers", headers);

                    JSONArray qualities = new JSONArray();
                    List<ParseResult.QualityOption> opts = result.getQualityOptions();
                    if (opts != null) {
                        for (ParseResult.QualityOption q : opts) {
                            JSONObject qo = new JSONObject();
                            qo.put("url", q.url);
                            qo.put("label", q.label);
                            qo.put("width", q.width);
                            qo.put("height", q.height);
                            qualities.put(qo);
                        }
                    }
                    out.put("qualities", qualities);
                }
                holder[0] = out;
            } catch (Throwable t) {
                LogUtil.e(TAG + ": serialize result failed", t);
                holder[0] = new JSONObject().put("success", false).put("error", "serialize failed");
            } finally {
                latch.countDown();
            }
        }

        @Override
        public void onError(String message) {
            holder[0] = new JSONObject().put("success", false).put("error", message);
            latch.countDown();
        }
    }

    private static String readBody(HttpExchange ex) throws IOException {
        try (InputStream in = ex.getRequestBody();
             ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int n;
            int total = 0;
            while ((n = in.read(buf)) != -1) {
                total += n;
                if (total > MAX_BODY) {
                    throw new IOException("body too large");
                }
                bos.write(buf, 0, n);
            }
            return new String(bos.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    private static void writeJson(HttpExchange ex, int code, JSONObject json) throws IOException {
        byte[] body = json.toString().getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        ex.sendResponseHeaders(code, body.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(body);
        }
    }
}