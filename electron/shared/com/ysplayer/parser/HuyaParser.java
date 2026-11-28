package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.Deque;
import java.util.HashMap;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 虎牙直播 解析器（huya.com）。
 *
 * 对齐 PCLive1.5 sites/huya.js 取流链路：
 * 1. 抓取播放页 HTML，提取 hyPlayerConfig stream JSON
 * 2. 遍历 gameStreamInfoList，拼接 FLV/HLS 直链（含反盗链 antiCode）
 */
public class HuyaParser extends BaseParser {

    private static final String TAG = "HuyaParser";
    private static final Pattern ROOM_PATTERN =
            Pattern.compile("huya\\.com/([a-zA-Z0-9_-]{1,64})(?:[/?#]|$)", Pattern.CASE_INSENSITIVE);

    @Override
    public String getName() { return "虎牙"; }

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
                        callback.onError("虎牙：无法解析直播间 ID");
                        return;
                    }
                    String ua = resolveUa(userAgent);
                    Map<String, String> pageHeaders = new HashMap<>();
                    pageHeaders.put("User-Agent", ua);
                    pageHeaders.put("Referer", "https://www.huya.com/");
                    pageHeaders.put("Accept", "text/html,application/xhtml+xml");

                    HttpFetcher.Response resp = HttpFetcher.get(
                            "https://www.huya.com/" + rid, pageHeaders);
                    if (resp.code != 200) {
                        callback.onError("虎牙：播放页返回 HTTP " + resp.code);
                        return;
                    }

                    String html = resp.bodyAsString();
                    JSONObject streamData = extractJsonObject(html, "stream:");
                    if (streamData == null) streamData = extractJsonObject(html, "\"stream\":");
                    JSONArray dataList = streamData == null ? null : streamData.optJSONArray("data");
                    String streamUrl = null;
                    if (dataList != null) {
                        streamUrl = pickStream(dataList);
                    }
                    if (streamUrl == null) {
                        callback.onError("虎牙：未获取到直播流地址");
                        return;
                    }

                    Map<String, String> streamHeaders = new HashMap<>();
                    streamHeaders.put("User-Agent", ua);
                    streamHeaders.put("Referer", "https://www.huya.com/");

                    LogUtil.i(TAG + ": room=" + rid + " -> " + streamUrl);
                    callback.onSuccess(new ParseResult(streamUrl, "虎牙直播", "HD", streamHeaders, null));
                } catch (Exception e) {
                    LogUtil.e(TAG + ": parse error", e);
                    callback.onError("虎牙：解析失败 " + e.getMessage());
                }
            }
        });
    }

    private static String pickStream(JSONArray dataList) {
        for (int i = 0; i < dataList.length(); i++) {
            JSONObject item = dataList.optJSONObject(i);
            JSONArray streams = item == null ? null : item.optJSONArray("gameStreamInfoList");
            if (streams == null || streams.length() == 0) continue;
            for (int j = 0; j < streams.length(); j++) {
                JSONObject s = streams.optJSONObject(j);
                if (s == null) continue;
                String flvUrl = s.optString("sFlvUrl");
                String hlsUrl = s.optString("sHlsUrl");
                String name = s.optString("sStreamName");
                if (name.isEmpty()) continue;
                if (!flvUrl.isEmpty()) {
                    String suffix = s.optString("sFlvUrlSuffix");
                    String anti = s.optString("sFlvAntiCode");
                    if (!suffix.isEmpty() && !anti.isEmpty()) {
                        return flvUrl + "/" + name + "." + suffix + "?" + anti;
                    }
                    return flvUrl + "/" + name;
                }
                if (!hlsUrl.isEmpty()) {
                    String suffix = s.optString("sHlsUrlSuffix");
                    String anti = s.optString("sHlsAntiCode");
                    if (!suffix.isEmpty() && !anti.isEmpty()) {
                        return hlsUrl + "/" + name + "." + suffix + "?" + anti;
                    }
                }
            }
        }
        return null;
    }

    // 从 source 提取 marker 之后一整段 JSON（支持嵌套 {} []，忽略字符串内括号）。
    private static JSONObject extractJsonObject(String source, String marker) {
        if (source == null || marker == null) return null;
        int idx = source.indexOf(marker);
        if (idx < 0) return null;
        int start = idx + marker.length();
        while (start < source.length() && source.charAt(start) != '[' && source.charAt(start) != '{') {
            start++;
        }
        if (start >= source.length()) return null;
        Deque<Character> stack = new ArrayDeque<>();
        boolean inStr = false;
        boolean escaped = false;
        for (int i = start; i < source.length(); i++) {
            char ch = source.charAt(i);
            if (inStr) {
                if (escaped) escaped = false;
                else if (ch == '\\') escaped = true;
                else if (ch == '"') inStr = false;
                continue;
            }
            if (ch == '"') { inStr = true; continue; }
            if (ch == '[' || ch == '{') stack.push(ch);
            else if (ch == ']' || ch == '}') {
                char expected = ch == ']' ? '[' : '{';
                if (stack.isEmpty() || stack.pop() != expected) return null;
            }
            if (stack.isEmpty()) {
                try {
                    return new JSONObject(source.substring(start, i + 1));
                } catch (Exception e) {
                    return null;
                }
            }
        }
        return null;
    }
}