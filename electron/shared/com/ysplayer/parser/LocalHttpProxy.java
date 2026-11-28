package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

public class LocalHttpProxy {

    private static final String TAG = "LocalHttpProxy";
    private static final long M3U8_CACHE_MS = 500;

    /** TS 分片转换回调：传入原始 TS 字节，返回处理后的字节。 */
    public interface SegmentTransformer {
        byte[] transform(byte[] raw);
    }

    /** m3u8 清单内容提供器：绕过 HttpURLConnection，由外部（如隐藏 WebView 页面上下文）取回清单字节。 */
    public interface ManifestFetcher {
        byte[] fetchManifest();
    }

    /** URL 校验器：返回校验后的 URL，非法时返回 null（用于代理侧白名单，防止代理任意地址）。 */
    public interface UrlValidator {
        String validate(String url);
    }

    /** 清单 URL 刷新器：清单拉取失败（403/401/超时等，通常为 token 过期）时调用，返回重新签名后的 m3u8 URL，失败返回 null。 */
    public interface ManifestUrlRefresher {
        String refreshM3u8Url();
    }

    protected final String mRemoteHost;
    protected volatile String mM3u8Url;
    private final String mM3u8BaseUrl;
    private String mM3u8QuerySuffix;
    // 当前媒体清单（下钻后的最终清单）baseUrl（含 token 目录，末尾 /）与 query（含 ?）。
    // 分片代理 URL 只编码「文件名」，重建时按「当前 token 目录 + 文件名 + 清单 query」拼真实地址，
    // 使分片代理 URL 跨 token 稳定，避免 hls.js 因同 SN 分片 URL 跳变判 levelParsingError。
    protected String mMediaBaseUrl;
    protected String mMediaQuerySuffix = "";
    protected final Map<String, String> mRequestHeaders;
    protected SegmentTransformer mSegmentTransformer;
    protected ManifestFetcher mManifestFetcher;
    private UrlValidator mUrlValidator;
    private ManifestUrlRefresher mManifestUrlRefresher;

    // ---- 主动定时预签 ----
    // 短效签名站点（如齐鲁 k/t 签名约 5 分钟）token 到期后 CDN 会静默挂起请求（超时），
    // 若仅依赖「请求失败」被动续签，会出现「到期 → 卡顿 → 才续签」的必然延迟。
    // 因此支持按固定间隔主动刷新清单 URL（默认禁用），在 token 到期前提前换新。
    private ScheduledExecutorService mRefreshScheduler;
    private long mManifestRefreshIntervalMs = 0;

    // ---- 续签收敛（仅并发去重，不做冷却/指数退避） ----
    // 被动续签由「清单拉取失败」触发，多个客户端线程可能同时进入；这里用 mRefreshing
    // 保证同一时刻只有一个续签在跑，其余线程放弃本次（下次清单重载再试）。
    // 浏览器不存在「失败后强制冷却几十秒」的行为：旧实现的 2^(n-1) 指数退避会把 token
    // 失效后的恢复硬性推迟到 3s/6s/12s…最长 60s，直接表现为播放长时间卡住，故移除。
    private volatile boolean mRefreshing = false;

    private ServerSocket mServer;
    protected int mPort;
    private ExecutorService mExecutor;
    private Thread mAcceptThread;
    private volatile boolean mRunning;

    // 并发客户端线程数。
    // 原值 4 是致命瓶颈：HLS 播放器（ijkplayer/hls.js）起播会并发请求 4~6 个分片，
    // 而 acceptLoop 自身也占用这 4 个线程中的 1 个，实际只有 3 个可用，
    // 请求只能排队 → 首帧迟迟拿不到含 IDR 的分片（实测首帧 23.7 秒）。
    // 分片代理属于 IO 等待型任务（线程绝大部分时间在等 CDN 响应），线程数不是成本，
    // 因此放大到 16 并让 acceptLoop 独立成线程，彻底消除线程池排队。
    private static final int PROXY_WORKER_THREADS = 16;

    protected byte[] mM3u8Cache;
    protected long mLastM3u8Fetch;

    // ---- 上游取流：全部走 HttpURLConnection（浏览器标准） ----
    // 历史上央视频单独走了一条自研的 raw socket keep-alive 会话，属于非标准实现：
    // 它自建 SSL 连接、自解析 HTTP 响应、自管连接池，与其余频道的行为不一致。
    // 新版不再需要对央视频做额外的严格风控补偿，因此统一收敛到 HttpURLConnection：
    // 平台自带的连接池（Android 为 Conscrypt + 原生 keep-alive，桌面为 JSSE）本身就
    // 对齐浏览器语义——同 host 多连接并发、响应体读完即归还复用、无全局排队。

    public LocalHttpProxy(String remoteHost, String m3u8Url,
                          String m3u8BaseUrl, Map<String, String> requestHeaders) {
        this.mRemoteHost = remoteHost;
        this.mM3u8Url = m3u8Url;
        this.mM3u8BaseUrl = m3u8BaseUrl.endsWith("/")
                ? m3u8BaseUrl : m3u8BaseUrl + "/";
        this.mRequestHeaders = requestHeaders;

        int qi = m3u8Url.indexOf('?');
        this.mM3u8QuerySuffix = (qi >= 0) ? m3u8Url.substring(qi) : "";
    }

    /** 设置 TS 分片转换器（如解密），传 null 则不做转换。 */
    public void setSegmentTransformer(SegmentTransformer transformer) {
        this.mSegmentTransformer = transformer;
    }

    /** 设置 m3u8 清单内容提供器（如隐藏 WebView），传 null 则回退到 HttpURLConnection 拉取。 */
    public void setManifestFetcher(ManifestFetcher fetcher) {
        this.mManifestFetcher = fetcher;
    }

    /** 设置 URL 校验器（白名单），传 null 则不做校验。 */
    public void setUrlValidator(UrlValidator validator) {
        this.mUrlValidator = validator;
    }

    /** 设置清单 URL 刷新器（短效签名 token 过期时重新签名），传 null 则不续签。 */
    public void setManifestUrlRefresher(ManifestUrlRefresher refresher) {
        this.mManifestUrlRefresher = refresher;
    }

    /** 设置主动预签间隔（毫秒），<=0 表示禁用（仅在请求失败时被动续签）。 */
    public void setManifestRefreshIntervalMs(long intervalMs) {
        this.mManifestRefreshIntervalMs = intervalMs;
    }

    public synchronized int start() throws IOException {
        if (mRunning) return mPort;
        mServer = new ServerSocket();
        mServer.setReuseAddress(true);
        mServer.bind(new InetSocketAddress("127.0.0.1", 0));
        mPort = mServer.getLocalPort();
        mExecutor = Executors.newFixedThreadPool(PROXY_WORKER_THREADS);
        mRunning = true;
        // acceptLoop 独立成线程：不能占用 worker 池名额，否则播放器可用的并发连接再少 1 个。
        mAcceptThread = new Thread(new Runnable() {
            @Override
            public void run() {
                acceptLoop();
            }
        }, "proxy-accept");
        mAcceptThread.setDaemon(true);
        mAcceptThread.start();
        // 主动预签改为懒启动：首个清单请求（serveM3u8）到达时才启动调度器，
        // 批量多频道站点只为「实际被播放」的线路启动预签，避免 N 个频道同时打上游。
        LogUtil.i(TAG + ": server started on port " + mPort);
        return mPort;
    }

    public synchronized void stop() {
        mRunning = false;
        stopProactiveRefresh();
        if (mExecutor != null) {
            mExecutor.shutdownNow();
            mExecutor = null;
        }
        if (mServer != null) {
            try { mServer.close(); } catch (IOException ignored) { }
            mServer = null;
        }
        mAcceptThread = null;
    }

    public String getLocalUrl() {
        return "http://127.0.0.1:" + mPort + "/proxy.m3u8";
    }

    private void acceptLoop() {
        while (mRunning) {
            try {
                final Socket client = mServer.accept();
                mExecutor.execute(new Runnable() {
                    @Override
                    public void run() {
                        handleClient(client);
                    }
                });
            } catch (IOException e) {
                if (mRunning) {
                    LogUtil.e(TAG + ": accept error: " + e.getMessage());
                }
            }
        }
    }

    private void handleClient(Socket client) {
        try {
            client.setSoTimeout(30000);
            InputStream in = new BufferedInputStream(client.getInputStream());
            OutputStream out = client.getOutputStream();

            String requestLine = readLine(in);
            if (requestLine == null || requestLine.isEmpty()) {
                client.close();
                return;
            }

            String[] parts = requestLine.split(" ");
            if (parts.length < 2) {
                client.close();
                return;
            }
            String method = parts[0];
            String path = parts[1];

            Map<String, String> reqHeaders = new HashMap<>();
            String line;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                int ci = line.indexOf(':');
                if (ci > 0) {
                    reqHeaders.put(line.substring(0, ci).trim().toLowerCase(),
                            line.substring(ci + 1).trim());
                }
            }

            if ("/proxy.m3u8".equals(path)) {
                serveM3u8(out);
            } else if (path.startsWith("/seg/")) {
                serveSegment(path, out);
            } else {
                sendNotFound(out);
            }

            client.close();
        } catch (Exception e) {
            LogUtil.e(TAG + ": client error: " + e.getMessage());
            try { client.close(); } catch (IOException ignored) { }
        }
    }

    protected void serveM3u8(OutputStream out) throws IOException {
        // 懒启动主动预签：首个清单请求才启动调度器，未播放线路不空跑预签。
        startProactiveRefresh();
        String body = prepareManifest();
        if (body == null) {
            sendNotFound(out);
            return;
        }
        String rewritten = rewriteManifest(body);
        sendResponse(out, 200, "OK", "application/vnd.apple.mpegurl",
                rewritten.getBytes("UTF-8"));
    }

    // 拉取清单 → 下钻到媒体播放列表，返回下钻后的原始清单文本；失败返回 null。
    // 同步更新 mMediaBaseUrl/mMediaQuerySuffix（token 目录），供分片按文件名重建。
    protected String prepareManifest() throws IOException {
        byte[] m3u8 = fetchM3u8();
        if (m3u8 == null) return null;
        String body = new String(m3u8, "UTF-8");

        // 央视频卫视频道经网页版 get_live_info 返回多码率主播放列表（#EXT-X-STREAM-INF），
        // IJK 无法识别变体清单，需下钻到第一条子清单（媒体播放列表）。
        // 下钻到媒体播放列表并同步记录媒体清单 token 目录（mMediaBaseUrl/mMediaQuerySuffix），
        // 供分片按「文件名 + 当前 token」重建，使分片代理 URL 跨 token 稳定。
        return drillDownAndUpdateMediaBase(body);
    }

    // 把下钻后的清单文本改写为「分片走本地代理」的清单文本。
    protected String rewriteManifest(String body) {
        String baseUrl = mMediaBaseUrl;
        String querySuffix = mMediaQuerySuffix;

        StringBuilder sb = new StringBuilder();
        for (String line : body.split("\r?\n")) {
            if (!line.startsWith("#") && !line.trim().isEmpty()) {
                String fullUrl;
                if (line.startsWith("http://") || line.startsWith("https://")) {
                    fullUrl = line;
                } else {
                    // 央视网 CDN 媒体清单中的分片可能是绝对路径（以 / 开头，相对于域名根），
                    // 直接 baseUrl + line 会把目录重复拼接（/ldncctvwbcd//ldncctvwbcd/...）→ 404。
                    // 用 resolveUrl 统一按 URL 规范解析相对/绝对路径。
                    fullUrl = resolveUrl(baseUrl, line);
                    if (!querySuffix.isEmpty() && !line.contains("?")) {
                        fullUrl += querySuffix;
                    }
                }
                if (mUrlValidator != null) {
                    String validated = mUrlValidator.validate(fullUrl);
                    if (validated == null) {
                        LogUtil.w(TAG + ": rejected non-whitelisted URL in manifest: " + fullUrl);
                        continue;
                    }
                    fullUrl = validated;
                }
                // 分片代理 URL 只编码「文件名」：续签换 token 后清单里同 SN 分片的文件名不变，
                // 代理 URL 跨 token 稳定，hls.js 不会因同 SN 分片 URL 跳变判 levelParsingError。
                // 但分片若自带与清单不同的独立 query（每片独立签名），必须完整编码保留其 query。
                String segFile = extractSegmentFileName(fullUrl);
                String segQuery = "";
                int sqi = fullUrl.indexOf('?');
                if (sqi >= 0) segQuery = fullUrl.substring(sqi);
                boolean independentQuery = !segQuery.equals(querySuffix);
                if (segFile == null || independentQuery) {
                    // 无法提取文件名或分片自带独立 query：回退完整编码，保持旧行为。
                    String encoded = HttpUtils.encodeUrl(fullUrl);
                    sb.append("http://127.0.0.1:").append(mPort)
                            .append("/seg/").append(encoded).append("\r\n");
                    continue;
                }
                String encoded = HttpUtils.encodeUrl(segFile);
                sb.append("http://127.0.0.1:").append(mPort)
                        .append("/seg/").append(encoded).append("\r\n");
            } else {
                sb.append(line).append("\r\n");
            }
        }
        return sb.toString();
    }

    // 从主播放列表文本中提取第一条变体（子清单）地址；非主清单返回 null。
    private String firstVariantUrl(String body, String baseUrl) {
        String[] lines = body.split("\r?\n");
        for (int i = 0; i < lines.length - 1; i++) {
            if (!lines[i].trim().startsWith("#EXT-X-STREAM-INF")) continue;
            for (int j = i + 1; j < lines.length; j++) {
                String t = lines[j].trim();
                if (t.isEmpty()) continue;
                if (t.startsWith("#")) continue;
                return resolveUrl(baseUrl, t);
            }
        }
        return null;
    }

    // 相对地址基于清单 URL 解析为绝对 URL（对齐 PCLive1.4 / iptv-main 主清单下钻）。
    private String resolveUrl(String base, String ref) {
        if (ref.startsWith("http://") || ref.startsWith("https://")) return ref;
        try {
            return new URL(new URL(base), ref).toString();
        } catch (Exception e) {
            String b = base;
            int qi = b.indexOf('?');
            if (qi >= 0) b = b.substring(0, qi);
            int slash = b.lastIndexOf('/');
            String dir = slash >= 0 ? b.substring(0, slash + 1) : b + "/";
            return dir + ref;
        }
    }

    // 拉取子清单（多级 m3u8 下钻）：与主清单一致走标准 HTTP 取流。
    private byte[] fetchManifestByUrl(String url) {
        HttpResult r = fetchUrlWithStatus(url, true);
        return (r != null && r.status == 200) ? r.body : null;
    }

    protected byte[] fetchM3u8() {
        long now = System.currentTimeMillis();
        if (mM3u8Cache != null && (now - mLastM3u8Fetch) < M3U8_CACHE_MS) {
            return mM3u8Cache;
        }
        byte[] result = doFetchM3u8();
        if (result != null) {
            return result;
        }

        // 报错重试第 1 层：普通重试（原 URL 直连再试一次）。
        // 针对瞬时网络抖动/CDN 偶发 5xx，不换 token，避免无谓触发续签。
        result = doFetchM3u8();
        if (result != null) {
            return result;
        }

        // 报错重试第 2 层：token 过期（403/401/404/超时/IOException）→ 重载完整解析换新鲜 token。
        // 覆盖「CDN 过期后静默挂起（超时）不返回 403」的场景。
        // 并发去重：同一时刻只允许一个线程续签，其余线程直接返回旧缓存（下次清单重载再试）。
        if (mManifestUrlRefresher != null && tryAcquireRefresh()) {
            try {
                String newUrl = mManifestUrlRefresher.refreshM3u8Url();
                if (newUrl != null && !newUrl.isEmpty() && !newUrl.equals(mM3u8Url)) {
                    updateM3u8Url(newUrl);
                    LogUtil.i(TAG + ": m3u8 fetch failed, re-signed and retrying");
                    byte[] refreshed = doFetchM3u8();
                    if (refreshed != null) {
                        return refreshed;
                    }
                }
            } catch (Exception e) {
                LogUtil.e(TAG + ": refresh failed: " + e.getMessage());
            } finally {
                mRefreshing = false;
            }
        }
        return mM3u8Cache;
    }

    // ---- 续签收敛实现 ----
    // 仅做并发去重：同一时刻最多一个续签在跑，避免多线程同时重签名打爆上游。
    // 不再有失败冷却/指数退避（浏览器没有这种行为，且冷却会直接拖长卡顿时长）。
    private boolean tryAcquireRefresh() {
        if (mRefreshing) return false;
        mRefreshing = true;
        return true;
    }

    protected byte[] doFetchM3u8() {
        if (mManifestFetcher != null) {
            try {
                byte[] body = mManifestFetcher.fetchManifest();
                if (body != null && body.length > 0) {
                    mLastM3u8Fetch = System.currentTimeMillis();
                    mM3u8Cache = body;
                    LogUtil.d(TAG + ": m3u8 fetched via manifest provider, " + body.length + " bytes");
                    return mM3u8Cache;
                }
            } catch (Exception e) {
                LogUtil.e(TAG + ": manifest provider failed: " + e.getMessage());
            }
            return null;
        }
        return doFetchM3u8ViaHttp();
    }

    // 仅做 HTTP 拉取清单，失败（含 403/401/超时/IOException）返回 null；续签统一由 fetchM3u8 处理。
    private byte[] doFetchM3u8ViaHttp() {
        HttpResult r = fetchUrlWithStatus(mM3u8Url, true);
        if (r == null || r.status != 200 || r.body == null) {
            LogUtil.e(TAG + ": m3u8 fetch failed, status=" + (r == null ? "null" : r.status));
            return null;
        }
        mM3u8Cache = r.body;
        mLastM3u8Fetch = System.currentTimeMillis();
        LogUtil.d(TAG + ": m3u8 refreshed, " + mM3u8Cache.length + " bytes");
        return mM3u8Cache;
    }

    /**
     * 标准 HTTP 取流：HttpURLConnection + 平台自带连接池（对齐浏览器行为）。
     * <ul>
     *   <li>分片只带 {@code Accept} 通配符头，分片内容不可变，不禁缓存；</li>
     *   <li>清单额外带 no-cache，保证拿到实时刷新的分片列表；</li>
     *   <li>响应体完整读完后不主动 disconnect，连接归还 keep-alive 池供后续请求复用；</li>
     *   <li>失败路径才断连（响应体未完整消费，连接上会残留数据，不能复用）。</li>
     * </ul>
     * 返回状态码 + 响应体；IO 异常返回 null。
     */
    protected HttpResult fetchUrlWithStatus(String url, boolean isManifest) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(15000);
            conn.setRequestProperty("Accept", isManifest
                    ? "application/vnd.apple.mpegurl,application/x-mpegurl,*/*" : "*/*");
            if (isManifest) {
                conn.setRequestProperty("Cache-Control", "no-cache, no-store");
                conn.setRequestProperty("Pragma", "no-cache");
            }
            if (mRequestHeaders != null) {
                for (Map.Entry<String, String> e : mRequestHeaders.entrySet()) {
                    conn.setRequestProperty(e.getKey(), e.getValue());
                }
            }
            int code = conn.getResponseCode();
            InputStream is = (code >= 200 && code < 400)
                    ? conn.getInputStream() : conn.getErrorStream();
            byte[] body;
            if (is == null) {
                body = new byte[0];
            } else {
                ByteArrayOutputStream baos = new ByteArrayOutputStream(8192);
                byte[] buf = new byte[8192];
                int n;
                while ((n = is.read(buf)) != -1) {
                    baos.write(buf, 0, n);
                }
                is.close();
                body = baos.toByteArray();
            }
            if (code < 200 || code >= 400) {
                LogUtil.e(TAG + ": upstream HTTP " + code + " for " + url);
                // 非 2xx/3xx：连接状态不可控（可能残留数据），显式断连。
                conn.disconnect();
            }
            return new HttpResult(code, body);
        } catch (IOException e) {
            LogUtil.e(TAG + ": upstream request failed: " + e.getMessage());
            if (conn != null) {
                conn.disconnect();
            }
            return null;
        }
    }

    // 更新清单地址（重新签名后），并清空缓存强制下次重拉。
    private void updateM3u8Url(String newUrl) {
        mM3u8Url = newUrl;
        int qi = newUrl.indexOf('?');
        mM3u8QuerySuffix = (qi >= 0) ? newUrl.substring(qi) : "";
        mM3u8Cache = null;
    }

    // ---- 主动定时预签实现 ----
    private synchronized void startProactiveRefresh() {
        if (mManifestRefreshIntervalMs <= 0 || mManifestUrlRefresher == null) return;
        if (mRefreshScheduler != null) return;
        mRefreshScheduler = Executors.newSingleThreadScheduledExecutor();
        mRefreshScheduler.scheduleWithFixedDelay(new Runnable() {
            @Override
            public void run() {
                proactiveRefresh();
            }
        }, mManifestRefreshIntervalMs, mManifestRefreshIntervalMs, TimeUnit.MILLISECONDS);
        LogUtil.i(TAG + ": proactive manifest refresh enabled interval="
                + mManifestRefreshIntervalMs + "ms");
    }

    private void stopProactiveRefresh() {
        if (mRefreshScheduler != null) {
            mRefreshScheduler.shutdownNow();
            mRefreshScheduler = null;
        }
    }

    private void proactiveRefresh() {
        // 全局异常捕获：本方法由单线程调度器周期调用，任何未捕获异常都会终止调度器线程，
        // 导致后续预签永不执行。必须兜底，绝不能让异常逃逸。
        try {
            if (!mRunning || mManifestUrlRefresher == null) return;
            // 与被动续签共用同一互斥：防止预签与被动续签并发重复打上游。
            if (!tryAcquireRefresh()) return;
            try {
                String newUrl = mManifestUrlRefresher.refreshM3u8Url();
                if (newUrl == null || newUrl.isEmpty()) {
                    LogUtil.w(TAG + ": proactive refresh failed (null url)");
                    return;
                }
                if (newUrl.equals(mM3u8Url)) {
                    LogUtil.w(TAG + ": proactive refresh unchanged");
                    return;
                }
                updateM3u8Url(newUrl);
                // 立即拉取新清单并同步媒体清单 token 目录，避免下一次分片请求仍用旧 token 目录 → 404。
                byte[] manifest = doFetchM3u8();
                if (manifest != null) {
                    drillDownAndUpdateMediaBase(new String(manifest, StandardCharsets.UTF_8));
                }
                LogUtil.i(TAG + ": proactive manifest refresh done");
            } finally {
                mRefreshing = false;
            }
        } catch (Exception e) {
            LogUtil.e(TAG + ": proactive refresh unexpected error: " + e.getMessage());
        }
    }

    /** 从完整分片 URL 中提取相对媒体清单目录的分片相对路径（含子目录），提取失败返回 null。 */
    private String extractSegmentFileName(String fullUrl) {
        try {
            String p = new URL(fullUrl).getPath();
            String basePath = null;
            if (mMediaBaseUrl != null && !mMediaBaseUrl.isEmpty()) {
                try {
                    basePath = new URL(mMediaBaseUrl).getPath();
                } catch (Exception ignored) {
                }
            }
            String rel;
            if (basePath != null && !basePath.isEmpty() && p.startsWith(basePath)) {
                rel = p.substring(basePath.length());
            } else if (p.startsWith("/")) {
                // 分片是根相对绝对路径，但不在媒体清单目录下（如福建分片 /zhpd_hd/... 与
                // 清单目录 /zhpd/hd/ 不同），仅靠「清单目录 + 文件名」无法重建正确地址，
                // 返回 null 触发完整 URL 编码，避免重建出 404 的错误路径。
                return null;
            } else {
                int slash = p.lastIndexOf('/');
                rel = (slash >= 0) ? p.substring(slash + 1) : p;
            }
            return (rel == null || rel.isEmpty()) ? null : rel;
        } catch (Exception e) {
            return null;
        }
    }

    /** 按「当前媒体清单 token 目录 + 文件名 + 清单 query」重建真实分片地址。 */
    protected String buildSegmentUrl(String file) {
        if (mMediaBaseUrl == null || mMediaBaseUrl.isEmpty()) return null;
        return mMediaBaseUrl + file + (mMediaQuerySuffix == null ? "" : mMediaQuerySuffix);
    }

    // 对可能含 #EXT-X-STREAM-INF 的主播放列表下钻到媒体播放列表（卫视频道多码率清单），
    // 并同步更新媒体清单 token 目录（mMediaBaseUrl/mMediaQuerySuffix）。
    // 续签换 token 后 CDN 目录已变，必须同步刷新该目录，否则 serveSegment 重建分片
    // 仍沿用旧 token 目录 → 批量 404 → 播放卡死。返回下钻后的媒体清单文本。
    protected String drillDownAndUpdateMediaBase(String body) {
        String finalUrl = mM3u8Url;
        for (int depth = 0; depth < 3 && body.contains("#EXT-X-STREAM-INF"); depth++) {
            String variant = firstVariantUrl(body, finalUrl);
            if (variant == null) break;
            byte[] sub = fetchManifestByUrl(variant);
            if (sub == null) {
                LogUtil.w(TAG + ": variant playlist fetch failed: " + variant);
                break;
            }
            body = new String(sub, StandardCharsets.UTF_8);
            finalUrl = variant;
            LogUtil.i(TAG + ": drilled down to media playlist: " + variant);
        }
        String baseUrl = finalUrl.substring(0, finalUrl.lastIndexOf('/') + 1);
        String querySuffix = "";
        int qs = finalUrl.indexOf('?');
        if (qs >= 0) querySuffix = finalUrl.substring(qs);
        mMediaBaseUrl = baseUrl;
        mMediaQuerySuffix = querySuffix;
        return body;
    }

    // 从代理路径解码/重建真实分片 URL；无法解析（含白名单拒绝）返回 null。
    protected String decodeSegmentRemoteUrl(String path) {
        String decoded = HttpUtils.decodeUrl(path.substring(5));
        String remoteUrl;
        if (decoded.startsWith("http://") || decoded.startsWith("https://")) {
            // 兼容旧格式：完整 URL 编码串。
            remoteUrl = decoded;
        } else {
            // 新格式：文件名，按「当前 token 目录 + 文件名 + 清单 query」重建真实分片地址。
            remoteUrl = buildSegmentUrl(decoded);
            if (remoteUrl == null) {
                LogUtil.w(TAG + ": cannot rebuild segment url for: " + decoded);
                return null;
            }
        }

        if (mUrlValidator != null) {
            String validated = mUrlValidator.validate(remoteUrl);
            if (validated == null) {
                LogUtil.w(TAG + ": rejected non-whitelisted segment URL: " + remoteUrl);
                return null;
            }
            remoteUrl = validated;
        }
        return remoteUrl;
    }

    protected void serveSegment(String path, OutputStream out) throws IOException {
        String remoteUrl = decodeSegmentRemoteUrl(path);
        if (remoteUrl == null) {
            sendNotFound(out);
            return;
        }

        LogUtil.d(TAG + ": fetching segment: " + remoteUrl);

        // 与其余频道完全一致的标准 HTTP 取流（连接池复用 + 并发，见 fetchUrlWithStatus）。
        HttpResult r = fetchUrlWithStatus(remoteUrl, false);
        if (r == null || r.status != 200 || r.body == null) {
            LogUtil.e(TAG + ": segment failed for " + remoteUrl
                    + " status=" + (r == null ? "null" : r.status));
            sendNotFound(out);
            return;
        }

        byte[] segmentData = r.body;
        if (mSegmentTransformer != null) {
            segmentData = mSegmentTransformer.transform(segmentData);
        }

        sendResponse(out, 200, "OK", "video/mp2t", segmentData);
    }

    /** 上游取流结果：HTTP 状态码 + 响应体。 */
    protected static final class HttpResult {
        public final int status;
        public final byte[] body;

        HttpResult(int status, byte[] body) {
            this.status = status;
            this.body = body;
        }
    }

    protected void sendResponse(OutputStream out, int code, String msg,
                               String contentType, byte[] body) throws IOException {
        StringBuilder header = new StringBuilder();
        header.append("HTTP/1.1 ").append(code).append(" ").append(msg).append("\r\n");
        header.append("Content-Type: ").append(contentType).append("\r\n");
        header.append("Content-Length: ").append(body.length).append("\r\n");
        header.append("Access-Control-Allow-Origin: *\r\n");
        header.append("Connection: close\r\n");
        header.append("\r\n");
        out.write(header.toString().getBytes("US-ASCII"));
        out.write(body);
        out.flush();
    }

    protected void sendNotFound(OutputStream out) throws IOException {
        String body = "Not Found";
        sendResponse(out, 404, "Not Found", "text/plain", body.getBytes("US-ASCII"));
    }

    private String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        int prev = -1;
        int ch;
        while ((ch = in.read()) != -1) {
            if (ch == '\n') {
                if (prev == '\r') {
                    byte[] data = baos.toByteArray();
                    return new String(data, 0, data.length - 1, "ISO-8859-1");
                }
            }
            baos.write(ch);
            prev = ch;
        }
        byte[] data = baos.toByteArray();
        return data.length > 0 ? new String(data, "ISO-8859-1") : null;
    }

    private static final class HttpUtils {
        private static String encodeUrl(String url) {
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < url.length(); i++) {
                char c = url.charAt(i);
                if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
                        || (c >= '0' && c <= '9') || c == '-' || c == '_'
                        || c == '.' || c == '~' || c == '/' || c == ':'
                        || c == '?' || c == '=' || c == '&' || c == '%') {
                    sb.append(c);
                } else {
                    sb.append(String.format("%%%02X", (int) c));
                }
            }
            return sb.toString();
        }

        private static String decodeUrl(String encoded) {
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < encoded.length(); i++) {
                char c = encoded.charAt(i);
                if (c == '%' && i + 2 < encoded.length()) {
                    try {
                        sb.append((char) Integer.parseInt(
                                encoded.substring(i + 1, i + 3), 16));
                        i += 2;
                    } catch (Exception e) {
                        sb.append(c);
                    }
                } else {
                    sb.append(c);
                }
            }
            return sb.toString();
        }
    }
}