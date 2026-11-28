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
 * 西藏广播电视台「珠峰云」解析器（zhufengyunxz.cn / vtibet.cn）。
 *
 * 对齐 PCLive1.5 sites/xizang.js 取流链路：
 * 1. POST api.vtibet.cn/xizangmobileinf/rest/xz/cardgroups 获取直播卡片
 * 2. 校验官方签名 HLS（tv.vtibet.cn 上的 /live/*.m3u8，带 32 位 secret + 8 位 time）
 * 3. 返回全部频道（映射为多条线路）
 *
 * 代理生命周期、被动续签统一由 MultiChannelLiveParser 基类承担。
 * 签名短效（业界标准：签发约 20 分钟提前重取，实测一小时仍有效），配置 20 分钟主动预签。
 */
public class XizangParser extends MultiChannelLiveParser {

    private static final String TAG = "XizangParser";
    private static final String XZ_CATALOG_API =
            "https://api.vtibet.cn/xizangmobileinf/rest/xz/cardgroups";
    private static final String XZ_SITE_ORIGIN = "https://www.zhufengyunxz.cn";
    private static final String XZ_MEDIA_HOST = "tv.vtibet.cn";
    private static final Pattern XZ_PATH = Pattern.compile("^/live/[A-Za-z0-9._-]{1,96}\\.m3u8$");

    /** 签名按签发时刻算复用上限 20 分钟（业界标准，实测清单一小时仍 200）。 */
    private static final long SIGN_REUSE_MS = 20 * 60 * 1000L;

    @Override
    public String getName() { return "西藏广电·珠峰云"; }

    @Override
    protected String displayName() { return "西藏广电·珠峰云"; }

    @Override
    public boolean canParse(String url) {
        return url != null && (url.toLowerCase().contains("zhufengyunxz.cn")
                || url.toLowerCase().contains("vtibet.cn"));
    }

    @Override
    protected long proactiveRefreshIntervalMs() {
        return SIGN_REUSE_MS;
    }

    @Override
    protected List<LiveChannel> fetchChannels(String ua) throws Exception {
        List<LiveChannel> channels = new ArrayList<>();
        Map<String, String> headers = new HashMap<>();
        headers.put("User-Agent", ua);
        headers.put("Accept", "application/json, text/javascript, */*; q=0.01");
        headers.put("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8");
        headers.put("Origin", XZ_SITE_ORIGIN);
        headers.put("Referer", XZ_SITE_ORIGIN + "/");

        String body = "json=" + URLEncoder.encode("{\"cardgroups\":\"LIVECAST\"}", "UTF-8");
        HttpFetcher.Response resp = HttpFetcher.post(XZ_CATALOG_API, headers, body.getBytes("UTF-8"));
        if (resp.code != 200) throw new Exception("HTTP " + resp.code);

        JSONObject json = new JSONObject(resp.bodyAsString());
        if (json.optInt("succeed", -1) != 1 || json.optInt("error_code", -1) != 0) return channels;
        JSONArray cardgroups = json.optJSONArray("cardgroups");
        if (cardgroups == null) return channels;

        Map<String, Boolean> seen = new HashMap<>();
        for (int g = 0; g < cardgroups.length(); g++) {
            JSONArray cards = cardgroups.optJSONObject(g) == null
                    ? null : cardgroups.optJSONObject(g).optJSONArray("cards");
            if (cards == null) continue;
            for (int i = 0; i < cards.length(); i++) {
                JSONObject card = cards.optJSONObject(i);
                if (card == null) continue;
                String id = card.optString("id").trim();
                String name = card.optString("title").replaceAll("\\s+", " ").trim();
                if (id.isEmpty() || name.isEmpty() || seen.containsKey(id)) continue;
                String url = xzSignedLiveUrl(card.optJSONObject("video") == null
                        ? null : card.optJSONObject("video").optString("url"));
                if (url == null) continue;
                seen.put(id, Boolean.TRUE);
                channels.add(new LiveChannel(name, url));
            }
        }
        return channels;
    }

    private static String xzSignedLiveUrl(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        try {
            URL url = new URL(raw.trim());
            if (!"https".equals(url.getProtocol())) return null;
            if (url.getUserInfo() != null) return null;
            int port = url.getPort();
            if (port != -1 && port != 443) return null;
            if (url.getRef() != null) return null;
            if (!XZ_MEDIA_HOST.equals(url.getHost())) return null;
            String path = url.getPath();
            if (path == null || !XZ_PATH.matcher(path).matches()) return null;
            if (path.toLowerCase().contains("%2f") || path.toLowerCase().contains("%5c")) return null;
            String secret = queryParam(url.getQuery(), "secret");
            String time = queryParam(url.getQuery(), "time");
            if (secret == null || !secret.matches("[a-fA-F0-9]{32}")) return null;
            if (time == null || !time.matches("[a-fA-F0-9]{8}")) return null;
            return url.toString();
        } catch (Exception e) {
            return null;
        }
    }

    private static String queryParam(String query, String key) {
        if (query == null) return null;
        for (String pair : query.split("&")) {
            int eq = pair.indexOf('=');
            if (eq < 0) continue;
            if (key.equals(pair.substring(0, eq))) {
                return pair.substring(eq + 1);
            }
        }
        return null;
    }
}