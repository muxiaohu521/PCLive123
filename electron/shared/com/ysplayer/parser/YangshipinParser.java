package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import java.net.URL;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 央视频（yangshipin）直播解析器 —— 网页版纯算法链路。
 *
 * <p>全链路零 WASM / 零 Node / 零移动端风控接口：</p>
 * <pre>
 *   pid → cnlid（本地表：动态验证覆盖值 → 硬编码频道表；均缺失时 capi 动态兜底）
 *       → {@link YspWebResolver}（auth → open/token → get_live_info）
 *       → {@link YspSign}（token_rnd / signature / ticket 纯算法签名）
 *       → {@link LocalHttpProxy}（与其余频道一致的标准本地代理，token 到期按通用续签处理）
 *       → {@link YangshipinTsDecrypt}（16 轮小端 TEA 稀疏网格解密）
 * </pre>
 *
 * <p>旧的移动端 bkliveinfo 链路（TEA 票据 + GUARD 指纹 + 时移回看兜底）已彻底移除，
 * 不保留任何回退分支。</p>
 */
public final class YangshipinParser extends BaseParser {

    private static final String TAG = "Yangshipin";
    private static final String NAME = "央视频FHD";

    /** 网页版接口 Referer / Origin 基准地址。 */
    private static final String REFERER = "https://www.yangshipin.cn/";

    /** capi 频道列表请求头 UA：固定桌面浏览器默认 UA，不透传调用方 UA（安卓 WebView 会带出老版本 UA）。 */
    private static final String BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            + "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36";

    // 内置 pid -> sid 兜底映射（频道表，非风控参数；cnlid 为网页版 get_live_info 必填项）
    private static final Map<String, String> BUILTIN_SID;
    static {
        Map<String, String> m = new HashMap<>();
        m.put("600001859", "2024078201");
        m.put("600001800", "2024075401");
        m.put("600001801", "2024068501");
        m.put("600001814", "2029797101");
        m.put("600001818", "2024078401");
        m.put("600001817", "2024078001");
        m.put("600108442", "2013693901");
        m.put("600004092", "2024072001");
        m.put("600001803", "2029793001");
        m.put("600004078", "2024078601");
        m.put("600001805", "2024078701");
        m.put("600001806", "2027248701");
        m.put("600001807", "2027248801");
        m.put("600001811", "2029797201");
        m.put("600001809", "2027248901");
        m.put("600001815", "2027249001");
        m.put("600098637", "2027249101");
        m.put("600099502", "2027249301");
        m.put("600001810", "2027249401");
        m.put("600002264", "2029810301");
        m.put("600156816", "2026774101");
        m.put("600014550", "2024181701");
        m.put("600190402", "2025561303");
        m.put("600002309", "2024052703");
        m.put("600002521", "2024171103");
        m.put("600002483", "2024054503");
        m.put("600002520", "2024054703");
        m.put("600002475", "2024054803");
        m.put("600002508", "2024171203");
        m.put("600002485", "2024060903");
        m.put("600002509", "2024060703");
        m.put("600002498", "2029797003");
        m.put("600002506", "2024055603");
        m.put("600002531", "2024061103");
        m.put("600002481", "2024061303");
        m.put("600002516", "2024061403");
        m.put("600002525", "2029797303");
        m.put("600002484", "2024061503");
        m.put("600002490", "2024061603");
        m.put("600002503", "2024061703");
        m.put("600002505", "2024171303");
        m.put("600002532", "2024171403");
        m.put("600002493", "2024171503");
        m.put("600002513", "2029787903");
        m.put("600152137", "2019927003");
        m.put("600190405", "2025561503");
        m.put("600190400", "2029795103");
        m.put("600190408", "2025561703");
        m.put("600190737", "2025608503");
        m.put("600190401", "2025561203");
        m.put("600190407", "2025560803");
        m.put("600190406", "2025559103");
        m.put("600190403", "2025558003");
        m.put("600152138", "2050898603"); // 新疆卫视（旧 cnlid 2019927403 已下线：get_live_info 返回 iretcode=8 节目已结束）
        m.put("600171827", "2022823801");
        m.put("600084704", "2024181801"); // CGTN 法语
        m.put("600084758", "2024181901"); // CGTN 俄语
        m.put("600084782", "2024182001"); // CGTN 阿拉伯语
        m.put("600084744", "2024182101"); // CGTN 西班牙语
        m.put("600084781", "2024182301"); // CGTN 纪录
        m.put("600099658", "2025637103"); // CCTV 风云剧场
        m.put("600099655", "2026874203"); // CCTV 第一剧场
        m.put("600099620", "2026874303"); // CCTV 怀旧剧场
        m.put("600213139", "2029360403"); // 国学频道
        BUILTIN_SID = Collections.unmodifiableMap(m);
    }

    // ---- capi 网页端频道列表 API（仅用于 pid→cnlid 映射，与风控无关）----
    private static final String CAPI_URL =
            "https://capi.yangshipin.cn/api/oms/pc/page/PG00000004";
    private static final long CAPT_CACHE_TTL_MS = 24 * 60 * 60 * 1000L;

    private static final long CACHE_TTL_MS = 5 * 60 * 1000L;

    // ---- PID → channelId 解析顺序：动态验证覆盖值（已落盘）→ 硬编码 BUILTIN_SID → capi 动态兜底 ----
    // 前两者都是本地零网络、秒出（快速启动）；本地值解析失败时再强制刷新 capi 纠正，
    // 纠正值确证可播后回写覆盖表，形成自愈闭环。
    private static volatile Map<String, String> sPidToChannelId;
    private static volatile long sCapiCacheTimestamp;

    /** 覆盖表：动态获取且实测可播的 pid→channelId，落盘后优先于硬编码（硬编码会随频道改版过期）。 */
    private static final String CAPI_SID_PERSIST_KEY = "yangshipin.capi_sid";
    private static final Map<String, String> sExtraSid = loadExtraSid();

    // ---- playurl 缓存 ----
    private static final Map<String, CachedUrl> sUrlCache = new ConcurrentHashMap<>();
    private static final Map<String, LocalHttpProxy> sProxies = new ConcurrentHashMap<>();

    /** 本次实际解析成功所用的 pid→cnlid（含动态兜底纠正后的值），供解密白名单与代理取流保持一致。 */
    private static final Map<String, String> sActiveCnlid = new ConcurrentHashMap<>();

    // ---- 码流档位：网页版 defn 取值 fhd / uhd / hd / sd ----
    // 默认 720P（hd）首选：央视频码流为 High@4.1 + 3 帧 B 帧重排、DPB 顶满，
    // 老旧设备（TV 盒子 / 模拟器 / 低端核显）解码 1080P 会持续掉帧甚至黑屏，
    // 720P 可将解码压力降至约一半，因此优先 720P；1080P（fhd）次选，
    // 超高清（uhd）兜底（CCTV-16 4K / CCTV-4K / 8K 频道只有 uhd 可用）。
    // 测试专用单档位开关：-Dysp.force.defn=fhd|uhd|hd|sd 强制只请求指定档位。
    private static final String[] DEFN_ORDER = readDefnOrder();

    private static String[] readDefnOrder() {
        String defn = System.getProperty("ysp.force.defn", "");
        defn = defn == null ? "" : defn.trim().toLowerCase(Locale.ROOT);
        String[] order;
        String source;
        if ("fhd".equals(defn) || "uhd".equals(defn) || "hd".equals(defn) || "sd".equals(defn)) {
            order = new String[] {defn};
            source = "FORCED(-Dysp.force.defn=" + defn + ")";
        } else {
            order = new String[] {"hd", "fhd", "uhd"};
            source = "DEFAULT(720P first)";
        }
        LogUtil.i("[YSP] DEFN order=" + joinDefn(order) + " source=" + source);
        return order;
    }

    /** 拼接档位优先级链，`a>b>c` 表示 a 优先、逐级兜底。 */
    private static String joinDefn(String[] arr) {
        if (arr == null || arr.length == 0) return "(empty)";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < arr.length; i++) {
            if (i > 0) sb.append('>');
            sb.append(arr[i]);
        }
        return sb.toString();
    }

    // ---- 码流档位粘性（pid → 最近成功过的 defn）----
    // 不同档位对应不同的 token 目录与分片文件名前缀，续签重新解析时若换档位，
    // 播放器手里已有的分片地址会对不上新目录而取流失败。故记住每个 pid 最近成功的档位，
    // 续签时优先沿用，保证同一会话始终同档位。
    private static final Map<String, String[]> sStickyDefn = new ConcurrentHashMap<>();
    private static final long STICKY_DEFN_TTL_MS = 10 * 60 * 1000L;

    private static class CachedUrl {
        String m3u8Url;
        Map<String, String> httpHeaders;
        String quality;
        long expireTime;
    }

    // ============================================================
    // ProtoBuf 简易解析器（仅解 tag=2 的嵌套/字符串 + tag=0 的 varint）
    // ============================================================

    private static class PbReader {
        byte[] data;
        int offset;

        PbReader(byte[] data) {
            this.data = data;
            this.offset = 0;
        }

        int readVarint() {
            long value = 0;
            int shift = 0;
            while (offset < data.length) {
                int b = data[offset++] & 0xFF;
                value |= (long) (b & 0x7F) << shift;
                if ((b & 0x80) == 0) break;
                shift += 7;
            }
            return (int) value;
        }

        boolean hasMore() {
            return offset < data.length;
        }
    }

    private static Map<Integer, Object> parseProtobuf(byte[] raw, int depth) {
        Map<Integer, Object> result = new HashMap<>();
        PbReader r = new PbReader(raw);
        while (r.hasMore()) {
            int tag = r.readVarint();
            int fid = tag >> 3;
            int wire = tag & 0x07;
            Object val = null;

            if (wire == 0) {
                val = r.readVarint();
            } else if (wire == 2) {
                int length = r.readVarint();
                byte[] sub = new byte[length];
                System.arraycopy(r.data, r.offset, sub, 0, length);
                r.offset += length;
                if (depth < 5) {
                    try {
                        String text = new String(sub, "UTF-8");
                        boolean hasCtrl = false;
                        for (int i = 0; i < text.length(); i++) {
                            char c = text.charAt(i);
                            if (c < 0x20 && c != '\t' && c != '\n' && c != '\r') {
                                hasCtrl = true;
                                break;
                            }
                        }
                        if (hasCtrl) {
                            val = parseProtobuf(sub, depth + 1);
                        } else {
                            val = text;
                        }
                    } catch (Exception e) {
                        try {
                            val = parseProtobuf(sub, depth + 1);
                        } catch (Exception ex) {
                            val = sub;
                        }
                    }
                } else {
                    val = sub;
                }
            } else {
                r.offset++;
                continue;
            }

            Object existing = result.get(fid);
            if (existing == null) {
                result.put(fid, val);
            } else if (existing instanceof java.util.List) {
                @SuppressWarnings("unchecked")
                java.util.List<Object> list = (java.util.List<Object>) existing;
                list.add(val);
            } else {
                java.util.List<Object> list = new java.util.ArrayList<>();
                list.add(existing);
                list.add(val);
                result.put(fid, list);
            }
        }
        return result;
    }

    // ============================================================
    // capi 频道列表获取 → PID→channelId 映射
    // ============================================================

    public static void invalidatePlayUrlCache(String url) {
        if (url == null) return;
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("[?&]pid=([^&]*)").matcher(url);
        String pid = m.find() ? m.group(1) : null;
        if (pid != null) {
            sUrlCache.remove(pid);
            LogUtil.i(TAG + ": invalidate cache for pid=" + pid);
        }
    }

    private static synchronized void fetchCapiChannelList(String userAgent) {
        long now = System.currentTimeMillis();
        if (sPidToChannelId != null && (now - sCapiCacheTimestamp) < CAPT_CACHE_TTL_MS) {
            return;
        }

        Map<String, String> map = new HashMap<>();
        try {
            LogUtil.d(TAG + ": 从 capi 获取频道列表...");
            String capiUrl = CAPI_URL + "?t=" + System.currentTimeMillis();
            Map<String, String> capiHeaders = new HashMap<>();
            capiHeaders.put("User-Agent", BROWSER_UA);
            capiHeaders.put("Referer", REFERER);
            capiHeaders.put("yspappid", YspSign.YSP_APPID);
            capiHeaders.put("platform", "109");
            capiHeaders.put("app-platform", "pc");
            capiHeaders.put("app-version", "1.0.0");

            HttpFetcher.Response capiResp = HttpFetcher.get(capiUrl, capiHeaders);
            int code = capiResp.code;
            if (code != 200) {
                LogUtil.e(TAG + ": capi HTTP " + code);
                return;
            }

            Map<Integer, Object> root = parseProtobuf(capiResp.body, 0);
            int retCode = toInt(root.get(1));
            if (retCode != 200) {
                LogUtil.e(TAG + ": capi retCode=" + retCode);
                return;
            }

            Object pageObj = root.get(2);
            if (!(pageObj instanceof Map)) return;
            Map<Integer, Object> page = (Map<Integer, Object>) pageObj;
            Object modulesObj = page.get(2);
            if (!(modulesObj instanceof Map)) return;
            Map<Integer, Object> modules = (Map<Integer, Object>) modulesObj;

            Object chListObj = modules.get(15);
            java.util.List<Object> chList;
            if (chListObj instanceof java.util.List) {
                chList = (java.util.List<Object>) chListObj;
            } else if (chListObj != null) {
                chList = new java.util.ArrayList<>();
                chList.add(chListObj);
            } else {
                return;
            }

            for (Object chObj : chList) {
                if (!(chObj instanceof Map)) continue;
                Map<Integer, Object> ch = (Map<Integer, Object>) chObj;
                String pid = toString(ch.get(4));
                String cid = toString(ch.get(6));
                String name = toString(ch.get(2));
                if (pid != null && !pid.isEmpty() && cid != null && !cid.isEmpty()) {
                    map.put(pid, cid);
                    LogUtil.d(TAG + ": capi映射 " + pid + " → " + cid + " (" + name + ")");
                }
            }

            sPidToChannelId = map;
            sCapiCacheTimestamp = now;
            LogUtil.i(TAG + ": capi频道列表获取成功, " + map.size() + "个频道");
        } catch (Exception e) {
            LogUtil.e(TAG + ": capi获取失败", e);
        }
    }

    /** 冷启动加载覆盖表（动态获取且实测可播的 pid→channelId；不存在/失败则返回空表）。 */
    private static Map<String, String> loadExtraSid() {
        Map<String, String> map = new ConcurrentHashMap<>();
        try {
            String persisted = Platforms.get().readPersistedText(CAPI_SID_PERSIST_KEY);
            if (persisted != null && !persisted.isEmpty()) {
                for (String pair : persisted.split(",")) {
                    int eq = pair.indexOf('=');
                    if (eq > 0) {
                        String k = pair.substring(0, eq).trim();
                        String v = pair.substring(eq + 1).trim();
                        if (!k.isEmpty() && !v.isEmpty()) map.put(k, v);
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return map;
    }

    /** 覆盖表变更后落盘（失败静默忽略，不影响主流程）。 */
    private static void persistExtraSid() {
        try {
            StringBuilder sb = new StringBuilder();
            for (Map.Entry<String, String> e : sExtraSid.entrySet()) {
                if (sb.length() > 0) sb.append(',');
                sb.append(e.getKey()).append('=').append(e.getValue());
            }
            Platforms.get().writePersistedText(CAPI_SID_PERSIST_KEY, sb.toString());
        } catch (Exception ignored) {
        }
    }

    /**
     * 解析当前频道的 channelId：本地表优先（动态验证成功回写的覆盖值 → 硬编码 BUILTIN_SID，
     * 两者都是零网络、秒出，保证快速启动）→ 仅当本地表均缺失时才动态拉取 capi 兜底。
     *
     * <p>覆盖值（sExtraSid）来自「本地值失效 → capi 动态获取 → 实测可播 → 回写」的闭环，
     * 是已验证的当前有效值，因此优先级高于硬编码：硬编码只是出厂默认值，会随频道改版过期。</p>
     */
    private static String resolveChannelId(String pid, String userAgent) {
        if (pid == null || pid.isEmpty()) return null;
        String channelId = sExtraSid.get(pid);
        if (channelId != null) return channelId;

        channelId = BUILTIN_SID.get(pid);
        if (channelId != null) return channelId;

        channelId = fetchFreshChannelId(pid, userAgent);
        if (channelId != null) {
            sExtraSid.put(pid, channelId);
            persistExtraSid();
            LogUtil.i(TAG + ": 新频道 " + pid + " → " + channelId + " 已落盘补充映射");
        }
        return channelId;
    }

    /**
     * 强制重新拉取 capi 频道列表（绕过 24h 缓存），返回该 pid 的最新 channelId（取不到返回 null）。
     * 仅在本地表失效时调用，用于把过期 cnlid 纠正为当前有效值。
     */
    private static synchronized String fetchFreshChannelId(String pid, String userAgent) {
        Map<String, String> backup = sPidToChannelId;
        long backupTs = sCapiCacheTimestamp;
        sPidToChannelId = null;
        sCapiCacheTimestamp = 0L;
        fetchCapiChannelList(userAgent);
        if (sPidToChannelId == null) {
            // 强制刷新失败：恢复原缓存，避免把 24h 有效映射一并丢掉
            sPidToChannelId = backup;
            sCapiCacheTimestamp = backupTs;
            return null;
        }
        return sPidToChannelId.get(pid);
    }

    /**
     * 拉取清单确认确实可播（HTTP 200 且为 HLS 清单），作为「动态值确证可播才回写硬编码」的判据。
     * 只在「本地值失效 → 动态兜底」这条罕见路径上执行，不影响常规解析的启动速度。
     */
    private static boolean verifyPlayable(String m3u8Url, Map<String, String> headers) {
        if (m3u8Url == null || m3u8Url.isEmpty()) return false;
        try {
            HttpFetcher.Response resp = HttpFetcher.get(m3u8Url, headers);
            if (resp == null || resp.code != 200 || resp.body == null || resp.body.length == 0) {
                return false;
            }
            return resp.bodyAsString().contains("#EXTM3U");
        } catch (Exception e) {
            return false;
        }
    }

    private static int toInt(Object v) {
        if (v instanceof Integer) return (Integer) v;
        if (v instanceof Long) return ((Long) v).intValue();
        return 0;
    }

    private static String toString(Object v) {
        if (v instanceof String) return (String) v;
        if (v == null) return null;
        return v.toString();
    }

    // ============================================================
    // ChannelParser 接口
    // ============================================================

    @Override
    public String getName() {
        return NAME;
    }

    @Override
    public void clearCache() {
        sUrlCache.clear();
        stopAllProxies();
        // 注意：不清空 sPidToChannelId / sCapiCacheTimestamp。PID→channelId 映射与播放地址
        // 无关（24h 稳定），而预签/续签每次都会 clearCache 再重新解析：若连带清掉映射，
        // 下次解析就要重新拉取 capi 全部频道（capi 请求 + protobuf 解析），既无必要
        // 又放大对 capi 的请求频率。映射保持独立缓存（sPidToChannelId 的 24h TTL）与覆盖表（落盘）。
    }

    @Override
    public boolean canParse(String url) {
        if (url == null) return false;
        return url.contains("yangshipin.cn/tv/home?pid=");
    }

    @Override
    public void parse(final String url, final String userAgent, final ParseCallback callback) {
        executeParse(url, userAgent, new Runnable() {
            @Override
            public void run() {
                try {
                    ParseResult result = resolve(url, userAgent);
                    if (result != null && result.isValid()) {
                        callback.onSuccess(wrapProxy(url, userAgent, result));
                    } else {
                        callback.onError("央视频解析失败");
                    }
                } catch (Exception e) {
                    LogUtil.e(TAG + ": exception", e);
                    callback.onError("央视频解析异常: " + e.getMessage());
                }
            }
        });
    }

    /**
     * 解析成功后统一挂本地代理：与其余频道完全一致（标准 HttpURLConnection 取流 +
     * 通用清单地址刷新回调），网页版加密流再挂纯算法 TEA 解密器。
     */
    private ParseResult wrapProxy(String url, String userAgent, ParseResult result) throws Exception {
        String pid = extractQueryParam(url, "pid");
        String m3u8Url = result.getVideoUrl();
        if (m3u8Url == null || m3u8Url.isEmpty() || m3u8Url.contains("127.0.0.1")) return result;
        String key = (pid == null || pid.isEmpty()) ? m3u8Url : pid;
        // 切换频道（pid 变化）或同频道重解析时，先把所有旧代理停掉再建新代理：
        // 否则旧 pid 的代理不会命中 stopProxy(key)，其端口/线程/分片缓存会永久残留。
        stopAllProxies();
        String host = new URL(m3u8Url).getHost();
        String m3u8Base = m3u8Url.substring(0, m3u8Url.lastIndexOf('/') + 1);
        Map<String, String> headers = result.getHeaders();
        if (headers == null || headers.isEmpty()) headers = new HashMap<>();
        // 清单地址刷新：与其余频道共用同一套回调（清缓存后重新解析地址取新 m3u8Url）。
        final String pidKey = pid;
        final String refreshUrl = url;
        final String ua = userAgent;
        LocalHttpProxy.ManifestUrlRefresher refresher = new LocalHttpProxy.ManifestUrlRefresher() {
            @Override
            public String refreshM3u8Url() {
                try {
                    sUrlCache.remove(pidKey);
                    ParseResult fresh = resolve(refreshUrl, ua);
                    if (fresh != null && fresh.isValid()) {
                        String newUrl = fresh.getVideoUrl();
                        if (newUrl != null && !newUrl.isEmpty() && !newUrl.contains("127.0.0.1")) {
                            return newUrl;
                        }
                    }
                } catch (Exception e) {
                    LogUtil.e(TAG + ": 续签失败", e);
                }
                return null;
            }
        };
        LocalHttpProxy proxy = new LocalHttpProxy(host, m3u8Url, m3u8Base, headers);
        proxy.setManifestUrlRefresher(refresher);
        // 网页版视频 NAL 为「16 轮小端 TEA 单块独立解密 + 稀疏网格」加密，直连播放会花屏。
        // 解密参数全部由 NAL 自身字节派生（vkey 不参与），纯算法零 WASM/Node 依赖；
        // 明文频道由 YangshipinTsDecrypt 内部白名单整频道跳过。解密后再做 SPS 归一，
        // 保证部分播放器对央视频 SPS 的兼容。
        final String cnlid = (pid != null && sActiveCnlid.containsKey(pid))
                ? sActiveCnlid.get(pid) : resolveChannelId(pid, userAgent);
        final YangshipinTsDecrypt decryptor = new YangshipinTsDecrypt();
        proxy.setSegmentTransformer(new LocalHttpProxy.SegmentTransformer() {
            @Override
            public byte[] transform(byte[] raw) {
                byte[] plain = decryptor.decrypt(raw, cnlid);
                return (plain == null || plain.length == 0)
                        ? plain : YangshipinTsDecrypt.normalizeSpsCompatibility(plain);
            }
        });
        int port = proxy.start();
        sProxies.put(key, proxy);
        LogUtil.i(TAG + ": pid=" + pid + " cnlid=" + cnlid
                + " proxy on port " + port + " for " + host);
        ParseResult r = new ParseResult(proxy.getLocalUrl(), result.getTitle(),
                result.getQuality(), headers, result.getQualityOptions());
        if (result.isAudioOnly()) r.setAudioOnly(true);
        return r;
    }

    private static void stopProxy(String pid) {
        LocalHttpProxy old = sProxies.remove(pid);
        if (old != null) {
            old.stop();
        }
    }

    /** 停掉注册表中的全部旧代理并清空注册表，释放端口、工作线程与分片缓存。 */
    private static void stopAllProxies() {
        for (String pid : new ArrayList<>(sProxies.keySet())) {
            stopProxy(pid);
        }
    }

    // ============================================================
    // 网页版解析主流程
    // ============================================================

    private ParseResult resolve(String url, String userAgent) throws Exception {
        String pid = extractQueryParam(url, "pid");
        if (pid == null || pid.isEmpty()) return null;

        String cnlid = resolveChannelId(pid, userAgent);
        if (cnlid == null) {
            LogUtil.e(TAG + ": pid=" + pid + " 无法解析 channelId（cnlid）");
            return null;
        }

        long now = System.currentTimeMillis();
        CachedUrl cached = sUrlCache.get(pid);
        if (cached != null && now < cached.expireTime) {
            String cachedQuality = cached.quality != null ? cached.quality : "FHD";
            return new ParseResult(cached.m3u8Url, null, cachedQuality,
                    cached.httpHeaders, null);
        }

        // 档位粘性：优先沿用该 pid 最近成功过的 defn，避免跨档位续签导致分片名对不上新 token。
        String[] defns = DEFN_ORDER;
        String[] sticky = sStickyDefn.get(pid);
        if (sticky != null && now - Long.parseLong(sticky[1]) < STICKY_DEFN_TTL_MS) {
            List<String> order = new ArrayList<>();
            order.add(sticky[0]);
            for (String d : DEFN_ORDER) {
                if (!d.equals(sticky[0])) order.add(d);
            }
            defns = order.toArray(new String[0]);
        }
        LogUtil.i("[YSP] DEFN plan=" + joinDefn(defns)
                + (sticky != null ? " sticky=" + sticky[0] : " sticky=none"));

        ParseResult result = resolveWithDefns(pid, cnlid, defns);
        if (result != null) return result;

        // 本地表失效兜底：覆盖值与硬编码都是出厂/历史值，频道改版后 cnlid 会下线
        // （如新疆卫视旧 cnlid 返回 iretcode=8「节目已结束」）。此时强制刷新 capi 取
        // 该 pid 的最新 cnlid 并换值再解析一轮；只有确证清单可播才回写覆盖表，
        // 下次启动直接命中本地表（快速启动），避免每次都要走动态兜底。
        String fresh = fetchFreshChannelId(pid, userAgent);
        if (fresh == null || fresh.equals(cnlid)) {
            LogUtil.w(TAG + ": 本地 cnlid 失效且 capi 无更新 pid=" + pid + " cnlid=" + cnlid);
            return null;
        }
        LogUtil.w(TAG + ": 本地 cnlid 疑似过期 pid=" + pid + " " + cnlid + " → " + fresh
                + "，改用动态值重试");
        ParseResult retry = resolveWithDefns(pid, fresh, defns);
        if (retry == null) {
            LogUtil.e(TAG + ": 动态 cnlid 亦不可播 pid=" + pid + " cnlid=" + fresh);
            return null;
        }
        if (verifyPlayable(retry.getVideoUrl(), retry.getHeaders())) {
            sExtraSid.put(pid, fresh);
            persistExtraSid();
            LogUtil.i(TAG + ": 动态 cnlid " + fresh + " 实测可播，已回写覆盖硬编码 pid=" + pid);
        } else {
            LogUtil.w(TAG + ": 动态 cnlid " + fresh + " 清单不可取，未回写覆盖表 pid=" + pid);
        }
        return retry;
    }

    /**
     * 按档位链解析指定 cnlid 的播放地址；任一档位成功即写入地址缓存与档位粘性，全部失败返回 null。
     */
    private ParseResult resolveWithDefns(String pid, String cnlid, String[] defns) {
        long now = System.currentTimeMillis();
        String lastError = null;
        LogUtil.i("[YSP] DEFN start pid=" + pid + " cnlid=" + cnlid
                + " plan=" + joinDefn(defns));
        int idx = 0;
        for (String defn : defns) {
            idx++;
            long tDefn = System.currentTimeMillis();
            try {
                YspWebResolver.Result r = YspWebResolver.resolve(cnlid, pid, defn);
                if (r.url == null || r.url.isEmpty()) {
                    lastError = "empty playurl";
                    LogUtil.w("[YSP] DEFN FAIL pid=" + pid + " cnlid=" + cnlid + " defn=" + defn
                            + " idx=" + idx + "/" + defns.length + " reason=" + lastError);
                    continue;
                }
                String label = labelOf(defn);

                CachedUrl entry = new CachedUrl();
                entry.m3u8Url = r.url;
                entry.httpHeaders = r.headers;
                entry.quality = label;
                entry.expireTime = now + CACHE_TTL_MS;
                sUrlCache.put(pid, entry);
                sStickyDefn.put(pid, new String[] {defn, Long.toString(now)});
                sActiveCnlid.put(pid, cnlid);

                LogUtil.i("[YSP] DEFN OK pid=" + pid + " cnlid=" + cnlid + " defn=" + defn
                        + " label=" + label + " idx=" + idx + "/" + defns.length
                        + " cost=" + (System.currentTimeMillis() - tDefn) + "ms"
                        + " encrypt=" + r.encrypt);
                return new ParseResult(r.url, null, label, r.headers, null);
            } catch (Exception e) {
                lastError = e.getMessage() != null ? e.getMessage() : String.valueOf(e);
                LogUtil.w("[YSP] DEFN FAIL pid=" + pid + " cnlid=" + cnlid + " defn=" + defn
                        + " idx=" + idx + "/" + defns.length
                        + " cost=" + (System.currentTimeMillis() - tDefn) + "ms"
                        + " err=" + lastError);
            }
        }
        LogUtil.e("[YSP] DEFN ALL-FAIL pid=" + pid + " cnlid=" + cnlid + " plan=" + joinDefn(defns)
                + " last=" + lastError);
        return null;
    }

    private static String labelOf(String defn) {
        if ("fhd".equals(defn)) return "FHD";
        if ("uhd".equals(defn)) return "UHD";
        if ("hd".equals(defn)) return "HD";
        return "SD";
    }
}