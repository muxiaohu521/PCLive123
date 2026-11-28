package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import org.json.JSONObject;

import java.net.URLEncoder;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.TreeMap;

/**
 * 央视频网页版直播流解析器（纯算法实现，零 WASM / 零 Node 依赖）。
 *
 * <p>完整流程（与抓包样本 100% 对齐）：</p>
 * <pre>
 *   1. POST player-api.yangshipin.cn/v1/player/auth            -> token / ts
 *   2. GET  h5access.yangshipin.cn/web/open/token              -> openapi token
 *   3. POST player-api.yangshipin.cn/v1/player/get_live_info   -> playurl
 * </pre>
 *
 * <p>其中 token_rnd / signature / ticket 全部由 {@link YspSign} 的纯算法实现
 * （与官方 keygen.wasm / ticket.wasm 逐字节等价，已对拍通过），不依赖 WASM 运行时。
 * 移植自 LiveTester1.1/core/extractors/ysp_resolve.py。</p>
 *
 * <p>仅依赖 HttpURLConnection / MD5 / AES 与 byte[]，无 API 24+ 特性，安卓 4.4 可运行。</p>
 */
public final class YspWebResolver {

    private static final String TAG = "YspWebResolver";

    /** 解析结果：播放地址 + CDN 请求头 + 加密标记。 */
    public static final class Result {
        public final String url;
        public final Map<String, String> headers;
        public final String encrypt;
        public final String vkey;

        Result(String url, Map<String, String> headers, String encrypt, String vkey) {
            this.url = url;
            this.headers = headers;
            this.encrypt = encrypt;
            this.vkey = vkey;
        }
    }

    // ---- 固定常量（已逆向 / 抓包验证）----
    private static final String APP_VER = "V1.0.0";
    private static final String PLATFORM = "5910204";
    private static final String CHANNEL = "ysp_tx";
    private static final String VAPPID = "59306155";
    private static final String VSECRET = "b42702bf7309a179d102f3d51b1add2fda0bc7ada64cb801";
    /** auth 接口签名盐值。 */
    private static final String AUTH_SALT = "n@7QKk%YeSjfw%22";
    /** get_live_info 接口签名盐值。 */
    private static final String LIVE_SALT = "0f$IVHi9Qno?G";

    private static final String AUTH_URL = "https://player-api.yangshipin.cn/v1/player/auth";
    private static final String OPEN_TOKEN_URL = "https://h5access.yangshipin.cn/web/open/token";
    private static final String LIVE_INFO_URL =
            "https://player-api.yangshipin.cn/v1/player/get_live_info";

    private static final String UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            + "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36";
    private static final String REFERER = "https://www.yangshipin.cn/";
    private static final String ORIGIN = "https://www.yangshipin.cn";

    private YspWebResolver() {
    }

    /**
     * 解析央视频网页版直播流地址。
     *
     * @param cnlid   频道 id（capi / 硬编码频道表得到）
     * @param livepid 直播 pid
     * @param defn    清晰度档位（fhd / uhd / hd / sd）
     * @return 播放地址与请求头；失败抛异常
     */
    public static Result resolve(String cnlid, String livepid, String defn) throws Exception {
        String guid = YspSign.newGuid();
        long nowMs = System.currentTimeMillis();

        // 1) auth：取 yspplayertoken 与 ts
        Map<String, String> authBody = new LinkedHashMap<>();
        authBody.put("pid", livepid);
        authBody.put("guid", guid);
        authBody.put("appid", "ysp_pc");
        authBody.put("rand_str", YspSign.randStr(10));
        StringBuilder authSorted = new StringBuilder();
        for (Map.Entry<String, String> e : new TreeMap<>(authBody).entrySet()) {
            if (authSorted.length() > 0) authSorted.append('&');
            authSorted.append(e.getKey()).append('=').append(e.getValue());
        }
        authSorted.append(AUTH_SALT);
        authBody.put("signature", Crypto.md5(authSorted.toString()));

        StringBuilder authPayload = new StringBuilder();
        for (Map.Entry<String, String> e : authBody.entrySet()) {
            if (authPayload.length() > 0) authPayload.append('&');
            authPayload.append(e.getKey()).append('=')
                    .append(URLEncoder.encode(e.getValue(), "UTF-8"));
        }

        Map<String, String> authHeaders = new HashMap<>();
        authHeaders.put("Origin", ORIGIN);
        authHeaders.put("Referer", REFERER);
        authHeaders.put("User-Agent", UA);
        authHeaders.put("Cookie", buildCookie(guid));
        authHeaders.put("yspappid", YspSign.YSP_APPID);
        authHeaders.put("Content-Type", "application/x-www-form-urlencoded;charset=UTF-8");

        HttpFetcher.Response authResp = HttpFetcher.post(AUTH_URL, authHeaders,
                authPayload.toString().getBytes("UTF-8"));
        if (authResp.code != 200) {
            throw new IOExceptionWithMessage("auth HTTP " + authResp.code);
        }
        JSONObject authJson = new JSONObject(authResp.bodyAsString());
        JSONObject authData = authJson.optJSONObject("data");
        String playerToken = authData == null ? null : authData.optString("token", "");
        if (playerToken == null || playerToken.isEmpty()) {
            throw new IOExceptionWithMessage("auth 未返回 token");
        }
        String authTs = authData.optString("ts", "");

        // 2) open/token：取 openapi token（yspsdksign 的 token 段）
        String rnd = YspSign.getTokenRnd(YspSign.YSP_APPID, "v1", guid, Long.toString(nowMs));
        String tokenUrl = OPEN_TOKEN_URL
                + "?yspappid=" + YspSign.YSP_APPID
                + "&guid=" + guid
                + "&vappid=" + VAPPID
                + "&vsecret=" + VSECRET
                + "&raw=1&version=v1&ts=" + nowMs
                + "&rnd=" + rnd;
        Map<String, String> tokenHeaders = new HashMap<>();
        tokenHeaders.put("Referer", REFERER);
        tokenHeaders.put("User-Agent", UA);

        HttpFetcher.Response tokenResp = HttpFetcher.get(tokenUrl, tokenHeaders);
        if (tokenResp.code != 200) {
            throw new IOExceptionWithMessage("open/token HTTP " + tokenResp.code);
        }
        JSONObject tokenJson = new JSONObject(tokenResp.bodyAsString());
        JSONObject tokenData = tokenJson.optJSONObject("data");
        String openapiToken = tokenData == null ? null : tokenData.optString("token", "");
        if (openapiToken == null || openapiToken.isEmpty()) {
            throw new IOExceptionWithMessage("open/token 未返回 token");
        }

        // 3) get_live_info：cKey + yspsdksign + yspticket
        long reqTs = nowMs / 1000;
        Map<String, Object> liveBody = new LinkedHashMap<>();
        liveBody.put("adjust", Integer.valueOf(1));
        liveBody.put("appVer", APP_VER);
        liveBody.put("app_version", APP_VER);
        liveBody.put("cKey", YspSign.buildCKey(cnlid, reqTs, guid));
        liveBody.put("channel", CHANNEL);
        liveBody.put("cmd", "2");
        liveBody.put("cnlid", cnlid);
        liveBody.put("defn", defn == null || defn.isEmpty() ? "fhd" : defn);
        liveBody.put("devid", "devid");
        liveBody.put("dtype", "1");
        liveBody.put("encryptVer", "8.1");
        liveBody.put("guid", guid);
        liveBody.put("livepid", livepid);
        liveBody.put("otype", "ojson");
        liveBody.put("platform", PLATFORM);
        liveBody.put("sphttps", "1");
        liveBody.put("stream", "2");

        String bodyMd5 = Crypto.md5(joinSorted(liveBody));
        String reqId = "999999" + YspSign.randStr(10) + nowMs;
        String sdkInput = bodyMd5 + "-" + guid + "-1-" + reqId;
        String sdkSign = YspSign.getSignature(guid, "www.yangshipin.cn", openapiToken,
                "https:", YspSign.YSP_APPID, sdkInput) + "-" + sdkInput;
        String ticket = YspSign.buildTicket(livepid, authTs, guid);

        Map<String, Object> finalBody = new LinkedHashMap<>(liveBody);
        finalBody.put("rand_str", YspSign.randStr(10));
        StringBuilder finalSorted = new StringBuilder();
        for (Map.Entry<String, Object> e : new TreeMap<>(finalBody).entrySet()) {
            if (finalSorted.length() > 0) finalSorted.append('&');
            finalSorted.append(e.getKey()).append('=').append(e.getValue());
        }
        finalSorted.append(LIVE_SALT);
        finalBody.put("signature", Crypto.md5(finalSorted.toString()));

        Map<String, String> liveHeaders = new HashMap<>();
        liveHeaders.put("Origin", ORIGIN);
        liveHeaders.put("Referer", REFERER);
        liveHeaders.put("User-Agent", UA);
        liveHeaders.put("Cookie", buildCookie(guid));
        liveHeaders.put("yspappid", YspSign.YSP_APPID);
        liveHeaders.put("Content-Type", "application/json;charset=UTF-8");
        liveHeaders.put("yspsdkinput", bodyMd5);
        liveHeaders.put("yspsdksign", sdkSign);
        liveHeaders.put("seqid", "1");
        liveHeaders.put("request-id", reqId);
        liveHeaders.put("yspplayertoken", playerToken);
        liveHeaders.put("yspticket", ticket);

        HttpFetcher.Response liveResp = HttpFetcher.post(LIVE_INFO_URL, liveHeaders,
                jsonDump(finalBody).getBytes("UTF-8"));
        if (liveResp.code != 200) {
            throw new IOExceptionWithMessage("get_live_info HTTP " + liveResp.code);
        }
        JSONObject liveJson = new JSONObject(liveResp.bodyAsString());
        JSONObject liveData = liveJson.optJSONObject("data");
        String playUrl = liveData == null ? null : liveData.optString("playurl", "");
        if (playUrl == null || playUrl.isEmpty()) {
            throw new IOExceptionWithMessage("get_live_info 未返回 playurl");
        }
        String extended = liveData.optString("extended_param", "");
        if (extended != null && !extended.isEmpty()) {
            playUrl += extended;
        }

        Map<String, String> httpHeaders = new HashMap<>();
        httpHeaders.put("Referer", REFERER);
        httpHeaders.put("User-Agent", UA);
        JSONObject hh = liveData.optJSONObject("http_header");
        if (hh != null) {
            for (java.util.Iterator<String> it = hh.keys(); it.hasNext(); ) {
                String k = it.next();
                String v = hh.optString(k, "");
                if (!v.isEmpty()) httpHeaders.put(k, v);
            }
        }

        LogUtil.i(TAG + ": resolve OK cnlid=" + cnlid + " pid=" + livepid
                + " defn=" + liveBody.get("defn") + " encrypt=" + liveData.opt("encrypt"));
        return new Result(playUrl, httpHeaders,
                String.valueOf(liveData.opt("encrypt")),
                liveData.optString("vkey", ""));
    }

    /** 网页版固定 Cookie 串（guid + 版本/平台标识）。 */
    private static String buildCookie(String guid) {
        return "guid=" + guid
                + "; versionName=99.99.99"
                + "; versionCode=999999"
                + "; vplatform=109"
                + "; platformVersion=Chrome"
                + "; deviceModel=148"
                + "; newLogin=1"
                + "; pc_version=1.1.16";
    }

    /** get_live_info 请求体排序：键大小写不敏感（等价 Python 的 key=lambda k: (k.lower(), k)）。 */
    private static final Comparator<String> KEY_ORDER = new Comparator<String>() {
        @Override
        public int compare(String a, String b) {
            int c = a.compareToIgnoreCase(b);
            return c != 0 ? c : a.compareTo(b);
        }
    };

    private static String joinSorted(Map<String, Object> body) {
        TreeMap<String, Object> sorted = new TreeMap<>(KEY_ORDER);
        sorted.putAll(body);
        StringBuilder sb = new StringBuilder();
        for (Map.Entry<String, Object> e : sorted.entrySet()) {
            if (sb.length() > 0) sb.append('&');
            sb.append(e.getKey()).append('=').append(e.getValue());
        }
        return sb.toString();
    }

    /**
     * 序列化为 JSON 文本，分隔符与 Python json.dumps 默认格式完全一致（", " 与 ": "），
     * 保证与参考实现逐字节同构，避免服务端对请求体做额外校验时出现差异。
     */
    private static String jsonDump(Map<String, Object> body) {
        StringBuilder sb = new StringBuilder("{");
        boolean first = true;
        for (Map.Entry<String, Object> e : body.entrySet()) {
            if (!first) sb.append(", ");
            first = false;
            sb.append('"').append(jsonEscape(e.getKey())).append("\": ");
            Object v = e.getValue();
            if (v instanceof Number) {
                sb.append(v);
            } else {
                sb.append('"').append(jsonEscape(String.valueOf(v))).append('"');
            }
        }
        return sb.append('}').toString();
    }

    private static String jsonEscape(String s) {
        StringBuilder sb = new StringBuilder(s.length());
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"' || c == '\\') {
                sb.append('\\').append(c);
            } else if (c < 0x20) {
                sb.append(String.format("\\u%04x", (int) c));
            } else {
                sb.append(c);
            }
        }
        return sb.toString();
    }

    /** 解析异常：携带可直接展示给前端的中文失败原因。 */
    public static class IOExceptionWithMessage extends Exception {
        public IOExceptionWithMessage(String message) {
            super(message);
        }
    }
}