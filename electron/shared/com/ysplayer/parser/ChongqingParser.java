package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.URL;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

/**
 * 重庆广电「重庆手机台」解析器（cbg.cn）。
 *
 * 对齐 PCLive1.5 sites/chongqing.js 取流链路：
 * 1. GET 公开列表接口 rmtapi.cbg.cn/list/4918/1.html 获取各频道
 * 2. 校验官方 HLS（sjlivecdn*.cbg.cn 上的 .m3u8）
 * 3. 逐个经 web.cbg.cn/live/getLiveUrl 换取短效签名地址
 * 4. 返回全部频道（映射为多条线路）
 *
 * 代理生命周期、被动续签统一由 MultiChannelLiveParser 基类承担；本类为「个别特殊网站」
 * 提供专用代码：签名短效（业界标准 45s 预签 + 5min 硬过期），续签按频道粒度单换签，
 * 避免重拉全列表对每个频道各打一次 getLiveUrl 打爆上游。
 */
public class ChongqingParser extends MultiChannelLiveParser {

    private static final String TAG = "ChongqingParser";
    private static final String CQ_PAGE = "https://sj.cbg.cn/wap/list/4918/1.html";
    private static final String CQ_LIST_API = "https://rmtapi.cbg.cn/list/4918/1.html?pagesize=100";
    private static final String CQ_RESOLVE_API = "https://web.cbg.cn/live/getLiveUrl";
    private static final Pattern CQ_HOST = Pattern.compile("sjlivecdn[a-z0-9]*\\.cbg\\.cn");

    /** 签名短效：业界标准 45 秒主动预签，5 分钟硬过期（对齐 iptv-main chongqing 实现）。 */
    private static final long SIGNED_REFRESH_MS = 45 * 1000L;

    /** 频道名 → 官方未签名 HLS（换签入参），续签时按名取回重新 getLiveUrl 换签。 */
    private final Map<String, String> mRawUrls = new ConcurrentHashMap<>();

    @Override
    public String getName() { return "重庆广电"; }

    @Override
    protected String displayName() { return "重庆广电"; }

    @Override
    public boolean canParse(String url) {
        return url != null && url.toLowerCase().contains("cbg.cn");
    }

    @Override
    protected long proactiveRefreshIntervalMs() {
        return SIGNED_REFRESH_MS;
    }

    @Override
    protected List<LiveChannel> fetchChannels(String ua) throws Exception {
        List<LiveChannel> channels = new ArrayList<>();
        Map<String, String> headers = new HashMap<>();
        headers.put("User-Agent", ua);
        headers.put("Accept", "application/json, text/plain, */*");
        headers.put("Referer", CQ_PAGE);

        JSONObject listJson = cqRequestJson(CQ_LIST_API, headers);
        if (listJson.optInt("code", -1) != 0) return channels;
        JSONArray lists = listJson.optJSONObject("data") == null
                ? null : listJson.optJSONObject("data").optJSONArray("lists");
        if (lists == null) return channels;

        mRawUrls.clear();
        for (int i = 0; i < lists.length(); i++) {
            JSONObject item = lists.optJSONObject(i);
            if (item == null) continue;
            if (!"tv".equals(item.optString("tvorfm"))) continue;
            String id = item.optString("id").trim();
            String name = item.optString("title").replaceAll("\\s+", " ").trim();
            if (!id.matches("\\d{1,10}") || name.isEmpty()) continue;
            String raw = firstNonEmpty(
                    item.optString("ios_HDlive_url"),
                    item.optString("android_HDlive_url"),
                    item.optString("ios_url"),
                    item.optString("android_url"));
            if (raw == null) continue;

            String rawUrl = cqOfficialHlsUrl(raw);
            if (rawUrl == null) continue;

            String signedUrl = cqResolveSigned(rawUrl, headers);
            if (signedUrl == null) continue;
            mRawUrls.put(name, rawUrl);
            channels.add(new LiveChannel(name, signedUrl));
        }
        return channels;
    }

    /** 按频道粒度续签：仅对目标频道重新 getLiveUrl 换签，避免重拉全列表打爆接口。 */
    @Override
    protected String refreshChannelUrl(String name, String ua) {
        String rawUrl = mRawUrls.get(name);
        if (rawUrl == null) return null;
        try {
            Map<String, String> headers = new HashMap<>();
            headers.put("User-Agent", ua);
            headers.put("Accept", "application/json, text/plain, */*");
            headers.put("Referer", CQ_PAGE);
            return cqResolveSigned(rawUrl, headers);
        } catch (Exception e) {
            LogUtil.w(TAG + ": renew channel " + name + " failed: " + e.getMessage());
            return null;
        }
    }

    private static String cqResolveSigned(String rawUrl, Map<String, String> headers) throws Exception {
        String endpoint = CQ_RESOLVE_API + "?url="
                + java.net.URLEncoder.encode(rawUrl, "UTF-8");
        JSONObject sigJson = cqRequestJson(endpoint, headers);
        if (sigJson.optInt("code", -1) != 0) return null;
        String signed = sigJson.optJSONObject("data") == null
                ? null : sigJson.optJSONObject("data").optString("url");
        return cqOfficialHlsUrl(signed);
    }

    private static JSONObject cqRequestJson(String url, Map<String, String> headers) throws Exception {
        HttpFetcher.Response resp = HttpFetcher.get(url, headers);
        if (resp.code != 200) throw new Exception("HTTP " + resp.code);
        return new JSONObject(resp.bodyAsString());
    }

    private static String cqOfficialHlsUrl(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        try {
            URL url = new URL(raw.trim());
            if (!"https".equals(url.getProtocol())) return null;
            if (url.getUserInfo() != null) return null;
            int port = url.getPort();
            if (port != -1 && port != 443) return null;
            if (url.getRef() != null) return null;
            if (url.getHost() == null || !CQ_HOST.matcher(url.getHost().toLowerCase()).matches()) return null;
            String path = url.getPath();
            if (path == null || !path.toLowerCase().endsWith(".m3u8")) return null;
            if (path.toLowerCase().contains("%2f") || path.toLowerCase().contains("%5c")) return null;
            return url.toString();
        } catch (Exception e) {
            return null;
        }
    }

    private static String firstNonEmpty(String... vals) {
        for (String v : vals) {
            if (v != null && !v.isEmpty()) return v;
        }
        return null;
    }
}