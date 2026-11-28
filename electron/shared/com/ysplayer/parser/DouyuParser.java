package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import org.json.JSONObject;

import java.io.UnsupportedEncodingException;
import java.net.URLEncoder;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 斗鱼直播解析器（m.douyu.com）。
 *
 * 对齐 PCLive1.5 sites/douyu.js 取流链路：
 * 1. 提取房间号 rid
 * 2. 抓取移动页 HTML，提取 vike_pageContext 中的 crptext 动态签名函数
 * 3. 经 JsEngine 执行 ub98484234(rid, DID, time) 生成签名参数
 * 4. POST getStreamUrl 换流，取 data.url / room.{hls,rtmp,flv}_url
 *
 * 依赖 JsEngine（纯 Java Rhino），无 Node/Electron/主线程依赖，兼容安卓 5。
 */
public class DouyuParser extends BaseParser {

    private static final String TAG = "DouyuParser";
    private static final String DID = "10000000000000000000000000001501";
    private static final String PLAYER_VERSION = "238110521";
    private static final Pattern ROOM_ID_PATH = Pattern.compile("douyu\\.com/(\\d{1,12})(?:[/?#]|$)", Pattern.CASE_INSENSITIVE);
    private static final Pattern PAGE_CONTEXT = Pattern.compile(
            "<script\\b[^>]*\\bid=[\"']vike_pageContext[\"'][^>]*>([\\s\\S]*?)</script>",
            Pattern.CASE_INSENSITIVE);

    @Override
    public String getName() { return "斗鱼"; }

    @Override
    public boolean canParse(String url) {
        return extractRoomId(url) != null;
    }

    @Override
    public void parse(final String url, final String userAgent, final ParseCallback callback) {
        executeParse(url, userAgent, new Runnable() {
            @Override
            public void run() {
                try {
                    String ua = resolveUa(userAgent);
                    String rid = extractRoomId(url);
                    if (rid == null) {
                        callback.onError("斗鱼：无法识别房间号");
                        return;
                    }

                    Map<String, String> pageHeaders = new HashMap<>();
                    pageHeaders.put("User-Agent", ua);
                    pageHeaders.put("Referer", "https://m.douyu.com/");
                    pageHeaders.put("Accept", "text/html,application/xhtml+xml");

                    HttpFetcher.Response page = HttpFetcher.get("https://m.douyu.com/" + rid, pageHeaders);
                    if (page.code != 200) {
                        callback.onError("斗鱼：页面拉取失败 HTTP " + page.code);
                        return;
                    }
                    String html = page.bodyAsString();

                    Matcher cm = PAGE_CONTEXT.matcher(html);
                    if (!cm.find()) {
                        callback.onError("斗鱼：未找到页面上下文");
                        return;
                    }
                    JSONObject context;
                    try {
                        context = new JSONObject(cm.group(1).trim());
                    } catch (Exception e) {
                        callback.onError("斗鱼：页面上下文解析失败");
                        return;
                    }
                    String signer = context.optString("crptext", "");
                    if (!signer.contains("function ub98484234")) {
                        callback.onError("斗鱼：未找到签名函数");
                        return;
                    }

                    String signed = JsEngine.callFunction(signer, "ub98484234",
                            new Object[] { rid, DID, String.valueOf(System.currentTimeMillis() / 1000L) });
                    if (signed == null || !signed.contains("&")) {
                        callback.onError("斗鱼：签名失败");
                        return;
                    }

                    Map<String, String> params = new LinkedHashMap<>();
                    for (String item : signed.split("&")) {
                        int eq = item.indexOf('=');
                        if (eq > 0) params.put(item.substring(0, eq), item.substring(eq + 1));
                    }

                    StringBuilder qs = new StringBuilder();
                    for (Map.Entry<String, String> en : params.entrySet()) {
                        if (qs.length() > 0) qs.append('&');
                        qs.append(encode(en.getKey())).append('=').append(encode(en.getValue()));
                    }
                    String apiUrl = "https://m.douyu.com/hgapi/livenc/room/getStreamUrl?"
                            + qs + "&ver=" + PLAYER_VERSION + "&rid=" + rid + "&rate=3";

                    Map<String, String> apiHeaders = new HashMap<>();
                    apiHeaders.put("User-Agent", ua);
                    apiHeaders.put("Referer", "https://m.douyu.com/");
                    apiHeaders.put("Content-Type", "application/x-www-form-urlencoded");
                    apiHeaders.put("Accept", "application/json, */*");

                    HttpFetcher.Response api = HttpFetcher.post(apiUrl, apiHeaders, new byte[0]);
                    if (api.code != 200) {
                        callback.onError("斗鱼：换流接口失败 HTTP " + api.code);
                        return;
                    }
                    JSONObject payload = new JSONObject(api.bodyAsString());
                    JSONObject data = payload.optJSONObject("data");
                    String streamUrl = "";
                    if (data != null) {
                        streamUrl = data.optString("url", "");
                        if (streamUrl.isEmpty()) {
                            JSONObject room = data.optJSONObject("room");
                            if (room != null) {
                                streamUrl = firstNonEmpty(room.optString("hls_url", ""),
                                        room.optString("rtmp_url", ""), room.optString("flv_url", ""));
                            }
                        }
                    }
                    if (streamUrl.isEmpty()) {
                        callback.onError("斗鱼：未获取到播放地址");
                        return;
                    }

                    Map<String, String> headers = new HashMap<>();
                    headers.put("User-Agent", ua);
                    headers.put("Referer", "https://m.douyu.com/");
                    callback.onSuccess(new ParseResult(streamUrl, "斗鱼 " + rid, "HD", headers, null));
                } catch (Exception e) {
                    LogUtil.e(TAG + ": parse error", e);
                    callback.onError("斗鱼：解析失败 " + e.getMessage());
                }
            }
        });
    }

    private static String extractRoomId(String url) {
        if (url == null) return null;
        try {
            java.net.URL u = new java.net.URL(url);
            String qr = safeQuery(u.getQuery(), "rid");
            if (qr != null && qr.matches("\\d{1,12}")) return qr;
        } catch (Exception ignore) {
        }
        Matcher m = ROOM_ID_PATH.matcher(url);
        return m.find() ? m.group(1) : null;
    }

    private static String safeQuery(String query, String key) {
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

    private static String encode(String s) {
        try {
            return URLEncoder.encode(s, "UTF-8");
        } catch (UnsupportedEncodingException e) {
            return s;
        }
    }

    private static String firstNonEmpty(String... vals) {
        for (String v : vals) {
            if (v != null && !v.trim().isEmpty()) return v.trim();
        }
        return "";
    }
}