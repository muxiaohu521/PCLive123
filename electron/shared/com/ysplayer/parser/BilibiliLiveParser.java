package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * B站直播 解析器（live.bilibili.com）。
 *
 * 对齐 PCLive1.5 sites/bilibili-live.js 取流链路：
 * 1. 从直播间 URL 提取 room_id（live.bilibili.com/<roomId> 或 ?room_id=<id>）
 * 2. 调用 getRoomPlayInfo 接口，遍历 stream -> format -> codec -> url_info 拼接播放地址
 * 3. 优先返回 HLS(.m3u8) 流，其余线路作为 qualityOptions
 *
 * 纯 HTTP + JSON，无签名；分片/播放请求需携带 B站 来源头。
 */
public class BilibiliLiveParser extends BaseParser {

    private static final String TAG = "BilibiliLiveParser";

    private static final String LIVE_PAGE = "https://live.bilibili.com/";
    private static final String API_URL =
            "https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo";

    private static final Pattern ROOM_PATH_PATTERN = Pattern.compile("live\\.bilibili\\.com/(\\d+)");
    private static final Pattern ROOM_QUERY_PATTERN = Pattern.compile("[?&]room_id=(\\d+)");

    @Override
    public String getName() { return "B站直播"; }

    @Override
    public boolean canParse(String url) {
        return url != null && url.contains("live.bilibili.com") && extractRoomId(url) != null;
    }

    private static String extractRoomId(String url) {
        if (url == null) return null;
        Matcher m = ROOM_PATH_PATTERN.matcher(url);
        if (m.find()) return m.group(1);
        m = ROOM_QUERY_PATTERN.matcher(url);
        if (m.find()) return m.group(1);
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
                        callback.onError("B站直播：无法解析直播间 ID");
                        return;
                    }

                    Map<String, String> apiHeaders = new HashMap<>();
                    apiHeaders.put("User-Agent", resolveUa(userAgent));
                    apiHeaders.put("Referer", LIVE_PAGE);
                    apiHeaders.put("Origin", "https://live.bilibili.com");
                    apiHeaders.put("Accept", "application/json, */*");

                    String apiUrl = API_URL
                            + "?room_id=" + roomId
                            + "&protocol=0,1&format=0,1,2&codec=0,1&qn=10000&platform=web&ptype=8";
                    HttpFetcher.Response resp = HttpFetcher.get(apiUrl, apiHeaders);
                    if (resp.code != 200) {
                        callback.onError("B站直播：房间信息接口返回 HTTP " + resp.code);
                        return;
                    }

                    JSONObject data;
                    try {
                        data = new JSONObject(resp.bodyAsString());
                    } catch (Exception e) {
                        callback.onError("B站直播：房间信息接口未返回有效 JSON");
                        return;
                    }

                    List<String> m3u8Urls = new ArrayList<>();
                    List<String> flvUrls = new ArrayList<>();
                    buildLiveUrls(data, m3u8Urls, flvUrls);

                    if (m3u8Urls.isEmpty() && flvUrls.isEmpty()) {
                        callback.onError("B站直播：未获取到播放地址");
                        return;
                    }

                    Map<String, String> streamHeaders = new HashMap<>();
                    streamHeaders.put("User-Agent", resolveUa(userAgent));
                    streamHeaders.put("Referer", LIVE_PAGE);
                    streamHeaders.put("Origin", "https://live.bilibili.com");
                    streamHeaders.put("Accept", "*/*");

                    // 优先 HLS，其余作为可切换线路
                    List<ParseResult.QualityOption> options = new ArrayList<>();
                    for (String u : m3u8Urls) {
                        options.add(new ParseResult.QualityOption(u, "HLS", 0, 0));
                    }
                    for (String u : flvUrls) {
                        options.add(new ParseResult.QualityOption(u, "FLV", 0, 0));
                    }
                    String primary = m3u8Urls.isEmpty() ? flvUrls.get(0) : m3u8Urls.get(0);

                    LogUtil.i(TAG + ": room=" + roomId + " -> " + primary
                            + " (" + options.size() + " 线路)");
                    callback.onSuccess(new ParseResult(primary, "B站直播", "HD",
                            streamHeaders, options.size() > 1 ? options : null));
                } catch (Exception e) {
                    LogUtil.e(TAG + ": parse error", e);
                    callback.onError("B站直播：解析失败 " + e.getMessage());
                }
            }
        });
    }

    private static void buildLiveUrls(JSONObject data, List<String> m3u8Urls, List<String> flvUrls) {
        try {
            JSONArray streams = data.getJSONObject("data")
                    .getJSONObject("playurl_info")
                    .getJSONObject("playurl")
                    .getJSONArray("stream");
            for (int i = 0; i < streams.length(); i++) {
                JSONObject s = streams.getJSONObject(i);
                boolean isHls = "http_hls".equals(s.optString("protocol_name"));
                JSONArray formats = s.optJSONArray("format");
                if (formats == null) continue;
                for (int j = 0; j < formats.length(); j++) {
                    JSONObject f = formats.getJSONObject(j);
                    String formatName = f.optString("format_name");
                    JSONArray codecs = f.optJSONArray("codec");
                    if (codecs == null) continue;
                    for (int k = 0; k < codecs.length(); k++) {
                        JSONObject c = codecs.getJSONObject(k);
                        String base = c.optString("base_url");
                        JSONArray infos = c.optJSONArray("url_info");
                        if (base == null || base.isEmpty() || infos == null || infos.length() == 0) continue;
                        boolean isM3u8 = isHls || "ts".equals(formatName)
                                || base.toLowerCase().contains(".m3u8");
                        for (int m = 0; m < infos.length(); m++) {
                            JSONObject u = infos.getJSONObject(m);
                            String host = u.optString("host");
                            if (host == null || host.isEmpty()) continue;
                            String full = host + base + u.optString("extra", "");
                            if (isM3u8) {
                                if (!m3u8Urls.contains(full)) m3u8Urls.add(full);
                            } else {
                                if (!flvUrls.contains(full)) flvUrls.add(full);
                            }
                        }
                    }
                }
            }
        } catch (Exception ignore) {
        }
    }
}