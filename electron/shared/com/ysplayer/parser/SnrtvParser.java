package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public class SnrtvParser extends BaseParser {

    private static final String TAG = "SnrtvParser";
    private static final String DOMAIN = "snrtv.com";
    private static final String CATALOG_URL =
            "https://toutiao.cnwest.com/static/v1/group/stream.js";
    private static final Pattern S_TV_RE =
            Pattern.compile("\\bvar\\s+sTV\\s*=\\s*\"([A-Za-z0-9+/=]+)\"");
    private static final Pattern S_RADIO_RE =
            Pattern.compile("\\bvar\\s+sRadio\\s*=\\s*\"([A-Za-z0-9+/=]+)\"");
    private static final long CATALOG_REFRESH_MS = 5 * 60 * 1000L;
    private static final long CATALOG_HARD_TTL_MS = 24 * 60 * 60 * 1000L;

    private static volatile Map<String, String> sCatalogCache;
    private static volatile long sCatalogRefreshAt;
    private static volatile long sCatalogHardExpiresAt;
    private static final Object sCatalogLock = new Object();
    private static final Map<String, LocalHttpProxy> sProxies = new ConcurrentHashMap<>();

    @Override
    public String getName() {
        return "陕西网络广播电视台";
    }

    @Override
    public void clearCache() {
        stopAllProxies();
        sCatalogCache = null;
        sCatalogRefreshAt = 0;
        sCatalogHardExpiresAt = 0;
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
                    String key = extractChannelKey(url);
                    if (key == null) {
                        callback.onError("陕西台URL缺少频道标识");
                        return;
                    }
                    final String channelKey = key;

                    String m3u8Url = resolveM3u8(channelKey, userAgent);
                    if (m3u8Url == null) {
                        callback.onError("陕西台未找到频道流地址");
                        return;
                    }

                    Map<String, String> headers = new HashMap<>();
                    headers.put("Referer", "http://live.snrtv.com/");

                    // 清单拉取与分片转发统一下沉到 LocalHttpProxy（对齐山西/东北接入模式）
                    stopAllProxies();
                    String cdnHost = new java.net.URL(m3u8Url).getHost();
                    String m3u8Base = m3u8Url.substring(0, m3u8Url.lastIndexOf('/') + 1);
                    LocalHttpProxy proxy = new LocalHttpProxy(cdnHost, m3u8Url, m3u8Base, headers);
                    // 被动续签兜底：清单 404（官方随机串换名）时强制重读目录换新地址。
                    // 地址无短效签名、只有随机串会整体换名，无需按固定间隔主动预签。
                    proxy.setManifestUrlRefresher(new LocalHttpProxy.ManifestUrlRefresher() {
                        @Override
                        public String refreshM3u8Url() {
                            return refreshM3u8(channelKey, userAgent);
                        }
                    });
                    int port = proxy.start();
                    sProxies.put(channelKey, proxy);
                    String localUrl = proxy.getLocalUrl();

                    LogUtil.i(TAG + ": key=" + key + " -> " + m3u8Url
                            + " via proxy " + localUrl);
                    callback.onSuccess(new ParseResult(localUrl, "陕西", "默认",
                            headers, null));
                } catch (Exception e) {
                    LogUtil.e(TAG + ": parse failed", e);
                    callback.onError("陕西台解析异常: " + e.getMessage());
                }
            }
        });
    }

    private static String extractChannelKey(String url) {
        int lastSlash = url.lastIndexOf('/');
        if (lastSlash < 0) return null;
        String key = url.substring(lastSlash + 1);
        int q = key.indexOf('?');
        if (q >= 0) key = key.substring(0, q);
        if (key.isEmpty()) return null;
        return key;
    }

    private static String resolveM3u8(String key, String userAgent) throws Exception {
        Map<String, String> catalog = getCatalog(userAgent);
        if (catalog == null) return null;

        String m3u8Url = catalog.get(key);
        if (m3u8Url == null) {
            LogUtil.e(TAG + ": key=" + key + " 不在频道目录中");
            return null;
        }

        return m3u8Url + "?_=" + (System.currentTimeMillis() / 1000L);
    }

    /** 续签：清单 404（随机串换名）时强制重读目录，换当前随机串对应的新地址。 */
    private static String refreshM3u8(String key, String userAgent) {
        try {
            Map<String, String> catalog = getCatalog(userAgent, true);
            if (catalog == null) return null;
            String m3u8Url = catalog.get(key);
            if (m3u8Url == null) {
                LogUtil.e(TAG + ": key=" + key + " 不在频道目录中");
                return null;
            }
            return m3u8Url + "?_=" + (System.currentTimeMillis() / 1000L);
        } catch (Exception e) {
            LogUtil.w(TAG + ": refresh failed: " + e.getMessage());
            return null;
        }
    }

    private static Map<String, String> getCatalog(String userAgent) {
        return getCatalog(userAgent, false);
    }

    /** @param forceRefresh 续签时绕过缓存，强制重读频道目录（随机串换名后旧地址 404）。 */
    private static Map<String, String> getCatalog(String userAgent, boolean forceRefresh) {
        long now = System.currentTimeMillis();

        Map<String, String> hit = sCatalogCache;
        if (!forceRefresh && hit != null && now < sCatalogRefreshAt) {
            return hit;
        }

        synchronized (sCatalogLock) {
            hit = sCatalogCache;
            if (!forceRefresh && hit != null && now < sCatalogRefreshAt) {
                return hit;
            }

            try {
                LogUtil.d(TAG + ": 拉取频道目录...");
                Map<String, String> fresh =
                        fetchAndDecodeCatalog(userAgent);
                sCatalogCache = fresh;
                sCatalogRefreshAt = now + CATALOG_REFRESH_MS;
                sCatalogHardExpiresAt = now + CATALOG_HARD_TTL_MS;
                LogUtil.i(TAG + ": 频道目录更新成功, " + fresh.size() + "个频道");
                return fresh;
            } catch (Exception e) {
                LogUtil.e(TAG + ": 目录拉取失败", e);
                if (hit != null && now < sCatalogHardExpiresAt) {
                    sCatalogRefreshAt = now + CATALOG_REFRESH_MS;
                    return hit;
                }
                return null;
            }
        }
    }

    private static Map<String, String> fetchAndDecodeCatalog(String userAgent)
            throws Exception {
        Map<String, String> reqHeaders = new HashMap<>();
        reqHeaders.put("User-Agent", resolveUa(userAgent));
        reqHeaders.put("Accept", "*/*");
        reqHeaders.put("Referer", "http://live.snrtv.com/");

        HttpFetcher.Response resp = HttpFetcher.get(CATALOG_URL, reqHeaders);
        if (resp.code != 200) {
            throw new Exception("stream.js HTTP " + resp.code);
        }

        String script = resp.bodyAsString();
        return decodeCatalog(script);
    }

    static Map<String, String> decodeCatalog(String script) throws Exception {
        Matcher tvMatcher = S_TV_RE.matcher(script);
        Matcher radioMatcher = S_RADIO_RE.matcher(script);

        if (!tvMatcher.find() || !radioMatcher.find()) {
            throw new Exception("频道目录格式已变化：找不到sTV/sRadio");
        }

        String sTv = tvMatcher.group(1);
        String sRadio = radioMatcher.group(1);

        if (sTv.length() < 32 || sRadio.length() < 16) {
            throw new Exception("频道目录密钥长度异常");
        }

        byte[] keyBytes = sTv.substring(0, 16).getBytes("UTF-8");
        byte[] ivBytes = sRadio.substring(0, 16).getBytes("UTF-8");
        byte[] encrypted = Crypto.base64Decode(sTv.substring(16));

        SecretKeySpec keySpec = new SecretKeySpec(keyBytes, "AES");
        IvParameterSpec ivSpec = new IvParameterSpec(ivBytes);
        Cipher cipher = Cipher.getInstance("AES/CBC/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, keySpec, ivSpec);
        byte[] decrypted = cipher.doFinal(encrypted);

        String jsonStr = new String(decrypted, "UTF-8").replaceFirst("\0+$", "");

        org.json.JSONObject data = new org.json.JSONObject(jsonStr);
        org.json.JSONObject sxbc = data.getJSONObject("sxbc");
        if (sxbc == null) {
            throw new Exception("频道目录中没有电视分组");
        }

        Map<String, String> urls = new HashMap<>();
        java.util.Iterator<String> it = sxbc.keys();
        while (it.hasNext()) {
            String key = it.next();
            org.json.JSONObject ch = sxbc.optJSONObject(key);
            if (ch == null) continue;
            String m3u8 = ch.optString("m3u8", "");
            if (m3u8.isEmpty()) continue;

            try {
                java.net.URL parsed = new java.net.URL(m3u8);
                if (!"stream.snrtv.com".equals(parsed.getHost())) continue;
                String path = parsed.getPath();
                if (path == null || !path.endsWith(".m3u8")) continue;
                urls.put(key, m3u8);
                LogUtil.d(TAG + ": 发现频道 key=" + key + " name=" +
                        ch.optString("name", "") + " url=" + m3u8);
            } catch (Exception e) {
                LogUtil.e(TAG + ": 频道地址无效 key=" + key, e);
            }
        }

        if (urls.isEmpty()) {
            throw new Exception("频道目录中没有可用频道");
        }
        return urls;
    }

    private static void stopProxy(String key) {
        LocalHttpProxy old = sProxies.remove(key);
        if (old != null) {
            old.stop();
        }
    }

    private static void stopAllProxies() {
        for (String k : new ArrayList<>(sProxies.keySet())) {
            stopProxy(k);
        }
    }
}