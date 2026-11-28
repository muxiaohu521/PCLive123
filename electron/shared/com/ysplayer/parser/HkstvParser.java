package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import java.io.IOException;
import java.util.HashMap;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public class HkstvParser extends BaseParser {

    private static final String TAG = "HkstvParser";
    private static final String DOMAIN = "hkstv.tv";

    private static final String REFERER = "https://www.hkstv.tv/";
    private static final String ORIGIN = "https://www.hkstv.tv";
    private static final String MASTER_URL =
            "http://webcast.hkstv.tv/livestream/mutfysrq/playlist.m3u8";

    private static final Pattern HLS_CTX_PATTERN =
            Pattern.compile("playlist\\.m3u8\\?hls_ctx=([A-Za-z0-9_\\-]+)");

    // 官方 webcast 地址失效/被拒时，退回已验证可用的 HTTPS CDN 镜像。
    // 绝不把退化主播放列表（BANDWIDTH=1）交给播放器，否则 IJK 会播完首批切片后停止续播。
    private static final String[] CDN_FALLBACKS = {
            "https://piccpndks.v.kcdnvip.com/audio/xianggangweishi_2.m3u8",
            "https://piccpndali.v.myalicdn.com/audio/xianggangweishi_2.m3u8",
    };

    private static LocalHttpProxy sProxy;

    // webcast 子清单地址短缓存：token 过期后播放器高频 forceRefresh 会反复触发 parse，
    // 每次 parse 都同步直连 master（webcast.hkstv.tv）会长时间占用 Java 解析线程，进而
    // 打满 ParseServer 线程池导致全局阻塞。命中缓存时直接复用近期成功地址，绕过 master 同步请求。
    private static volatile String sMediaUrlCache;
    private static volatile long sMediaUrlCacheAt;
    private static final long MEDIA_URL_CACHE_MS = 60000L;

    // master 主播放列表为滚动 hls_ctx，同步直连可能因上游挂起而长时间阻塞；用短超时快速失败，
    // 失败即走 fallback CDN 或由 LocalHttpProxy 续签，避免单次 parse 卡死占用解析线程。
    private static final int MASTER_CONNECT_TIMEOUT_MS = 8000;
    private static final int MASTER_READ_TIMEOUT_MS = 10000;

    @Override
    public String getName() {
        return "香港卫视";
    }

    @Override
    public void clearCache() {
        sMediaUrlCache = null;
        sMediaUrlCacheAt = 0;
        if (sProxy != null) {
            sProxy.stop();
            sProxy = null;
        }
    }

    @Override
    public boolean canParse(String url) {
        return url != null && url.contains(DOMAIN);
    }

    @Override
    public void parse(final String url, final String userAgent,
                       final ParseCallback callback) {
        executeParse(url, userAgent, new Runnable() {
            @Override
            public void run() {
                try {
                    stopProxy();

                    String ua = resolveUa(userAgent);

                    Map<String, String> streamHeaders = new HashMap<>();
                    streamHeaders.put("Referer", REFERER);
                    streamHeaders.put("Origin", ORIGIN);
                    streamHeaders.put("User-Agent", ua);
                    streamHeaders.put("Accept", "application/vnd.apple.mpegurl, */*");

                    String mediaUrl = resolveMediaUrl(streamHeaders);
                    boolean useFallback = (mediaUrl == null);
                    String target = useFallback ? CDN_FALLBACKS[0] : mediaUrl;

                    // 清单拉取与分片转发统一下沉到 LocalHttpProxy（对齐莲花接入模式）。
                    // fallback 的第三方 CDN 镜像不接受 hkstv 源站防盗链头，仅保留 UA/Accept。
                    Map<String, String> cdnHeaders = new HashMap<>();
                    cdnHeaders.put("User-Agent", ua);
                    cdnHeaders.put("Accept", "application/vnd.apple.mpegurl, */*");
                    if (!useFallback) {
                        cdnHeaders.put("Referer", REFERER);
                        cdnHeaders.put("Origin", ORIGIN);
                    }

                    String m3u8Base = target.substring(0, target.lastIndexOf('/') + 1);
                    sProxy = new LocalHttpProxy(new java.net.URL(target).getHost(),
                            target, m3u8Base, cdnHeaders);
                    // webcast 子清单带 hls_ctx 滚动上下文，可能短期失效；清单失败时重拉
                    // 主播放列表换新子清单。fallback 第三方 CDN 为静态无 token 地址，无需续签。
                    if (!useFallback) {
                        sProxy.setManifestUrlRefresher(new LocalHttpProxy.ManifestUrlRefresher() {
                            @Override
                            public String refreshM3u8Url() {
                                String fresh = resolveMediaUrl(streamHeaders, true);
                                return (fresh == null || fresh.isEmpty()) ? null : fresh;
                            }
                        });
                    }
                    int port = sProxy.start();
                    String localUrl = sProxy.getLocalUrl();
                    LogUtil.i(TAG + ": proxy started on port " + port
                            + (useFallback ? " (fallback)" : " (webcast)"));

                    callback.onSuccess(new ParseResult(localUrl,
                            "香港卫视", "默认", useFallback ? null : streamHeaders, null));
                } catch (Exception e) {
                    LogUtil.e(TAG + ": parse failed", e);
                    callback.onError("香港卫视解析异常: " + e.getMessage());
                }
            }
        });
    }

    private static void stopProxy() {
        if (sProxy != null) {
            sProxy.stop();
            sProxy = null;
        }
    }

    private static String resolveMediaUrl(Map<String, String> headers) {
        return resolveMediaUrl(headers, false);
    }

    private static String resolveMediaUrl(Map<String, String> headers, boolean bypassCache) {
        if (!bypassCache) {
            String cached = sMediaUrlCache;
            if (cached != null && System.currentTimeMillis() - sMediaUrlCacheAt < MEDIA_URL_CACHE_MS) {
                return cached;
            }
        }
        String fresh = fetchMediaUrl(headers);
        if (fresh != null) {
            sMediaUrlCache = fresh;
            sMediaUrlCacheAt = System.currentTimeMillis();
        }
        return fresh;
    }

    private static String fetchMediaUrl(Map<String, String> headers) {
        try {
            HttpFetcher.Response resp = HttpFetcher.get(MASTER_URL, headers,
                    MASTER_CONNECT_TIMEOUT_MS, MASTER_READ_TIMEOUT_MS);
            if (resp.code != 200) {
                LogUtil.e(TAG + ": master HTTP " + resp.code);
                return null;
            }
            String text = resp.bodyAsString();
            String base = (resp.finalUrl != null && !resp.finalUrl.isEmpty())
                    ? resp.finalUrl : MASTER_URL;

            // 逐行取第一个非注释的 m3u8 行，并相对主播放列表地址解析成绝对地址
            for (String line : text.split("\\r?\\n")) {
                String t = line.trim();
                if (t.isEmpty() || t.startsWith("#")) continue;
                if (t.regionMatches(true, t.length() - 5, ".m3u8", 0, 5)
                        || t.matches("(?i).*\\.m3u8\\?.*")) {
                    try {
                        return new java.net.URL(new java.net.URL(base), t).toString();
                    } catch (Exception ignored) {
                    }
                }
            }

            // 兜底：兼容旧的 token 提取方式
            Matcher m = HLS_CTX_PATTERN.matcher(text);
            if (m.find() && m.group(1) != null) {
                return MASTER_URL + "?hls_ctx=" + m.group(1);
            }
        } catch (IOException e) {
            LogUtil.e(TAG + ": master fetch failed: " + e.getMessage());
        }
        return null;
    }
}