package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 抖音直播 解析器（live.douyin.com）。
 *
 * 对齐 PCLive1.5 sites/douyin.js 取流链路：
 * 1. 从直播间 URL 提取 roomId
 * 2. 抓取直播间 HTML，从 self.__pace_f.push([...]) 中还原 flight data
 * 3. 递归定位 stream_url / flv_pull_url，按 FULL_HD1/HD1/SD2/SD1 选画质
 *
 * 纯 HTTP + 正则 + JSON，无签名。
 */
public class DouyinParser extends BaseParser {

    private static final String TAG = "DouyinParser";

    private static final String LIVE_PAGE = "https://live.douyin.com/";
    private static final String[] TIERS = { "FULL_HD1", "HD1", "SD2", "SD1" };

    private static final Pattern ROOM_PATTERN =
            Pattern.compile("live\\.douyin\\.com/([a-zA-Z0-9_-]{1,64})(?:[/?#]|$)", Pattern.CASE_INSENSITIVE);
    private static final Pattern PACE_PATTERN =
            Pattern.compile("self\\.__pace_f\\.push\\(\\s*\\[\\s*\\d+\\s*,\\s*\"((?:[^\"\\\\]|\\\\.)*)\"\\s*\\]\\s*\\)");

    @Override
    public String getName() { return "抖音直播"; }

    @Override
    public boolean canParse(String url) {
        return url != null && extractRoomId(url) != null;
    }

    private static String extractRoomId(String url) {
        if (url == null) return null;
        Matcher m = ROOM_PATTERN.matcher(url);
        return m.find() ? m.group(1) : null;
    }

    @Override
    public void parse(final String url, final String userAgent, final ParseCallback callback) {
        executeParse(url, userAgent, new Runnable() {
            @Override
            public void run() {
                try {
                    String rid = extractRoomId(url);
                    if (rid == null) {
                        callback.onError("抖音：无法解析直播间 ID");
                        return;
                    }

                    Map<String, String> pageHeaders = new HashMap<>();
                    pageHeaders.put("User-Agent", resolveUa(userAgent));
                    pageHeaders.put("Accept", "text/html,application/xhtml+xml");
                    pageHeaders.put("Accept-Language", "zh-CN,zh;q=0.9");
                    pageHeaders.put("Referer", LIVE_PAGE);

                    HttpFetcher.Response resp = HttpFetcher.get(
                            "https://live.douyin.com/" + rid, pageHeaders);
                    if (resp.code != 200) {
                        callback.onError("抖音：直播间页面返回 HTTP " + resp.code);
                        return;
                    }

                    String html = resp.bodyAsString();
                    String streamUrl = null;
                    for (JSONObject data : extractFlightData(html)) {
                        streamUrl = findStreamUrl(data);
                        if (streamUrl != null) break;
                    }
                    if (streamUrl == null) {
                        callback.onError("抖音：未获取到直播流地址");
                        return;
                    }

                    Map<String, String> streamHeaders = new HashMap<>();
                    streamHeaders.put("User-Agent", resolveUa(userAgent));
                    streamHeaders.put("Referer", LIVE_PAGE);

                    LogUtil.i(TAG + ": room=" + rid + " -> " + streamUrl);
                    callback.onSuccess(new ParseResult(streamUrl, "抖音直播", "HD", streamHeaders, null));
                } catch (Exception e) {
                    LogUtil.e(TAG + ": parse error", e);
                    callback.onError("抖音：解析失败 " + e.getMessage());
                }
            }
        });
    }

    // 从 HTML 中还原 flight data：匹配 self.__pace_f.push([数字, "转义JSON字符串"]) 并解析。
    private static List<JSONObject> extractFlightData(String html) {
        List<JSONObject> values = new ArrayList<>();
        if (html == null || html.isEmpty()) return values;
        Matcher m = PACE_PATTERN.matcher(html);
        while (m.find()) {
            String raw = m.group(1);
            String decoded;
            try {
                decoded = new JSONArray("[\"" + raw + "\"]").getString(0);
            } catch (Exception e) {
                continue;
            }
            if (decoded == null || decoded.isEmpty()) continue;
            int idx = decoded.indexOf(':');
            if (idx < 0) continue;
            String body = decoded.substring(idx + 1);
            while (!body.isEmpty() && body.charAt(0) != '{' && body.charAt(0) != '[') {
                body = body.substring(1);
            }
            if (body.isEmpty()) continue;
            try {
                values.add(new JSONObject(body));
            } catch (Exception e) {
                try {
                    JSONArray arr = new JSONArray(body);
                    for (int i = 0; i < arr.length(); i++) {
                        Object o = arr.opt(i);
                        if (o instanceof JSONObject) values.add((JSONObject) o);
                    }
                } catch (Exception ignore) {
                }
            }
        }
        return values;
    }

    // 递归定位 stream_url / flv_pull_url，返回选中的画质流地址。
    private static String findStreamUrl(Object node) {
        if (node instanceof JSONObject) {
            JSONObject obj = (JSONObject) node;
            Object su = obj.opt("stream_url");
            if (su instanceof JSONObject) {
                String u = selectStream((JSONObject) su);
                if (u != null) return u;
            } else if (su instanceof String) {
                return (String) su;
            }
            Object fpu = obj.opt("flv_pull_url");
            if (fpu instanceof JSONObject) {
                JSONObject wrapper = new JSONObject();
                try {
                    wrapper.put("flv_pull_url", fpu);
                } catch (Exception ignore) {
                }
                String u = selectStream(wrapper);
                if (u != null) return u;
            }
            Iterator<String> keys = obj.keys();
            while (keys.hasNext()) {
                Object v = obj.opt(keys.next());
                if (v instanceof JSONObject || v instanceof JSONArray) {
                    String u = findStreamUrl(v);
                    if (u != null) return u;
                }
            }
        } else if (node instanceof JSONArray) {
            JSONArray arr = (JSONArray) node;
            for (int i = 0; i < arr.length(); i++) {
                String u = findStreamUrl(arr.opt(i));
                if (u != null) return u;
            }
        }
        return null;
    }

    private static String selectStream(JSONObject streams) {
        if (streams == null) return null;
        JSONObject flvMap = streams.optJSONObject("flv_pull_url");
        String u = selectTier(flvMap);
        if (u != null) return u;
        JSONObject hlsMap = streams.optJSONObject("hls_pull_url_map");
        return selectTier(hlsMap);
    }

    private static String selectTier(JSONObject map) {
        if (map == null) return null;
        for (String tier : TIERS) {
            String u = map.optString(tier);
            if (u != null && !u.isEmpty()) return u;
        }
        return null;
    }
}