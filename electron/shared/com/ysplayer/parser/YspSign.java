package com.ysplayer.parser;

import java.util.Locale;
import java.util.Random;

/**
 * 央视频网页版签名纯算法实现（零 WASM / 零 Node / 零第三方运行时）。
 *
 * <p>本类是官方 keygen.wasm（get_token_rnd / get_signature）与 ticket.wasm（buildTicket）
 * 的逐字节等价 Java 复刻，已与官方 WASM 输出对拍通过（66/66 + 4/4）：</p>
 *
 * <pre>
 *   get_token_rnd(appid, version, guid, ts)
 *       = md5("token_rnd;{appid};{version};{guid};{ts};")
 *
 *   get_signature(guid, host, token, protocol, appid, input)
 *       = md5("{guid};{host};{token};{protocol};{appid};{input};")
 *
 *   build_ticket(pid, ts, guid)   -- 明文 "pid&amp;ts&amp;guid&amp;519748109&amp;&lt;10位base62盐&gt;"
 *       ticket[i] = plain[i] ^ KEY[i]     （KEY 为绝对位置固定的 142 字节常量表）
 * </pre>
 *
 * <p>另附网页版接口必需的 cKey 生成（Java String.hashCode + AES-128-CBC/PKCS7），
 * 与 Python 侧 core/extractors/ysp_sign.py 完全一致。</p>
 *
 * <p>仅依赖位运算、MD5、AES 与 byte[]，无 API 24+ 特性，可在 Android 4.4 直接运行。</p>
 */
public final class YspSign {

    /** 央视频网页版固定 appid。 */
    public static final String YSP_APPID = "519748109";

    /** 小写 36 进制字符表：用于 guid 的时间戳前缀与随机后缀。 */
    private static final String HEX36 = "0123456789abcdefghijklmnopqrstuvwxyz";

    /** 62 进制字符表：用于 ticket 尾段随机盐。 */
    private static final String B62 =
            "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

    /**
     * ticket.wasm 内置固定 XOR 密钥流（绝对位置固定，142 字节）。
     * 与字段长度、时间戳均无关，已通过 8~90 位 pid 与 5~30 位 ts/guid 多组差分验证。
     */
    private static final byte[] TICKET_KEY = Crypto.hexDecode(
            "6a70e9ac007ccc384c28a88dfd2211decb66494bca83bd6178f85732b2eacc95"
            + "94e4e5ab720ec3a43e87b3c72b86192ff0dfea8fa8f47794d8792668438ca514"
            + "07f394f77cd29c25b8149c70cc82b699a59f0097781dc593e493ccc0c3c7da19"
            + "c5fe240ae0823215818a493462fa40089bf17f17348d5b2ce345eecf83990007"
            + "01e0aaae41b2e33010141f912f6b");

    /** 网页版 cKey 的固定参数字面量（与官方 PC 网页端一致）。 */
    private static final String CKEY_JC = "mg3c3b04ba";
    private static final String CKEY_APP_VER = "V1.0.0";
    private static final String CKEY_PLATFORM = "5910204";
    private static final String CKEY_AES_KEY = "48e5918a74ae21c972b90cce8af6c8be";
    private static final String CKEY_AES_IV = "9a7e7d23610266b1d9fbf98581384d92";

    private static final Random RND = new Random();

    private YspSign() {
    }

    // ============================================================
    // keygen.wasm 导出还原
    // ============================================================

    /** keygen.wasm::get_token_rnd —— 纯 MD5，每段后带分号、末段也以分号结尾。 */
    public static String getTokenRnd(String appid, String version, String guid, String ts) {
        return Crypto.md5("token_rnd;" + appid + ";" + version + ";" + guid + ";" + ts + ";");
    }

    /** keygen.wasm::get_signature —— 纯 MD5，六段加末分号。 */
    public static String getSignature(String guid, String host, String token,
            String protocol, String appid, String input) {
        return Crypto.md5(guid + ";" + host + ";" + token + ";" + protocol
                + ";" + appid + ";" + input + ";");
    }

    // ============================================================
    // ticket.wasm::buildTicket 还原
    // ============================================================

    /**
     * ticket.wasm::buildTicket 纯算法等价实现。
     *
     * @param pid 直播 pid
     * @param ts  auth 接口返回的 ts
     * @param guid 设备 guid
     * @return 小写 hex 字符串
     */
    public static String buildTicket(String pid, String ts, String guid) {
        String plain = pid + "&" + ts + "&" + guid + "&" + YSP_APPID + "&" + randomSalt(10);
        byte[] pb = Crypto.utf8ToBytes(plain);
        byte[] out = new byte[pb.length];
        for (int i = 0; i < pb.length; i++) {
            out[i] = (byte) (pb[i] ^ TICKET_KEY[i]);
        }
        return Crypto.hexEncode(out);
    }

    // ============================================================
    // 网页版 cKey
    // ============================================================

    /**
     * 生成 get_live_info 所需的 cKey（"--01" + AES-128-CBC/PKCS7 密文大写 hex）。
     *
     * <p>明文结构 = "|" + Java String.hashCode(拼接串) + 拼接串，
     * 拼接串各段依次为：空、cnlid、ts、jc、版本、guid、platform、Referer 前 22 字符、
     * 小写 UA 前 22 字符、空、Mozilla、Netscape、MacIntel、空。</p>
     */
    public static String buildCKey(String cnlid, long ts, String guid) {
        String hashSource = "|" + cnlid + "|" + ts + "|" + CKEY_JC + "|" + CKEY_APP_VER
                + "|" + guid + "|" + CKEY_PLATFORM
                + "|https://www.yangshipin.c|mozilla/5.0 (macintosh; ||Mozilla|Netscape|MacIntel|";
        int h = hashSource.hashCode();
        String plain = "|" + h + hashSource;
        byte[] enc = Crypto.aesEncryptCbcPkcs7(
                Crypto.hexDecode(CKEY_AES_KEY), Crypto.hexDecode(CKEY_AES_IV),
                Crypto.utf8ToBytes(plain));
        return "--01" + Crypto.hexEncode(enc).toUpperCase(Locale.ROOT);
    }

    // ============================================================
    // 随机串工具
    // ============================================================

    /** 生成 n 位小写 36 进制随机串（guid 后缀、rand_str 用）。 */
    public static String randStr(int n) {
        StringBuilder sb = new StringBuilder(n);
        for (int i = 0; i < n; i++) {
            sb.append(HEX36.charAt(RND.nextInt(HEX36.length())));
        }
        return sb.toString();
    }

    /** 生成 n 位 62 进制随机串（ticket 尾段盐）。 */
    public static String randomSalt(int n) {
        StringBuilder sb = new StringBuilder(n);
        for (int i = 0; i < n; i++) {
            sb.append(B62.charAt(RND.nextInt(B62.length())));
        }
        return sb.toString();
    }

    /** 十进制转小写 36 进制（guid 前缀用）。 */
    public static String base36(long v) {
        if (v <= 0) return "0";
        StringBuilder sb = new StringBuilder();
        long n = v;
        while (n > 0) {
            sb.append(HEX36.charAt((int) (n % 36)));
            n /= 36;
        }
        return sb.reverse().toString();
    }

    /** 生成设备 guid：base36(毫秒时间戳) + "_" + 13 位随机串。 */
    public static String newGuid() {
        return base36(System.currentTimeMillis()) + "_" + randStr(13);
    }
}