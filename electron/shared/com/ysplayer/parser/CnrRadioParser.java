package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.URL;
import java.net.URLEncoder;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 央广云听/央广网广播 解析器（radio.cn / cnr.cn）。
 *
 * 对齐 PCLive1.5 sites/cnr-radio.js 取流链路：
 * 1. 从 URL 解析 channelId / channelName / cnrId
 * 2. 主路径：云听（radio.cn）频道列表（MD5 网关验签）匹配后取音频流
 * 3. 备选路径：央广网（cnr.cn）按 cnrId 经 pacc 现签
 *
 * 纯 HTTP + MD5 签名，广播音频流（audioOnly）。
 */
public class CnrRadioParser extends BaseParser {

    private static final String TAG = "CnrRadioParser";
    private static final String YT_LIST_API = "https://ytmsout.radio.cn/web/appBroadcast/list";
    private static final String YT_PAGE = "https://www.radio.cn/";
    private static final String YT_SIGN_KEY = "f0fc4c668392f9f9a447e48584c214ee";
    private static final String CNRWEB_STREAM_API = "https://pacc.cnr.cn/ygw/getlivechannel";
    private static final String CNRWEB_PAGE = "https://www.cnr.cn/";

    private static final Map<String, LocalHttpProxy> sProxies = new ConcurrentHashMap<>();

    @Override
    public String getName() { return "央广云听/央广网广播"; }

    @Override
    public void clearCache() {
        stopAllProxies();
    }

    @Override
    public boolean canParse(String url) {
        if (url == null) return false;
        String l = url.toLowerCase();
        return l.contains("radio.cn") || l.contains("cnr.cn");
    }

    @Override
    public void parse(final String url, final String userAgent, final ParseCallback callback) {
        executeParse(url, userAgent, new Runnable() {
            @Override
            public void run() {
                try {
                    String ua = resolveUa(userAgent);
                    String id = "";
                    String name = "";
                    String cnrId = "";
                    try {
                        URL u = new URL(url);
                        id = safeQuery(u.getQuery(), "channelId");
                        name = safeQuery(u.getQuery(), "channelName");
                        cnrId = safeQuery(u.getQuery(), "cnrId");
                    } catch (Exception ignore) {
                    }

                    // 主路径：云听解析。
                    try {
                        List<RadioChannel> channels = ytGetChannels(ua);
                        for (RadioChannel c : channels) {
                            boolean hit = (!id.isEmpty() && id.equals(c.id))
                                    || (!name.isEmpty() && normalizeName(name).equals(normalizeName(c.name)));
                            if (hit) {
                                Map<String, String> headers = new HashMap<>();
                                headers.put("User-Agent", ua);
                                headers.put("Referer", YT_PAGE);
                                String key = c.id.isEmpty() ? c.name : c.id;
                                String localUrl = startProxy(key, c.streamUrl, headers);
                                LogUtil.i(TAG + ": 云听 " + c.name + " via proxy " + localUrl);
                                ParseResult r = new ParseResult(localUrl, c.name, "HD", headers, null);
                                r.setAudioOnly(true);
                                callback.onSuccess(r);
                                return;
                            }
                        }
                    } catch (Exception ignore) {
                    }

                    // 备选路径：央广网解析。
                    if (!cnrId.isEmpty()) {
                        String stream = cnrWebResolveStream(ua, cnrId);
                        if (!stream.isEmpty()) {
                            Map<String, String> headers = new HashMap<>();
                            headers.put("User-Agent", ua);
                            headers.put("Referer", CNRWEB_PAGE);
                            String localUrl = startProxy(cnrId, stream, headers);
                            LogUtil.i(TAG + ": 央广网 " + cnrId + " via proxy " + localUrl);
                            ParseResult r = new ParseResult(localUrl, "央广网广播", "HD", headers, null);
                            r.setAudioOnly(true);
                            callback.onSuccess(r);
                            return;
                        }
                    }
                    callback.onError("央广广播：未匹配到目标频道");
                } catch (Exception e) {
                    LogUtil.e(TAG + ": parse error", e);
                    callback.onError("央广广播：解析失败 " + e.getMessage());
                }
            }
        });
    }

    // ========== 云听（radio.cn）==========

    // 网关验签：排序参数 + &timestamp=<毫秒> + &key=<盐> 的 MD5 大写。
    private static String ytSign(String timestamp) {
        String str = "categoryId=0&provinceCode=0&timestamp=" + timestamp + "&key=" + YT_SIGN_KEY;
        return Crypto.md5(str).toUpperCase();
    }

    private static List<RadioChannel> ytGetChannels(String ua) throws Exception {
        String timestamp = String.valueOf(System.currentTimeMillis());
        String url = YT_LIST_API + "?categoryId=0&provinceCode=0";
        Map<String, String> headers = new HashMap<>();
        headers.put("User-Agent", ua);
        headers.put("Content-Type", "application/json");
        headers.put("equipmentId", "0000");
        headers.put("platformCode", "WEB");
        headers.put("timestamp", timestamp);
        headers.put("sign", ytSign(timestamp));
        headers.put("Referer", YT_PAGE);
        headers.put("Accept", "application/json, text/plain, */*");

        HttpFetcher.Response resp = HttpFetcher.get(url, headers);
        if (resp.code != 200) throw new Exception("HTTP " + resp.code);
        JSONObject json = new JSONObject(resp.bodyAsString());

        JSONArray rows = ytFindList(json);
        List<RadioChannel> channels = new ArrayList<>();
        if (rows == null) return channels;
        Set<String> seen = new HashSet<>();
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row == null) continue;
            String name = ytChannelName(row);
            String id = ytChannelId(row);
            String streamUrl = ytChannelStreamUrl(row);
            if (name.isEmpty() || streamUrl.isEmpty()) continue;
            String key = id.isEmpty() ? name : id;
            if (seen.contains(key)) continue;
            seen.add(key);
            channels.add(new RadioChannel(id, name, streamUrl));
        }
        if (channels.isEmpty()) throw new Exception("no channels");
        return channels;
    }

    private static JSONArray ytFindList(JSONObject json) {
        if (json == null) return null;
        JSONObject data = json.optJSONObject("data");
        Object[] candidates = new Object[] {
            data != null ? data.optJSONArray("list") : null,
            data != null ? data.optJSONArray("broadcastList") : null,
            data != null ? data.optJSONArray("channels") : null,
            data != null ? data.optJSONArray("content") : null,
            data,
            json.optJSONArray("data"),
            json.optJSONArray("list"),
            json.optJSONArray("result"),
            json.optJSONArray("content"),
            json.optJSONArray("broadcastList"),
        };
        for (Object c : candidates) {
            if (c instanceof JSONArray) return (JSONArray) c;
        }
        return null;
    }

    private static String ytChannelName(JSONObject row) {
        String[] keys = { "title", "broadcastName", "broadcastTitle", "name", "programName", "channelName" };
        for (String k : keys) {
            String v = row.optString(k);
            if (v != null && !v.isEmpty()) return v.replaceAll("\\s+", " ").trim();
        }
        return "";
    }

    private static String ytChannelId(JSONObject row) {
        String[] keys = { "contentId", "broadcastId", "id", "channelId", "programId", "code" };
        for (String k : keys) {
            String v = row.optString(k);
            if (v != null && !v.isEmpty()) return v.trim();
        }
        return "";
    }

    private static String ytChannelStreamUrl(JSONObject row) {
        String[] keys = { "playUrlMulti", "mp3PlayUrlHigh", "mp3PlayUrl", "playUrl",
                "hlsUrl", "streamUrl", "playUrlLow" };
        for (String k : keys) {
            String s = row.optString(k).trim();
            if (!s.isEmpty() && (s.startsWith("http://") || s.startsWith("https://"))) return s;
        }
        return "";
    }

    // ========== 央广网（cnr.cn）==========

    private static String cnrWebResolveStream(String ua, String channelId) {
        try {
            String url = CNRWEB_STREAM_API + "?channelId="
                    + URLEncoder.encode(channelId, "UTF-8") + "&111";
            Map<String, String> headers = new HashMap<>();
            headers.put("User-Agent", ua);
            headers.put("Referer", CNRWEB_PAGE);
            headers.put("Accept", "application/json, text/plain, */*");
            HttpFetcher.Response resp = HttpFetcher.get(url, headers);
            if (resp.code != 200) return "";
            JSONObject json = new JSONObject(resp.bodyAsString());
            JSONArray detail = cnrWebDetail(json);
            if (detail == null || detail.length() == 0) return "";
            return cnrWebStreamUrl(detail.optJSONObject(0));
        } catch (Exception e) {
            return "";
        }
    }

    private static JSONArray cnrWebDetail(JSONObject json) {
        JSONObject data = json.optJSONObject("data");
        JSONArray categories = data == null ? null : data.optJSONArray("categories");
        if (categories == null || categories.length() == 0) return null;
        JSONObject first = categories.optJSONObject(0);
        return first == null ? null : first.optJSONArray("detail");
    }

    private static String cnrWebStreamUrl(JSONObject row) {
        JSONArray arr = row == null ? null : row.optJSONArray("other_info11");
        if (arr == null) return "";
        for (int i = 0; i < arr.length(); i++) {
            JSONObject it = arr.optJSONObject(i);
            String s = it == null ? "" : it.optString("url").trim();
            if (s.startsWith("http://") || s.startsWith("https://")) return s;
        }
        return "";
    }

    // ========== 工具 ==========

    /** 清单拉取与分片转发统一下沉到 LocalHttpProxy（音频 HLS 分片同样适用）。 */
    private static String startProxy(String key, String streamUrl, Map<String, String> headers) throws Exception {
        stopAllProxies();
        String host = new URL(streamUrl).getHost();
        String m3u8Base = streamUrl.substring(0, streamUrl.lastIndexOf('/') + 1);
        LocalHttpProxy proxy = new LocalHttpProxy(host, streamUrl, m3u8Base, headers);
        int port = proxy.start();
        sProxies.put(key, proxy);
        LogUtil.i(TAG + ": proxy started on port " + port + " for " + key);
        return proxy.getLocalUrl();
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

    private static String normalizeName(String n) {
        String s = n == null ? "" : n.replaceAll("\\s+", " ").trim();
        if ("维吾尔语广播".equals(s)) return "维语广播";
        if ("哈萨克语广播".equals(s)) return "哈语广播";
        return s;
    }

    private static String safeQuery(String query, String key) {
        if (query == null) return "";
        for (String pair : query.split("&")) {
            int eq = pair.indexOf('=');
            if (eq < 0) continue;
            if (key.equals(pair.substring(0, eq))) {
                try {
                    return java.net.URLDecoder.decode(pair.substring(eq + 1), "UTF-8");
                } catch (Exception e) {
                    return pair.substring(eq + 1);
                }
            }
        }
        return "";
    }

    private static class RadioChannel {
        final String id;
        final String name;
        final String streamUrl;

        RadioChannel(String id, String name, String streamUrl) {
            this.id = id;
            this.name = name;
            this.streamUrl = streamUrl;
        }
    }
}