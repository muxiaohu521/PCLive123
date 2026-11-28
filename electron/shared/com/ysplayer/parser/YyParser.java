package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import org.json.JSONObject;

import java.net.URL;
import java.util.HashMap;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * YY直播 解析器（yy.com）。
 *
 * 对齐 PCLive1.5 sites/yy.js 取流链路：
 * 1. 从 URL 提取直播间 ID（sid/uid/room_id 参数或路径）
 * 2. 调用 interface.yy.com/hls/new/get 换流接口（JSONP）
 * 3. 提取 data.hls 作为播放地址
 */
public class YyParser extends BaseParser {

    private static final String TAG = "YyParser";
    private static final Pattern ROOM_PATTERN =
            Pattern.compile("yy\\.com/(\\d{4,12})(?:[/?#]|$)", Pattern.CASE_INSENSITIVE);

    @Override
    public String getName() { return "YY"; }

    @Override
    public boolean canParse(String url) {
        return url != null && extractRoomId(url) != null;
    }

    private static String extractRoomId(String url) {
        if (url == null) return null;
        try {
            URL u = new URL(url);
            String q = u.getQuery();
            if (q != null) {
                for (String key : new String[] { "sid", "uid", "room_id" }) {
                    String v = queryParam(q, key);
                    if (v != null && v.matches("\\d{4,12}")) return v;
                }
            }
        } catch (Exception ignore) {
        }
        Matcher m = ROOM_PATTERN.matcher(url);
        return m.find() ? m.group(1) : null;
    }

    private static String queryParam(String query, String key) {
        if (query == null) return null;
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
        return null;
    }

    @Override
    public void parse(final String url, final String userAgent, final ParseCallback callback) {
        executeParse(url, userAgent, new Runnable() {
            @Override
            public void run() {
                try {
                    String roomId = extractRoomId(url);
                    if (roomId == null) {
                        callback.onError("YY：无法解析直播间 ID");
                        return;
                    }
                    String ua = resolveUa(userAgent);
                    Map<String, String> headers = new HashMap<>();
                    headers.put("User-Agent", ua);
                    headers.put("Referer", "https://www.yy.com/" + roomId);
                    headers.put("Accept", "*/*");

                    String api = "https://interface.yy.com/hls/new/get/"
                            + roomId + "/" + roomId + "/1200?source=wapyy&callback=jsonp1";
                    HttpFetcher.Response resp = HttpFetcher.get(api, headers);
                    if (resp.code != 200) {
                        callback.onError("YY：换流接口返回 HTTP " + resp.code);
                        return;
                    }

                    JSONObject data = extractJsonp(resp.bodyAsString());
                    if (data == null || data.optInt("code", -1) != 0) {
                        callback.onError("YY：换流接口返回异常");
                        return;
                    }
                    String streamUrl = data.optString("hls");
                    if (streamUrl == null || streamUrl.isEmpty()) {
                        callback.onError("YY：未获取到直播流地址");
                        return;
                    }

                    Map<String, String> streamHeaders = new HashMap<>();
                    streamHeaders.put("User-Agent", ua);
                    streamHeaders.put("Referer", "https://www.yy.com/" + roomId);

                    LogUtil.i(TAG + ": room=" + roomId + " -> " + streamUrl);
                    callback.onSuccess(new ParseResult(streamUrl, "YY直播", "HD", streamHeaders, null));
                } catch (Exception e) {
                    LogUtil.e(TAG + ": parse error", e);
                    callback.onError("YY：解析失败 " + e.getMessage());
                }
            }
        });
    }

    private static JSONObject extractJsonp(String text) {
        if (text == null) return null;
        int start = text.indexOf('(');
        int end = text.lastIndexOf(')');
        if (start < 0 || end < start) return null;
        try {
            return new JSONObject(text.substring(start + 1, end));
        } catch (Exception e) {
            return null;
        }
    }
}