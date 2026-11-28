package com.ysplayer.parser;

import java.security.MessageDigest;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Crypto —— 统一密码原语工具类（跨运行时共享，无任何安卓依赖）。
 *
 * 对齐 PCLive1.5 共享层 crypto/ 模块的接口契约，用 Java 标准库等价实现，
 * 供全部站点 Parser 复用，替代分散在各 Parser 中的私有 md5/aes/base64 实现。
 *
 * 与 JS 端接口对照：
 *   md5(s)               -> md5(String)
 *   sha1(s)              -> sha1(String)
 *   sha256(s)            -> sha256(String)
 *   hmacSha256(k, m)     -> hmacSha256(String, String)
 *   hexEncode(b)         -> hexEncode(byte[])
 *   base64Encode(b)      -> base64Encode(byte[])
 *   encryptCbc(k,iv,d)   -> aesEncryptCbc(byte[],byte[],byte[])   (NoPadding，对齐 JS _cipher)
 *   pkcs7Pad(b)          -> pkcs7Pad(byte[])
 */
public final class Crypto {

    private Crypto() {}

    private static final char[] HEX = "0123456789abcdef".toCharArray();

    // ================= 编解码 =================

    public static byte[] utf8ToBytes(String s) {
        if (s == null) return new byte[0];
        try {
            return s.getBytes("UTF-8");
        } catch (Exception e) {
            return s.getBytes();
        }
    }

    public static String bytesToUtf8(byte[] b) {
        if (b == null) return "";
        try {
            return new String(b, "UTF-8");
        } catch (Exception e) {
            return new String(b);
        }
    }

    public static String hexEncode(byte[] b) {
        if (b == null) return "";
        StringBuilder sb = new StringBuilder(b.length * 2);
        for (byte x : b) {
            sb.append(HEX[(x >>> 4) & 0x0f]);
            sb.append(HEX[x & 0x0f]);
        }
        return sb.toString();
    }

    public static byte[] hexDecode(String hex) {
        if (hex == null) return new byte[0];
        int len = hex.length();
        if ((len & 1) != 0) return new byte[0];
        byte[] out = new byte[len >> 1];
        for (int i = 0; i < out.length; i++) {
            int hi = Character.digit(hex.charAt(i * 2), 16);
            int lo = Character.digit(hex.charAt(i * 2 + 1), 16);
            out[i] = (byte) ((hi << 4) | lo);
        }
        return out;
    }

    // ================= Base64（自实现，等价 android.util.Base64） =================

    private static final char[] B64_STD =
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".toCharArray();
    private static final char[] B64_URL =
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".toCharArray();
    private static final int[] B64_STD_TABLE = buildDecodeTable(B64_STD);
    private static final int[] B64_URL_TABLE = buildDecodeTable(B64_URL);

    private static int[] buildDecodeTable(char[] alphabet) {
        int[] table = new int[256];
        Arrays.fill(table, -1);
        for (int i = 0; i < alphabet.length; i++) {
            table[alphabet[i]] = i;
        }
        return table;
    }

    /** 标准 Base64 编码（加 padding，不换行，等价 NO_WRAP）。 */
    public static String base64Encode(byte[] b) {
        return base64EncodeWithAlphabet(b, B64_STD);
    }

    /** URL 安全 Base64 编码（-/_ 字母表，等价 URL_SAFE）。 */
    public static String base64UrlEncode(byte[] b) {
        return base64EncodeWithAlphabet(b, B64_URL);
    }

    private static String base64EncodeWithAlphabet(byte[] b, char[] alphabet) {
        if (b == null) return "";
        StringBuilder sb = new StringBuilder(((b.length + 2) / 3) * 4);
        int i = 0;
        for (; i + 3 <= b.length; i += 3) {
            int n = ((b[i] & 0xff) << 16) | ((b[i + 1] & 0xff) << 8) | (b[i + 2] & 0xff);
            sb.append(alphabet[(n >>> 18) & 0x3f]);
            sb.append(alphabet[(n >>> 12) & 0x3f]);
            sb.append(alphabet[(n >>> 6) & 0x3f]);
            sb.append(alphabet[n & 0x3f]);
        }
        int rem = b.length - i;
        if (rem == 1) {
            int n = (b[i] & 0xff) << 16;
            sb.append(alphabet[(n >>> 18) & 0x3f]);
            sb.append(alphabet[(n >>> 12) & 0x3f]);
            sb.append('=');
            sb.append('=');
        } else if (rem == 2) {
            int n = ((b[i] & 0xff) << 16) | ((b[i + 1] & 0xff) << 8);
            sb.append(alphabet[(n >>> 18) & 0x3f]);
            sb.append(alphabet[(n >>> 12) & 0x3f]);
            sb.append(alphabet[(n >>> 6) & 0x3f]);
            sb.append('=');
        }
        return sb.toString();
    }

    /** 标准 Base64 解码（忽略换行/空白，兼容 DEFAULT 与 NO_WRAP 输入）。 */
    public static byte[] base64Decode(String s) {
        return base64DecodeWithTable(s, B64_STD_TABLE);
    }

    /** URL 安全 Base64 解码（等价 URL_SAFE）。 */
    public static byte[] base64UrlDecode(String s) {
        return base64DecodeWithTable(s, B64_URL_TABLE);
    }

    private static byte[] base64DecodeWithTable(String s, int[] table) {
        if (s == null || s.isEmpty()) return new byte[0];
        int len = s.length();
        int[] vals = new int[len];
        int n = 0;
        for (int i = 0; i < len; i++) {
            char c = s.charAt(i);
            if (c == '=' || c == '\n' || c == '\r' || c == ' ' || c == '\t' || c == '\f') continue;
            if (c >= 256 || table[c] < 0) continue;
            vals[n++] = table[c];
        }
        if (n == 0) return new byte[0];
        int groups = n / 4;
        int rem = n % 4;
        int outLen = groups * 3;
        if (rem == 2) outLen += 1;
        else if (rem == 3) outLen += 2;

        byte[] out = new byte[outLen];
        int oi = 0;
        int pos = 0;
        for (int g = 0; g < groups; g++) {
            int v = (vals[pos] << 18) | (vals[pos + 1] << 12) | (vals[pos + 2] << 6) | vals[pos + 3];
            out[oi++] = (byte) (v >>> 16);
            out[oi++] = (byte) (v >>> 8);
            out[oi++] = (byte) v;
            pos += 4;
        }
        if (rem == 2) {
            int v = (vals[pos] << 18) | (vals[pos + 1] << 12);
            out[oi++] = (byte) (v >>> 16);
        } else if (rem == 3) {
            int v = (vals[pos] << 18) | (vals[pos + 1] << 12) | (vals[pos + 2] << 6);
            out[oi++] = (byte) (v >>> 16);
            out[oi++] = (byte) (v >>> 8);
        }
        return out;
    }

    // ================= 摘要 =================

    private static byte[] digest(String algo, byte[] data) {
        try {
            return MessageDigest.getInstance(algo).digest(data);
        } catch (Exception e) {
            return new byte[0];
        }
    }

    public static byte[] md5Bytes(byte[] data) {
        return digest("MD5", data);
    }

    public static String md5(String s) {
        return hexEncode(md5Bytes(utf8ToBytes(s)));
    }

    public static byte[] sha1Bytes(byte[] data) {
        return digest("SHA-1", data);
    }

    public static String sha1(String s) {
        return hexEncode(sha1Bytes(utf8ToBytes(s)));
    }

    public static byte[] sha256Bytes(byte[] data) {
        return digest("SHA-256", data);
    }

    public static String sha256(String s) {
        return hexEncode(sha256Bytes(utf8ToBytes(s)));
    }

    public static byte[] hmacSha256Bytes(byte[] key, byte[] msg) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return mac.doFinal(msg);
        } catch (Exception e) {
            return new byte[0];
        }
    }

    public static String hmacSha256(String key, String msg) {
        return hexEncode(hmacSha256Bytes(utf8ToBytes(key), utf8ToBytes(msg)));
    }

    public static String hmacSha256Base64(String key, String msg) {
        return base64Encode(hmacSha256Bytes(utf8ToBytes(key), utf8ToBytes(msg)));
    }

    // ================= AES =================

    private static byte[] aes(int mode, String transformation, byte[] key, byte[] iv, byte[] data) {
        try {
            SecretKeySpec ks = new SecretKeySpec(key, "AES");
            Cipher c = Cipher.getInstance(transformation);
            if (iv != null) {
                c.init(mode, ks, new IvParameterSpec(iv));
            } else {
                c.init(mode, ks);
            }
            return c.doFinal(data);
        } catch (Exception e) {
            return new byte[0];
        }
    }

    // 对齐 JS _cipher：输入必须是 16 字节整数倍（NoPadding）
    public static byte[] aesEncryptCbc(byte[] key, byte[] iv, byte[] data) {
        return aes(Cipher.ENCRYPT_MODE, "AES/CBC/NoPadding", key, iv, data);
    }

    public static byte[] aesDecryptCbc(byte[] key, byte[] iv, byte[] data) {
        return aes(Cipher.DECRYPT_MODE, "AES/CBC/NoPadding", key, iv, data);
    }

    public static byte[] aesEncryptEcb(byte[] key, byte[] data) {
        return aes(Cipher.ENCRYPT_MODE, "AES/ECB/NoPadding", key, null, data);
    }

    public static byte[] aesDecryptEcb(byte[] key, byte[] data) {
        return aes(Cipher.DECRYPT_MODE, "AES/ECB/NoPadding", key, null, data);
    }

    // PKCS5/PKCS7 填充版本（等价 JS 端 pkcs7Pad + NoPadding）
    public static byte[] aesEncryptCbcPkcs7(byte[] key, byte[] iv, byte[] data) {
        return aes(Cipher.ENCRYPT_MODE, "AES/CBC/PKCS5Padding", key, iv, data);
    }

    public static byte[] aesDecryptCbcPkcs7(byte[] key, byte[] iv, byte[] data) {
        return aes(Cipher.DECRYPT_MODE, "AES/CBC/PKCS5Padding", key, iv, data);
    }

    public static byte[] pkcs7Pad(byte[] data) {
        return pkcs7Pad(data, 16);
    }

    public static byte[] pkcs7Pad(byte[] data, int blockSize) {
        if (data == null) return new byte[0];
        int pad = blockSize - (data.length % blockSize);
        byte[] out = new byte[data.length + pad];
        System.arraycopy(data, 0, out, 0, data.length);
        for (int i = data.length; i < out.length; i++) out[i] = (byte) pad;
        return out;
    }

    public static byte[] pkcs7Unpad(byte[] data) {
        return pkcs7Unpad(data, 16);
    }

    public static byte[] pkcs7Unpad(byte[] data, int blockSize) {
        if (data == null || data.length == 0 || data.length % blockSize != 0) return data;
        int pad = data[data.length - 1] & 0xff;
        if (pad < 1 || pad > blockSize) return data;
        byte[] out = new byte[data.length - pad];
        System.arraycopy(data, 0, out, 0, out.length);
        return out;
    }

    // AES-GCM（12 字节 nonce，128-bit tag 附加在密文末尾，对齐 JS encryptGcm/decryptGcm）
    public static byte[] aesEncryptGcm(byte[] key, byte[] nonce, byte[] data, byte[] aad) {
        try {
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, nonce));
            if (aad != null && aad.length > 0) c.updateAAD(aad);
            return c.doFinal(data);
        } catch (Exception e) {
            return new byte[0];
        }
    }

    public static byte[] aesDecryptGcm(byte[] key, byte[] nonce, byte[] ctAndTag, byte[] aad) {
        try {
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, nonce));
            if (aad != null && aad.length > 0) c.updateAAD(aad);
            return c.doFinal(ctAndTag);
        } catch (Exception e) {
            return new byte[0];
        }
    }
}