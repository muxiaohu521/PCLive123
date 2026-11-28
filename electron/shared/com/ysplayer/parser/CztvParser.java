package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.URL;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.FutureTask;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public class CztvParser extends BaseParser {

    private static final String TAG = "CztvParser";
    private static final String DOMAIN = "cztv.com";

    private static final String PLAY_INFO_URL =
            "https://zlive-das.cztv.com/zapp/live/tv/channel/playInfo";
    // 官网前端 JS 硬编码的签名盐（directSeedingTV chunk 明文出现）。
    // 作为内置兜底默认值，冷启动无需等待网络即可签名，保证秒出画面。
    private static final String AUTH_SALT = "CHWr9VybUeBZE1VB";
    // 持久化键：官网改盐后，云端抓取到的新盐落盘，下次冷启动直接复用，避免再走一次失败。
    private static final String AUTH_SALT_PERSIST_KEY = "cztv.auth_salt";

    private static final String FETCH_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            + "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

    private static final String[] QUALITY_PREFERENCE = {"720P", "1080P"};
    private static final Pattern CHANNEL_ID_PATTERN = Pattern.compile("/liveTV/(\\d+)");

    // ---- 签名盐自动抓取 ----
    private static final String PAGE_URL = "https://www.cztv.com/";
    private static final long SALT_CACHE_TTL_MS = 30 * 60 * 1000L; // 盐缓存 30 分钟
    private static final Pattern INDEX_JS_PAT =
            Pattern.compile("/assets/index-([A-Za-z0-9_-]+)\\.js");
    private static final Pattern CHUNK_PAT =
            Pattern.compile("directSeedingTV-([A-Za-z0-9_-]+)\\.js");
    private static final Pattern SALT_PAT =
            Pattern.compile("-0-0-([A-Za-z0-9]{10,32})");

    private static volatile String sAuthSalt = loadAuthSalt();    // 当前生效盐（持久化值优先，兜底内置硬编码）
    private static volatile long sAuthSaltCheckedAt = 0L;         // 上次抓取盐的时间戳
    private static volatile FutureTask<String> sSaltRefreshTask = null; // 并发去重：进行中的抓取
    private static final Object sSaltLock = new Object();
    private static LocalHttpProxy sProxy;

    @Override
    public String getName() {
        return "中国蓝TV(浙江)";
    }

    @Override
    public void clearCache() {
        stopProxy();
        synchronized (sSaltLock) {
            sAuthSaltCheckedAt = 0;
            sSaltRefreshTask = null;
        }
        LogUtil.i(TAG + ": cache cleared");
    }

    @Override
    public boolean canParse(String url) {
        return url != null && url.contains(DOMAIN);
    }

    @Override
    public void parse(final String url, final String userAgent, final ParseCallback callback) {
        executeParse(url, userAgent, new Runnable() {
            @Override
            public void run() {
                try {
                    String channelId = extractChannelId(url);
                    if (channelId == null) {
                        callback.onError("无法从URL提取浙江频道ID: " + url);
                        return;
                    }
                    final String cid = channelId;
                    LogUtil.d(TAG + ": channelId=" + channelId);

                    // 并行刷新签名盐（与 playInfo 请求重叠，降低首次解析延迟）
                    ensureAuthSaltAsync();

                    PlayInfoResult playInfo = fetchPlayInfo(channelId, userAgent);
                    if (playInfo == null || playInfo.m3u8Url == null) {
                        callback.onError("浙江频道获取播放地址失败: channelId=" + channelId);
                        return;
                    }

                    String channelName = playInfo.channelName != null
                            ? playInfo.channelName : "频道" + channelId;
                    String quality = playInfo.quality != null ? playInfo.quality : "720P";

                    Map<String, String> playHeaders = defaultHeadersWithUA(
                            "https://www.cztv.com/", userAgent);
                    playHeaders.put("Origin", "https://www.cztv.com");
                    playHeaders.put("Referer", "https://www.cztv.com/");

                    String localUrl = startProxy(playInfo.m3u8Url, playHeaders, cid, userAgent);

                    List<ParseResult.QualityOption> options = new ArrayList<>();
                    options.add(new ParseResult.QualityOption(localUrl, quality, 1280, 720));

                    LogUtil.i(TAG + ": " + url + " -> " + channelName + " (" + quality + ")");

                    callback.onSuccess(new ParseResult(localUrl, channelName, quality,
                            playHeaders, options));

                } catch (Exception e) {
                    LogUtil.e(TAG + ": parse failed", e);
                    callback.onError("浙江蓝TV解析异常: " + e.getMessage());
                }
            }
        });
    }

    // 清单拉取与分片转发统一下沉到 LocalHttpProxy；签名过期（403）时重新走 playInfo 重签。
    private String startProxy(String m3u8Url, Map<String, String> headers,
                              final String channelId, final String userAgent) {
        stopProxy();
        try {
            String host = new URL(m3u8Url).getHost();
            String base = m3u8Url.substring(0, m3u8Url.lastIndexOf('/') + 1);
            LocalHttpProxy proxy = new LocalHttpProxy(host, m3u8Url, base, headers);
            proxy.setManifestUrlRefresher(new LocalHttpProxy.ManifestUrlRefresher() {
                @Override
                public String refreshM3u8Url() {
                    PlayInfoResult r = fetchPlayInfo(channelId, userAgent);
                    return r != null ? r.m3u8Url : null;
                }
            });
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

    private static String extractChannelId(String url) {
        if (url == null) return null;
        Matcher m = CHANNEL_ID_PATTERN.matcher(url);
        if (m.find()) {
            return m.group(1);
        }
        return null;
    }

    private static class PlayInfoResult {
        String m3u8Url;
        String channelName;
        String quality;
    }

    private PlayInfoResult fetchPlayInfo(String channelId, String userAgent) {
        try {
            String url = PLAY_INFO_URL + "?channelId=" + channelId + "&platform=WEB";
            Map<String, String> headers = defaultHeadersWithUA(
                    "https://www.cztv.com/", userAgent);
            headers.put("Accept", "application/json");

            HttpFetcher.Response resp = HttpFetcher.get(url, headers);
            if (resp.code != 200) {
                LogUtil.e(TAG + ": playInfo returned " + resp.code);
                return null;
            }

            JSONObject root = new JSONObject(resp.bodyAsString());
            if (root.optInt("code", -1) != 200) {
                LogUtil.e(TAG + ": playInfo error: " + root.optString("msg", "unknown"));
                return null;
            }

            JSONObject data = root.optJSONObject("data");
            if (data == null) return null;

            JSONArray streams = data.optJSONArray("multiBitrateStreamList");
            if (streams == null || streams.length() == 0) return null;

            List<JSONObject> candidates = new ArrayList<>();
            for (int i = 0; i < streams.length(); i++) {
                JSONObject stream = streams.optJSONObject(i);
                if (stream == null) continue;
                String code = stream.optString("bitrateCode", "");
                if ("AUDIO".equalsIgnoreCase(code)) continue;
                JSONArray urlList = stream.optJSONArray("urlList");
                if (urlList == null || urlList.length() == 0) continue;
                candidates.add(stream);
            }

            if (candidates.isEmpty()) return null;

            JSONObject selected = selectByQuality(candidates);
            JSONArray urlList = selected.optJSONArray("urlList");
            if (urlList == null || urlList.length() == 0) return null;

            String rawUrl = urlList.optString(0, "");
            if (rawUrl.isEmpty()) return null;

            PlayInfoResult result = new PlayInfoResult();
            result.channelName = data.optString("channelName", "");
            result.quality = selected.optString("bitrateCode", "720P");
            result.m3u8Url = signStreamUrl(rawUrl);
            return result;

        } catch (Exception e) {
            LogUtil.e(TAG + ": fetch playInfo failed", e);
            return null;
        }
    }

    private static JSONObject selectByQuality(List<JSONObject> candidates) {
        for (String pref : QUALITY_PREFERENCE) {
            for (JSONObject c : candidates) {
                if (pref.equalsIgnoreCase(c.optString("bitrateCode", ""))) {
                    return c;
                }
            }
        }
        return candidates.get(0);
    }

    private static String signStreamUrl(String rawUrl) {
        try {
            java.net.URL parsed = new java.net.URL(rawUrl);
            String pathname = parsed.getPath();
            long timestamp = System.currentTimeMillis();

            String signStr = pathname + "-" + timestamp + "-0-0-" + getAuthSalt();
            MessageDigest md = MessageDigest.getInstance("MD5");
            byte[] digest = md.digest(signStr.getBytes("UTF-8"));
            StringBuilder hex = new StringBuilder();
            for (byte b : digest) {
                hex.append(String.format("%02x", b));
            }

            String separator = rawUrl.contains("?") ? "&" : "?";
            return rawUrl + separator + "auth_key=" + timestamp + "-0-0-" + hex.toString();
        } catch (Exception e) {
            LogUtil.w(TAG + ": sign stream URL failed, using raw: " + e.getMessage());
            return rawUrl;
        }
    }

    // ======================== 签名盐自动抓取 ========================

    /**
     * 拉取纯文本资源。HttpFetcher 已支持 gzip 解压与最多 5 次重定向。
     */
    private static String httpGetText(String url) {
        try {
            Map<String, String> h = new HashMap<>();
            h.put("User-Agent", FETCH_UA);
            h.put("Referer", "https://www.cztv.com/");
            HttpFetcher.Response resp = HttpFetcher.get(url, h);
            if (resp.code == 200) return resp.bodyAsString();
        } catch (Exception ignored) {
        }
        return null;
    }

    /**
     * 三步自动抓取签名盐：首页 HTML -> 入口 JS -> 取流逻辑 chunk，盐以明文 "-0-0-<盐>" 出现。
     */
    private static String fetchAuthSalt() {
        try {
            String html = httpGetText(PAGE_URL);
            if (html == null) return null;

            Matcher idxMatcher = INDEX_JS_PAT.matcher(html);
            if (!idxMatcher.find()) return null;
            String hash = idxMatcher.group(1);

            String indexJs = httpGetText(PAGE_URL + "assets/index-" + hash + ".js");
            if (indexJs == null) return null;

            Matcher chunkMatcher = CHUNK_PAT.matcher(indexJs);
            if (!chunkMatcher.find()) return null;
            String chunkHash = chunkMatcher.group(1);

            String chunkJs = httpGetText(PAGE_URL + "assets/directSeedingTV-" + chunkHash + ".js");
            if (chunkJs == null) return null;

            Matcher saltMatcher = SALT_PAT.matcher(chunkJs);
            if (saltMatcher.find()) return saltMatcher.group(1);
            return null;
        } catch (Exception e) {
            LogUtil.e(TAG + ": fetch auth salt failed", e);
            return null;
        }
    }

    /**
     * 启动/复用后台刷新，返回可等待的 FutureTask（盐仍新鲜时返回 null，直接使用 sAuthSalt）。
     */
    private static FutureTask<String> ensureAuthSaltAsync() {
        long now = System.currentTimeMillis();
        synchronized (sSaltLock) {
            if (sAuthSaltCheckedAt != 0 && now - sAuthSaltCheckedAt < SALT_CACHE_TTL_MS) {
                return null;
            }
            if (sSaltRefreshTask != null && !sSaltRefreshTask.isDone()) {
                return sSaltRefreshTask;
            }
            FutureTask<String> task = new FutureTask<>(new Callable<String>() {
                @Override
                public String call() {
                    String fetched = fetchAuthSalt();
                    if (fetched != null) {
                        if (!fetched.equals(sAuthSalt)) {
                            sAuthSalt = fetched;
                            persistAuthSalt(fetched);
                            LogUtil.i(TAG + ": auth salt refreshed from cloud and persisted");
                        } else {
                            LogUtil.i(TAG + ": auth salt unchanged");
                        }
                    } else {
                        LogUtil.w(TAG + ": auth salt fetch failed, keep current value");
                    }
                    sAuthSaltCheckedAt = System.currentTimeMillis();
                    return sAuthSalt;
                }
            });
            sSaltRefreshTask = task;
            new Thread(task, "cztv-salt-refresh").start();
            return task;
        }
    }

    /**
     * 等待盐就绪（含冷却期与并发去重）。解析运行在线程池，允许短暂阻塞。
     * 冷启动时 sAuthSalt 已由持久化值/内置硬编码填充，永不返回 null，直接秒出。
     */
    private static String getAuthSalt() {
        return sAuthSalt;
    }

    /** 冷启动加载盐：优先持久化的历史成功值，否则回退内置硬编码。 */
    private static String loadAuthSalt() {
        try {
            String persisted = Platforms.get().readPersistedText(AUTH_SALT_PERSIST_KEY);
            if (persisted != null && !persisted.isEmpty()) {
                LogUtil.i(TAG + ": auth salt loaded from persisted state");
                return persisted;
            }
        } catch (Exception ignored) {
        }
        return AUTH_SALT;
    }

    /** 云端抓到新盐后落盘，供下次冷启动直接复用（失败静默忽略）。 */
    private static void persistAuthSalt(String salt) {
        try {
            Platforms.get().writePersistedText(AUTH_SALT_PERSIST_KEY, salt);
        } catch (Exception ignored) {
        }
    }
}