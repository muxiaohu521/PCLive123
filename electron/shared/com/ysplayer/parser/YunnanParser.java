package com.ysplayer.parser;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.URL;
import java.net.URLEncoder;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * 云南广电「七彩云端」地方台解析器（yntv.cn）。
 *
 * 对齐 PCLive1.5 sites/yunnan.js 取流链路：
 * 1. GET cloudxyapi.yntv.cn/api/xy/toc/v1/queryLivePage 获取在播直播间目录
 * 2. 取每个房间当前机位 HLS（hwapi.yntv.cn 上的 .m3u8，不带签名）
 * 3. 返回全部地方台（映射为多条线路）
 *
 * 代理生命周期、被动续签统一由 MultiChannelLiveParser 基类承担。
 * 地方台 HLS 不带签名（长效），仅被动续签兜底，无需主动预签。
 */
public class YunnanParser extends MultiChannelLiveParser {

    private static final String TAG = "YunnanParser";
    private static final String QICAI_CATALOG_API =
            "https://cloudxyapi.yntv.cn/api/xy/toc/v1/queryLivePage";
    private static final String QICAI_MEDIA_HOST = "hwapi.yntv.cn";
    private static final Pattern QICAI_PATH = Pattern.compile("^/[A-Za-z0-9]{1,32}/[A-Za-z0-9_.-]{1,128}\\.m3u8$");

    @Override
    public String getName() { return "云南广电·七彩云端地方台"; }

    @Override
    protected String displayName() { return "云南广电·七彩云端地方台"; }

    @Override
    public boolean canParse(String url) {
        return url != null && url.toLowerCase().contains("yntv.cn");
    }

    @Override
    protected List<LiveChannel> fetchChannels(String ua) throws Exception {
        List<LiveChannel> channels = new ArrayList<>();
        Map<String, String> headers = new HashMap<>();
        headers.put("User-Agent", ua);
        headers.put("Accept", "application/json");

        HttpFetcher.Response resp = HttpFetcher.get(buildCatalogUrl(), headers);
        if (resp.code != 200) throw new Exception("HTTP " + resp.code);

        JSONObject json = new JSONObject(resp.bodyAsString());
        if (json.optInt("code", -1) != 0) return channels;
        JSONArray results = json.optJSONObject("data") == null
                ? null : json.optJSONObject("data").optJSONArray("results");
        if (results == null) return channels;

        for (int i = 0; i < results.length(); i++) {
            JSONObject room = results.optJSONObject(i);
            if (room == null) continue;
            if (!"live".equals(room.optString("liveStatus"))) continue;
            String name = room.optString("roomName").replaceAll("\\s+", " ").trim();
            if (name.isEmpty()) continue;
            JSONArray lives = room.optJSONArray("lives");
            if (lives == null || lives.length() == 0) continue;
            JSONObject live = findPrimaryLive(lives);
            if (live == null) live = findFallbackLive(lives);
            if (live == null) continue;
            String url = qicaiOfficialStream(live.optString("stream"));
            if (url == null) continue;
            channels.add(new LiveChannel(name, url));
        }
        return channels;
    }

    private static String buildCatalogUrl() throws Exception {
        StringBuilder sb = new StringBuilder(QICAI_CATALOG_API).append('?');
        sb.append("appCode=").append(URLEncoder.encode("FABU_YUNSHI", "UTF-8"));
        sb.append("&companyId=").append(URLEncoder.encode("ysxw", "UTF-8"));
        sb.append("&userId=").append(URLEncoder.encode("anonymous", "UTF-8"));
        sb.append("&productId=").append(URLEncoder.encode("7F9A1B14E41B4259A34223A7D744C0DB", "UTF-8"));
        sb.append("&serviceCode=").append(URLEncoder.encode("NEWUGC_YUNSHI", "UTF-8"));
        sb.append("&labelName=").append(URLEncoder.encode("地方台", "UTF-8"));
        sb.append("&currentPage=").append("1");
        sb.append("&pageNum=").append("100");
        return sb.toString();
    }

    private static JSONObject findPrimaryLive(JSONArray lives) {
        for (int i = 0; i < lives.length(); i++) {
            JSONObject it = lives.optJSONObject(i);
            if (it == null) continue;
            if (!isShowOk(it)) continue;
            if (!"live".equals(it.optString("cameraPositionStatus"))) continue;
            if (it.optString("stream").isEmpty()) continue;
            return it;
        }
        return null;
    }

    private static JSONObject findFallbackLive(JSONArray lives) {
        for (int i = 0; i < lives.length(); i++) {
            JSONObject it = lives.optJSONObject(i);
            if (it == null) continue;
            if (!isShowOk(it)) continue;
            if (it.optString("stream").isEmpty()) continue;
            return it;
        }
        return null;
    }

    private static boolean isShowOk(JSONObject it) {
        return it.isNull("isShow") || it.optBoolean("isShow");
    }

    private static String qicaiOfficialStream(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        try {
            URL url = new URL(raw.trim());
            if (!"https".equals(url.getProtocol())) return null;
            if (url.getUserInfo() != null) return null;
            int port = url.getPort();
            if (port != -1 && port != 443) return null;
            if (url.getRef() != null) return null;
            if (!QICAI_MEDIA_HOST.equals(url.getHost())) return null;
            String path = url.getPath();
            if (path == null || !QICAI_PATH.matcher(path).matches()) return null;
            if (path.toLowerCase().contains("%2f") || path.toLowerCase().contains("%5c")) return null;
            return url.toString();
        } catch (Exception e) {
            return null;
        }
    }
}