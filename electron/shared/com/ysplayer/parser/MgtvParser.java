package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.URL;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.FutureTask;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 芒果TV 解析器。
 *
 * 取流流程：
 * 1. 调用 live/source API（MD5 签名：SIGN_SECRET + 按 key 排序的 key+value 串 + SIGN_SECRET，结果大写）
 * 2. 从 sources 中选最高 definition 的 .m3u8 流，同档优先 H.264
 * 3. 校验域名白名单（mgtv.com / hitv.com / imgo.tv）
 * 4. 地址短效，约 10 分钟缓存
 *
 * 签名注意：对参数原始值（未 URL 编码）排序拼接后计算 MD5，与参考实现一致。
 */
public class MgtvParser extends BaseParser {

    private static final String TAG = "MgtvParser";
    private static final String DOMAIN = "mgtv.com";
    private static final String LIVE_SOURCE_URL =
            "https://pwlp.bz.mgtv.com/v1/live/source";
    // 官网前端 JS 硬编码的签名密钥（clientSecret）。作为内置兜底默认值，冷启动无需等待网络即可签名。
    private static final String SIGN_SECRET = "LMFwh1k1m@pvt#Pt";
    // 持久化键：官网改密钥后，云端抓取到的新值落盘，下次冷启动直接复用。
    private static final String SIGN_SECRET_PERSIST_KEY = "mgtv.sign_secret";
    private static final String DEVICE_ID = UUID.randomUUID().toString();
    private static final long CACHE_TTL_MS = 10 * 60 * 1000L;
    // 主动预签间隔：签名 token 约 10 分钟有效期，提前约 2 分钟换新（~80%）。
    private static final long PROACTIVE_REFRESH_MS = 8 * 60 * 1000L;
    private static LocalHttpProxy sProxy;

    // ---- 签名密钥自动抓取 ----
    private static final String PAGE_URL = "https://www.mgtv.com/l/1000196.html";
    private static final String VPLAYER_URL_BASE = "https://s1.hitv.com/libs/vplayer/";
    private static final long SIGN_SECRET_CACHE_TTL_MS = 30 * 60 * 1000L; // 密钥缓存 30 分钟
    private static final long SIGN_SECRET_RETRY_MS = 60 * 1000L;          // 密钥抓取失败后重试间隔
    private static final Pattern VPLAYER_VERSION_PAT =
            Pattern.compile("vplayer/([0-9.]+)/vplayer\\.min\\.js");
    private static final Pattern SECRET_PAT =
            Pattern.compile("clientSecret[^;]{0,120}?:\"([^\"]+)\"");

    private static volatile String sSignSecret = loadSignSecret();  // 当前生效密钥（持久化值优先，兜底内置硬编码）
    private static volatile long sSignSecretCheckedAt = 0L;         // 上次「成功」抓取密钥的时间戳
    private static volatile long sSignSecretRetryAfter = 0L;        // 抓取失败后的重试时间
    private static volatile FutureTask<String> sSecretRefreshTask = null; // 并发去重：进行中的抓取
    private static final Object sSecretLock = new Object();

    private static final Map<String, String> CHANNEL_NAMES = new HashMap<>();
    static {
        CHANNEL_NAMES.put("2778", "湖南卫视");
        CHANNEL_NAMES.put("287", "金鹰卡通");
        CHANNEL_NAMES.put("280", "湖南经视");
        CHANNEL_NAMES.put("344", "湖南娱乐");
        CHANNEL_NAMES.put("221", "湖南电影");
        CHANNEL_NAMES.put("346", "湖南都市");
        CHANNEL_NAMES.put("484", "湖南电视剧");
        CHANNEL_NAMES.put("316", "金鹰纪实");
        CHANNEL_NAMES.put("261", "湖南爱晚");
        CHANNEL_NAMES.put("229", "湖南国际");
        CHANNEL_NAMES.put("218", "快乐垂钓");
        CHANNEL_NAMES.put("269", "长沙新闻综合");
        CHANNEL_NAMES.put("254", "长沙政法");
    }

    private static final Map<String, String> SLUG_TO_ID = new HashMap<>();
    static {
        SLUG_TO_ID.put("287", "287");
        SLUG_TO_ID.put("hunan",     "2778");
        SLUG_TO_ID.put("jingji",    "280");
        SLUG_TO_ID.put("yule",      "344");
        SLUG_TO_ID.put("dianying",  "221");
        SLUG_TO_ID.put("dushi",     "346");
        SLUG_TO_ID.put("dianshiju", "484");
        SLUG_TO_ID.put("jinian",    "316");
        SLUG_TO_ID.put("aiwan",     "261");
        SLUG_TO_ID.put("guoji",     "229");
        SLUG_TO_ID.put("chuidiao",  "218");
        SLUG_TO_ID.put("changsha1", "269");
        SLUG_TO_ID.put("changsha2", "254");
    }

    @Override public String getName() { return "芒果TV(湖南)"; }

    @Override
    public void clearCache() {
        stopProxy();
        synchronized (sSecretLock) {
            sSignSecretCheckedAt = 0;
            sSignSecretRetryAfter = 0;
            sSecretRefreshTask = null;
        }
        LogUtil.i(TAG + ": cache cleared");
    }

    @Override public boolean canParse(String url) { return url != null && url.contains(DOMAIN); }

    @Override
    public void parse(final String url, final String userAgent, final ParseCallback callback) {
        executeParse(url, userAgent, new Runnable() {
            @Override
            public void run() {
                try {
                    String channelId = matchChannelId(url);
                    String name = CHANNEL_NAMES.containsKey(channelId)
                            ? CHANNEL_NAMES.get(channelId) : "芒果TV";
                    LogUtil.d(TAG + ": channelId=" + channelId + " name=" + name);

                    // 并行刷新签名密钥（与 live/source 请求重叠，降低首次解析延迟）
                    ensureSignSecretAsync(userAgent);

                    String m3u8Url = fetchLiveSource(channelId, userAgent);
                    if (m3u8Url == null) {
                        callback.onError("芒果TV获取播放地址失败");
                        return;
                    }

                    Map<String, String> playHeaders = defaultHeadersWithUA(
                            "https://www.mgtv.com/", userAgent);
                    playHeaders.put("Origin", "https://www.mgtv.com");
                    playHeaders.put("Referer", "https://www.mgtv.com/");

                    String localUrl = startProxy(m3u8Url, playHeaders, channelId, userAgent);

                    List<ParseResult.QualityOption> options = new ArrayList<>();
                    options.add(new ParseResult.QualityOption(localUrl, "720P", 1280, 720));

                    LogUtil.i(TAG + ": parsed -> " + name);
                    callback.onSuccess(new ParseResult(localUrl, name, "720P",
                            playHeaders, options));
                } catch (Exception e) {
                    LogUtil.e(TAG + ": parse failed", e);
                    callback.onError("芒果TV解析异常: " + e.getMessage());
                }
            }
        });
    }

    private String matchChannelId(String url) {
        if (url == null) return "287";
        // 优先从 URL 末尾提取数字 cameraId（形如 .../live/287/ 或 .../2778/）
        Matcher m = Pattern.compile("/(\\d{3,4})/?$").matcher(url);
        if (m.find()) {
            String id = m.group(1);
            if (CHANNEL_NAMES.containsKey(id)) return id;
        }
        // 兼容 slug 形式（hunan/jingji/dushi/...）
        String lower = url.toLowerCase();
        for (Map.Entry<String, String> e : SLUG_TO_ID.entrySet()) {
            if (lower.contains(e.getKey())) return e.getValue();
        }
        return "287";
    }

    private String fetchLiveSource(String channelId, String userAgent) {
        try {
            Map<String, String> params = buildRawParams(channelId);
            String sign = signRawParams(params, userAgent);
            String url = LIVE_SOURCE_URL + "?"
                    + buildQuery(params) + "&_support=10000000&sign=" + sign;

            Map<String, String> headers = defaultHeadersWithUA(
                    "https://www.mgtv.com/", userAgent);
            headers.put("Origin", "https://www.mgtv.com");
            headers.put("Referer", "https://www.mgtv.com/");
            headers.put("Accept", "application/json");

            HttpFetcher.Response resp = HttpFetcher.get(url, headers);
            if (resp.code != 200) {
                LogUtil.e(TAG + ": live/source returned " + resp.code);
                return null;
            }

            JSONObject root = new JSONObject(resp.bodyAsString());
            if (root.optInt("code", -1) != 0) {
                LogUtil.e(TAG + ": live/source error: " + root.optString("msg", ""));
                return null;
            }

            JSONObject data = root.optJSONObject("data");
            if (data == null) return null;

            return selectHighestSource(data);

        } catch (Exception e) {
            LogUtil.e(TAG + ": fetch live source failed", e);
            return null;
        }
    }

    // 清单拉取与分片转发统一下沉到 LocalHttpProxy；token 过期（403）时重新调用签名接口续签。
    private String startProxy(final String m3u8Url, Map<String, String> headers,
                              final String channelId, final String userAgent) {
        stopProxy();
        try {
            String host = new URL(m3u8Url).getHost();
            String base = m3u8Url.substring(0, m3u8Url.lastIndexOf('/') + 1);
            LocalHttpProxy proxy = new LocalHttpProxy(host, m3u8Url, base, headers);
            proxy.setManifestUrlRefresher(new LocalHttpProxy.ManifestUrlRefresher() {
                @Override
                public String refreshM3u8Url() {
                    return fetchLiveSource(channelId, userAgent);
                }
            });
            // 短效签名 token（约 10 分钟）主动预签：提前换新，避免分片在到期窗口内 403/hang。
            proxy.setManifestRefreshIntervalMs(PROACTIVE_REFRESH_MS);
            proxy.start();
            sProxy = proxy;
            return proxy.getLocalUrl();
        } catch (Exception e) {
            LogUtil.e(TAG + ": proxy start failed", e);
            return m3u8Url;
        }
    }

    private static void stopProxy() {
        if (sProxy != null) {
            sProxy.stop();
            sProxy = null;
        }
    }

    private Map<String, String> buildRawParams(String channelId) {
        Map<String, String> p = new HashMap<>();
        p.put("cameraId", channelId);
        p.put("activityId", "");
        p.put("platform", "4");
        p.put("appVersion", "imgotv-pch5-1.2.3");
        p.put("clientKey", "pcweb");
        p.put("auth_mode", "1");
        p.put("local_definition", "");
        p.put("init_definition", "2");
        p.put("did", DEVICE_ID);
        p.put("uid", "");
        p.put("token", "");
        p.put("_t", String.valueOf(System.currentTimeMillis()));
        p.put("deviceId", DEVICE_ID);
        p.put("hdts", "h265,h264");
        p.put("lls", "1");
        p.put("supportFlv", "1");
        return p;
    }

    private String signRawParams(Map<String, String> params, String userAgent) throws Exception {
        List<String> keys = new ArrayList<>(params.keySet());
        Collections.sort(keys);
        StringBuilder flat = new StringBuilder();
        for (String k : keys) {
            String v = params.get(k);
            if (v != null) flat.append(k).append(v);
        }
        String secret = getSignSecret(userAgent);
        String toSign = secret + flat.toString() + secret;
        MessageDigest md = MessageDigest.getInstance("MD5");
        byte[] digest = md.digest(toSign.getBytes("UTF-8"));
        StringBuilder hex = new StringBuilder();
        for (byte b : digest) hex.append(String.format("%02x", b));
        return hex.toString().toUpperCase();
    }

    // ======================== 签名密钥自动抓取 ========================

    /**
     * 拉取纯文本资源。HttpFetcher 已支持 gzip 解压与最多 5 次重定向。
     */
    private static String httpGetText(String url, String userAgent) {
        try {
            Map<String, String> headers = new HashMap<>();
            headers.put("User-Agent", resolveUa(userAgent));
            HttpFetcher.Response resp = HttpFetcher.get(url, headers);
            if (resp.code == 200) return resp.bodyAsString();
        } catch (Exception ignored) {
        }
        return null;
    }

    /**
     * 两步自动抓取签名密钥：频道页 HTML -> vplayer.min.js，密钥以明文 clientSecret 出现。
     */
    private static String fetchSignSecret(String userAgent) {
        try {
            String html = httpGetText(PAGE_URL, userAgent);
            if (html == null) return null;

            Matcher verMatcher = VPLAYER_VERSION_PAT.matcher(html);
            if (!verMatcher.find()) return null;
            String version = verMatcher.group(1);

            String vplayerJs = httpGetText(VPLAYER_URL_BASE + version + "/vplayer.min.js", userAgent);
            if (vplayerJs == null) return null;

            Matcher secretMatcher = SECRET_PAT.matcher(vplayerJs);
            if (secretMatcher.find()) return secretMatcher.group(1);
            return null;
        } catch (Exception e) {
            LogUtil.e(TAG + ": fetch sign secret failed", e);
            return null;
        }
    }

    /**
     * 启动/复用后台刷新，返回可等待的 FutureTask（密钥仍新鲜时返回 null，直接使用 sSignSecret）。
     */
    private static FutureTask<String> ensureSignSecretAsync(final String userAgent) {
        long now = System.currentTimeMillis();
        synchronized (sSecretLock) {
            // 密钥仍新鲜，直接用现有值
            if (sSignSecret != null && sSignSecretCheckedAt != 0
                    && now - sSignSecretCheckedAt < SIGN_SECRET_CACHE_TTL_MS) {
                return null;
            }
            // 失败冷却期内：有旧密钥则沿用，否则由 getSignSecret 报错
            if (sSignSecretRetryAfter > now) {
                return null;
            }
            if (sSecretRefreshTask != null && !sSecretRefreshTask.isDone()) {
                return sSecretRefreshTask;
            }
            FutureTask<String> task = new FutureTask<>(new Callable<String>() {
                @Override
                public String call() {
                    String fetched = fetchSignSecret(userAgent);
                    if (fetched != null) {
                        sSignSecretCheckedAt = System.currentTimeMillis();
                        sSignSecretRetryAfter = 0;
                        if (!fetched.equals(sSignSecret)) {
                            sSignSecret = fetched;
                            persistSignSecret(fetched);
                            LogUtil.i(TAG + ": sign secret refreshed from cloud and persisted");
                        } else {
                            LogUtil.i(TAG + ": sign secret unchanged");
                        }
                    } else {
                        // 失败只设置短冷却重试，不更新 CheckedAt，避免失败被缓存 30 分钟
                        sSignSecretRetryAfter = System.currentTimeMillis() + SIGN_SECRET_RETRY_MS;
                        LogUtil.w(TAG + ": sign secret fetch failed, retry in "
                                + (SIGN_SECRET_RETRY_MS / 1000) + "s");
                    }
                    return sSignSecret;
                }
            });
            sSecretRefreshTask = task;
            new Thread(task, "mgtv-secret-refresh").start();
            return task;
        }
    }

    /**
     * 等待密钥就绪（含冷却期与并发去重）。解析运行在线程池，允许短暂阻塞。
     * 冷启动时 sSignSecret 已由持久化值/内置硬编码填充，永不返回 null，直接秒出。
     */
    private static String getSignSecret(String userAgent) {
        return sSignSecret;
    }

    /** 冷启动加载密钥：优先持久化的历史成功值，否则回退内置硬编码。 */
    private static String loadSignSecret() {
        try {
            String persisted = Platforms.get().readPersistedText(SIGN_SECRET_PERSIST_KEY);
            if (persisted != null && !persisted.isEmpty()) {
                LogUtil.i(TAG + ": sign secret loaded from persisted state");
                return persisted;
            }
        } catch (Exception ignored) {
        }
        return SIGN_SECRET;
    }

    /** 云端抓到新密钥后落盘，供下次冷启动直接复用（失败静默忽略）。 */
    private static void persistSignSecret(String secret) {
        try {
            Platforms.get().writePersistedText(SIGN_SECRET_PERSIST_KEY, secret);
        } catch (Exception ignored) {
        }
    }

    private String buildQuery(Map<String, String> params) {
        List<String> keys = new ArrayList<>(params.keySet());
        Collections.sort(keys);
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < keys.size(); i++) {
            if (i > 0) sb.append('&');
            String k = keys.get(i);
            String v = params.get(k);
            if (v == null) v = "";
            try {
                sb.append(k).append('=')
                        .append(java.net.URLEncoder.encode(v, "UTF-8"));
            } catch (Exception ex) {
                sb.append(k).append('=').append(v);
            }
        }
        return sb.toString();
    }

    private String selectHighestSource(JSONObject data) {
        JSONArray sources = data.optJSONArray("sources");
        if (sources == null || sources.length() == 0) return null;

        List<JSONObject> candidates = new ArrayList<>();
        for (int i = 0; i < sources.length(); i++) {
            JSONObject s = sources.optJSONObject(i);
            if (s == null) continue;
            String fmt = s.optString("format", "").toLowerCase();
            if (!fmt.equals(".m3u8")) continue;
            String rawUrl = s.optString("url", "");
            if (rawUrl.isEmpty()) continue;
            if (!isOfficialStreamUrl(rawUrl)) continue;
            candidates.add(s);
        }

        if (candidates.isEmpty()) return null;

        Collections.sort(candidates, new java.util.Comparator<JSONObject>() {
            @Override
            public int compare(JSONObject a, JSONObject b) {
                int aDef = a.optInt("definition", 0);
                int bDef = b.optInt("definition", 0);
                if (aDef != bDef) return Integer.compare(bDef, aDef);
                boolean aH264 = a.optString("videoFormat", "")
                        .toLowerCase().matches(".*(h264|avc).*");
                boolean bH264 = b.optString("videoFormat", "")
                        .toLowerCase().matches(".*(h264|avc).*");
                return Boolean.compare(bH264, aH264);
            }
        });

        return candidates.get(0).optString("url", null);
    }

    private boolean isOfficialStreamUrl(String raw) {
        if (raw == null || raw.isEmpty()) return false;
        try {
            java.net.URL url = new java.net.URL(raw);
            if (!"https".equals(url.getProtocol())) return false;
            if (!url.getPath().toLowerCase().endsWith(".m3u8")) return false;
            String host = url.getHost();
            return host.equals("mgtv.com") || host.endsWith(".mgtv.com")
                    || host.equals("hitv.com") || host.endsWith(".hitv.com")
                    || host.equals("imgo.tv") || host.endsWith(".imgo.tv");
        } catch (Exception e) {
            return false;
        }
    }
}