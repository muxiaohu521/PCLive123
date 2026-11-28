package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 通用直播流提取 解析器（兜底）。
 *
 * 对齐 PCLive1.5 sites/generic.js + sites/common.js 取流链路：
 * 1. 抓取页面 HTML
 * 2. 用一组正则提取 m3u8/flv/mp4 等媒体流地址
 * 3. 过滤不可播放资源，返回全部候选地址（映射为多条线路）
 */
public class GenericParser extends BaseParser {

    private static final String TAG = "GenericParser";

    private static final Pattern[] URL_PATTERNS = compilePatterns(new String[] {
        "(https?://[^\\s\"'<>\\[\\]{}|\\\\^`]+?\\.m3u8[^\\s\"'<>\\[\\]{}|\\\\^`]*)",
        "(https?://[^\\s\"'<>\\[\\]{}|\\\\^`]+?\\.mp4[^\\s\"'<>\\[\\]{}|\\\\^`]*)",
        "(https?://[^\\s\"'<>\\[\\]{}|\\\\^`]+?\\.flv[^\\s\"'<>\\[\\]{}|\\\\^`]*)",
        "(https?://[^\\s\"'<>\\[\\]{}|\\\\^`]+?\\.mpd[^\\s\"'<>\\[\\]{}|\\\\^`]*)",
        "(https?://[^\\s\"'<>\\[\\]{}|\\\\^`]+?\\.ts[^\\s\"'<>\\[\\]{}|\\\\^`]*)",
        "(rtmp[ts]?://[^\\s\"'<>\\[\\]{}|\\\\^`]+)",
        "(rtsp://[^\\s\"'<>\\[\\]{}|\\\\^`]+)",
        "\"url\"\\s*:\\s*\"(https?://[^\"]*?(?:m3u8|mp4|flv|stream|live|play|hls)[^\"]*)\"",
        "'url'\\s*:\\s*'(https?://[^']*?(?:m3u8|mp4|flv|stream|live|play|hls)[^']*)'",
        "\"src\"\\s*:\\s*\"(https?://[^\"]*?(?:m3u8|mp4|flv|stream|live|play|hls)[^\"]*)\"",
        "\"video_url\"\\s*:\\s*\"(https?://[^\"]+?)\"",
        "\"stream_url\"\\s*:\\s*\"(https?://[^\"]+?)\"",
        "\"play_url\"\\s*:\\s*\"(https?://[^\"]+?)\"",
        "\"playurl\"\\s*:\\s*\"(https?://[^\"]+?)\"",
        "\"file\"\\s*:\\s*\"(https?://[^\"]+?)\"",
        "\"hls_url\"\\s*:\\s*\"(https?://[^\"]+?)\"",
        "\"flv_url\"\\s*:\\s*\"(https?://[^\"]+?)\"",
        "[?&](?:url|src|video|play|stream|live|file)=((?:https?:)?//[^&\\s\"'<>\\[\\]{}]+)",
        "(thunder://[^\\s\"'<>]+)",
        "(magnet:\\?xt=urn:btih:[^\\s\"'<>]+)",
        "var\\s+\\w+\\s*=\\s*[\"'](https?://[^\"']+?(?:m3u8|mp4|flv|stream|live)[^\"']*?)[\"']",
        "let\\s+\\w+\\s*=\\s*[\"'](https?://[^\"']+?(?:m3u8|mp4|flv|stream|live)[^\"']*?)[\"']",
        "const\\s+\\w+\\s*=\\s*[\"'](https?://[^\"']+?(?:m3u8|mp4|flv|stream|live)[^\"']*?)[\"']",
        "(https?://[^\\s\"'<>`]+?/(?:player|embed|video|play|live)/[^\\s\"'<>`]+)",
    });

    private static final Pattern B64_PATTERN =
            Pattern.compile("atob\\s*\\(\\s*[\"']([A-Za-z0-9+/=]{20,})[\"']\\s*\\)");

    private static final Pattern STATIC_RESOURCE =
            Pattern.compile("\\.(css|js|mjs|json|png|jpe?g|gif|svg|ico|bmp|webp|woff2?|ttf|otf|eot|map|html?|xml|txt)(\\?|#|$)");
    private static final Pattern EMBED_PAGE = Pattern.compile("//(?:[^/]+/)*(?:embed|player)/");
    private static final Pattern UNPLAYABLE_API = Pattern.compile("/api/");
    private static final Pattern MEDIA_SUFFIX = Pattern.compile("\\.(m3u8|m3u|mp4|flv|mpd|ts|m2ts|mov|webm|mkv|m4v)(\\?|#|$)");
    private static final Pattern LOCAL_PROXY = Pattern.compile("^http://127\\.0\\.0\\.1:\\d+/");

    private static Pattern[] compilePatterns(String[] src) {
        Pattern[] out = new Pattern[src.length];
        for (int i = 0; i < src.length; i++) {
            out[i] = Pattern.compile(src[i], Pattern.CASE_INSENSITIVE);
        }
        return out;
    }

    @Override
    public String getName() { return "通用直播流提取"; }

    @Override
    public boolean canParse(String url) {
        return url != null && (url.startsWith("http://") || url.startsWith("https://"));
    }

    @Override
    public void parse(final String url, final String userAgent, final ParseCallback callback) {
        executeParse(url, userAgent, new Runnable() {
            @Override
            public void run() {
                try {
                    String ua = resolveUa(userAgent);
                    Map<String, String> headers = new HashMap<>();
                    headers.put("User-Agent", ua);
                    headers.put("Referer", url);

                    HttpFetcher.Response resp = HttpFetcher.get(url, headers);
                    if (resp.code != 200) {
                        callback.onError("通用提取：页面返回 HTTP " + resp.code);
                        return;
                    }

                    List<String> urls = extractVideoUrlsFromHtml(resp.bodyAsString(), url);
                    if (urls.isEmpty()) {
                        callback.onError("通用提取：未发现可播放的媒体流");
                        return;
                    }

                    Map<String, String> streamHeaders = new HashMap<>();
                    streamHeaders.put("User-Agent", ua);
                    streamHeaders.put("Referer", url);

                    List<ParseResult.QualityOption> options = null;
                    if (urls.size() > 1) {
                        options = new ArrayList<>();
                        for (int i = 0; i < urls.size(); i++) {
                            options.add(new ParseResult.QualityOption(
                                    urls.get(i), guessFormatFromUrl(urls.get(i)), 0, 0));
                        }
                    }

                    LogUtil.i(TAG + ": found " + urls.size() + " streams -> " + urls.get(0));
                    callback.onSuccess(new ParseResult(urls.get(0), "通用直播流", "HD",
                            streamHeaders, options));
                } catch (Exception e) {
                    LogUtil.e(TAG + ": parse error", e);
                    callback.onError("通用提取：解析失败 " + e.getMessage());
                }
            }
        });
    }

    // 通用 HTML 正则提取（对齐 common.js extractVideoUrlsFromHtml）。
    private static List<String> extractVideoUrlsFromHtml(String html, String baseUrl) {
        List<String> found = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        if (html == null) return found;

        for (Pattern p : URL_PATTERNS) {
            Matcher m = p.matcher(html);
            while (m.find()) {
                String url = m.group(1) != null ? m.group(1) : m.group(0);
                url = url.replaceAll("[,;:!?)\\]}>`\\s]+$", "").trim();
                if (url.length() > 10 && !seen.contains(url)) {
                    seen.add(url);
                    found.add(url);
                }
            }
        }

        Matcher bm = B64_PATTERN.matcher(html);
        while (bm.find()) {
            try {
                String decoded = Crypto.bytesToUtf8(Crypto.base64Decode(bm.group(1)));
                if ((decoded.startsWith("http://") || decoded.startsWith("https://"))
                        && !seen.contains(decoded)) {
                    seen.add(decoded);
                    found.add(decoded);
                }
            } catch (Exception ignore) {
            }
        }

        List<String> kept = new ArrayList<>();
        for (String u : found) {
            if (STATIC_RESOURCE.matcher(u).find()) continue;
            if (EMBED_PAGE.matcher(u).find() && !MEDIA_SUFFIX.matcher(u).find()) continue;
            kept.add(u);
        }

        if (baseUrl != null) {
            String baseClean = baseUrl.replaceAll("/$", "");
            List<String> filtered = new ArrayList<>();
            for (String u : kept) {
                String cleanU = u.replaceAll("/$", "");
                if (!cleanU.equals(baseClean) && !cleanU.equals(baseClean + "/")) {
                    filtered.add(u);
                }
            }
            return filtered;
        }
        return kept;
    }

    private static boolean isUnplayableStreamUrl(String url) {
        if (url == null) return true;
        String trimmed = url.trim();
        if (trimmed.length() < 8) return true;
        if (LOCAL_PROXY.matcher(trimmed).find()) return false;
        if (trimmed.matches("(?i)^(rtmp[ts]?|rtsp)://.*")) return false;
        if (!trimmed.matches("(?i)^https?://.*")) return true;
        boolean hasMediaSuffix = MEDIA_SUFFIX.matcher(trimmed).find();
        if (STATIC_RESOURCE.matcher(trimmed).find()) return true;
        if (EMBED_PAGE.matcher(trimmed).find() && !hasMediaSuffix) return true;
        if (UNPLAYABLE_API.matcher(trimmed).find() && !hasMediaSuffix) return true;
        try {
            java.net.URL u = new java.net.URL(trimmed);
            String path = u.getPath();
            if (!hasMediaSuffix && path.endsWith("/")) return true;
        } catch (Exception e) {
            return true;
        }
        return false;
    }

    private static String guessFormatFromUrl(String url) {
        String lower = url.split("\\?")[0].split("#")[0].toLowerCase();
        if (lower.endsWith(".m3u8") || lower.endsWith(".m3u")) return "m3u8";
        if (lower.endsWith(".flv")) return "flv";
        if (lower.endsWith(".mp4") || lower.endsWith(".mov")
                || lower.endsWith(".webm") || lower.endsWith(".mkv")) return "mp4";
        if (lower.endsWith(".ts") || lower.endsWith(".m2ts")) return "ts";
        if (lower.endsWith(".mpd")) return "mpd";
        if (lower.endsWith(".avi") || lower.endsWith(".wmv") || lower.endsWith(".m4v")) return "mp4";
        if (lower.matches("^rtmp[ts]?://.*")) return "rtmp";
        if (lower.matches("^rtsp://.*")) return "rtsp";
        if (lower.contains("m3u8")) return "m3u8";
        if (lower.contains("mp4")) return "mp4";
        if (lower.contains("flv")) return "flv";
        return "unknown";
    }
}