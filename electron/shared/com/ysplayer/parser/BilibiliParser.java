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
 * B站视频 解析器（bilibili.com/video）。
 *
 * 对齐 PCLive1.5 sites/bilibili.js 取流链路：
 * 1. 从页面 URL 提取 BV 号
 * 2. 通过 pagelist 接口取得 cid
 * 3. 通过 playurl 接口取得 durl 分段 MP4 地址（fnval=1）
 *
 * 纯 HTTP + JSON，无签名。durl 为分片 MP4，主地址取首段，其余作为分段选项。
 */
public class BilibiliParser extends BaseParser {

    private static final String TAG = "BilibiliParser";

    private static final Pattern BVID_PATTERN = Pattern.compile("BV[a-zA-Z0-9]{10}");

    @Override
    public String getName() { return "哔哩哔哩"; }

    @Override
    public boolean canParse(String url) {
        return url != null && url.contains("bilibili.com/video/") && extractBvid(url) != null;
    }

    private static String extractBvid(String url) {
        if (url == null) return null;
        Matcher m = BVID_PATTERN.matcher(url);
        return m.find() ? m.group() : null;
    }

    @Override
    public void parse(final String url, final String userAgent, final ParseCallback callback) {
        executeParse(url, userAgent, new Runnable() {
            @Override
            public void run() {
                try {
                    String bvid = extractBvid(url);
                    if (bvid == null) {
                        callback.onError("B站：无法解析视频 BV 号");
                        return;
                    }

                    Map<String, String> baseHeaders = new HashMap<>();
                    baseHeaders.put("User-Agent", resolveUa(userAgent));
                    baseHeaders.put("Referer", "https://www.bilibili.com/");
                    baseHeaders.put("Origin", "https://www.bilibili.com");
                    baseHeaders.put("Accept", "application/json, */*");

                    // 1. 获取 cid
                    String cid = fetchCid(bvid, baseHeaders);

                    // 2. 获取播放地址
                    String cidParam = (cid != null && !cid.isEmpty()) ? "&cid=" + cid : "";
                    String apiUrl = "https://api.bilibili.com/x/player/playurl?bvid=" + bvid
                            + cidParam + "&fnval=1&fourk=1";
                    HttpFetcher.Response resp = HttpFetcher.get(apiUrl, baseHeaders);
                    if (resp.code != 200) {
                        callback.onError("B站：播放接口请求失败 HTTP " + resp.code);
                        return;
                    }

                    JSONObject data;
                    try {
                        data = new JSONObject(resp.bodyAsString());
                    } catch (Exception e) {
                        callback.onError("B站：播放接口未返回有效 JSON");
                        return;
                    }
                    JSONObject dataObj = data.optJSONObject("data");
                    if (dataObj == null) {
                        callback.onError("B站：播放接口返回异常");
                        return;
                    }

                    List<String> urls = new ArrayList<>();
                    JSONArray durl = dataObj.optJSONArray("durl");
                    if (durl != null) {
                        for (int i = 0; i < durl.length(); i++) {
                            String u = durl.optJSONObject(i).optString("url");
                            if (u != null && !u.isEmpty()) urls.add(u);
                        }
                    }
                    String single = dataObj.optString("url");
                    if (single != null && !single.isEmpty()) urls.add(single);
                    if (urls.isEmpty()) {
                        callback.onError("B站：未获取到播放地址");
                        return;
                    }

                    List<ParseResult.QualityOption> options = null;
                    if (urls.size() > 1) {
                        options = new ArrayList<>();
                        for (int i = 0; i < urls.size(); i++) {
                            options.add(new ParseResult.QualityOption(urls.get(i), "分段" + (i + 1), 0, 0));
                        }
                    }

                    LogUtil.i(TAG + ": bvid=" + bvid + " -> " + urls.get(0));
                    callback.onSuccess(new ParseResult(urls.get(0), "哔哩哔哩视频", "HD",
                            baseHeaders, options));
                } catch (Exception e) {
                    LogUtil.e(TAG + ": parse error", e);
                    callback.onError("B站：解析失败 " + e.getMessage());
                }
            }
        });
    }

    private static String fetchCid(String bvid, Map<String, String> headers) {
        try {
            HttpFetcher.Response resp = HttpFetcher.get(
                    "https://api.bilibili.com/x/player/pagelist?bvid=" + bvid, headers);
            if (resp.code != 200) return null;
            JSONObject json = new JSONObject(resp.bodyAsString());
            JSONArray arr = json.optJSONArray("data");
            if (arr != null && arr.length() > 0) {
                return arr.optJSONObject(0).optString("cid");
            }
        } catch (Exception ignore) {
        }
        return null;
    }
}