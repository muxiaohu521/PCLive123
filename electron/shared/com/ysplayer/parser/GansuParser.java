package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.URL;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * 甘肃广电 解析器（gstv.com.cn）。
 *
 * 对齐 PCLive1.5 sites/gansu.js 取流链路：
 * 1. POST app-api.gstv.com.cn/gs/liveRoomConfig/getTvBroadcastLiveList
 * 2. 校验官方 CDN（live.gstv.com.cn 上的 /live/*.m3u8）
 * 3. 返回全部频道（映射为多条线路）
 *
 * 代理生命周期、被动续签与主动预签统一由 MultiChannelLiveParser 基类承担。
 * 官方 HLS 无签名参数（静态长效），续签走「重拉列表换新」兜底。
 */
public class GansuParser extends MultiChannelLiveParser {

    private static final String TAG = "GansuParser";
    private static final String GANSU_ORIGIN = "https://www.gstv.com.cn";
    private static final String GANSU_CHANNEL_API =
            "https://app-api.gstv.com.cn/gs/liveRoomConfig/getTvBroadcastLiveList";
    private static final String GANSU_MEDIA_HOST = "live.gstv.com.cn";
    private static final Pattern GANSU_PATH = Pattern.compile("^/live/[a-z0-9_-]+\\.m3u8$");

    @Override
    public String getName() { return "甘肃广电"; }

    @Override
    protected String displayName() { return "甘肃广电"; }

    @Override
    public boolean canParse(String url) {
        return url != null && url.toLowerCase().contains("gstv.com.cn");
    }

    @Override
    protected Map<String, String> buildProxyHeaders(String ua) {
        Map<String, String> headers = new HashMap<>();
        headers.put("User-Agent", ua);
        headers.put("Origin", GANSU_ORIGIN);
        headers.put("Referer", GANSU_ORIGIN + "/");
        return headers;
    }

    @Override
    protected List<LiveChannel> fetchChannels(String ua) throws Exception {
        List<LiveChannel> channels = new ArrayList<>();
        Map<String, String> headers = new HashMap<>();
        headers.put("User-Agent", ua);
        headers.put("Accept", "application/json, text/plain, */*");
        headers.put("Content-Type", "application/json");
        headers.put("Origin", GANSU_ORIGIN);
        headers.put("Referer", GANSU_ORIGIN + "/");

        HttpFetcher.Response resp = HttpFetcher.post(GANSU_CHANNEL_API, headers,
                "{\"type\":1}".getBytes("UTF-8"));
        if (resp.code != 200) throw new Exception("HTTP " + resp.code);

        JSONObject json = new JSONObject(resp.bodyAsString());
        if (!"200".equals(String.valueOf(json.opt("code")))
                || json.optBoolean("success", true) == false) return channels;
        JSONArray data = json.optJSONArray("data");
        if (data == null) return channels;

        for (int i = 0; i < data.length(); i++) {
            JSONObject item = data.optJSONObject(i);
            if (item == null) continue;
            if (item.optInt("type") != 1 || item.optInt("shelfStatus") != 1) continue;
            String name = item.optString("liveTitle").replaceAll("\\s+", " ").trim();
            if (name.isEmpty() || item.isNull("liveUrl")) continue;
            String url = gansuOfficialHlsUrl(item.optString("liveUrl"));
            if (url == null) continue;
            channels.add(new LiveChannel(name, url));
        }
        return channels;
    }

    private static String gansuOfficialHlsUrl(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        try {
            URL url = new URL(raw.trim());
            if (!"https".equals(url.getProtocol())) return null;
            if (url.getUserInfo() != null) return null;
            int port = url.getPort();
            if (port != -1 && port != 443) return null;
            if (url.getRef() != null) return null;
            if (!GANSU_MEDIA_HOST.equals(url.getHost())) return null;
            String path = url.getPath();
            if (path == null || !GANSU_PATH.matcher(path.toLowerCase()).matches()) return null;
            if (path.toLowerCase().contains("%2f") || path.toLowerCase().contains("%5c")) return null;
            return url.toString();
        } catch (Exception e) {
            return null;
        }
    }
}