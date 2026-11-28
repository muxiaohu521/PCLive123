package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * 央视频网页版（yangshipin）TS 分片「稀疏 TEA」解密器。
 *
 * <p>与央视网 CDRM（{@link CctvTsDecrypt}）不同，央视频网页版的加密参数
 * <b>完全由 NAL 自身字节派生</b>，不需要 vkey、不需要 InitPlayer 调用仪式、
 * 不需要 WASM / Node 运行时：</p>
 *
 * <pre>
 *   长度门槛   : 原始 NAL（含防竞争字节）字节数 &lt; 129 → 不解密
 *   RBSP       : 输入侧把 00 00 03 还原为 00 00（输出不回插 03，与官方行为一致）
 *   key_offset = nal_type &amp; 7
 *   key        = rbsp[key_offset .. key_offset+16]（4 个小端 uint32）
 *   stride     = 160 + 32 * (key[0] &amp; 3)  →  160 / 192 / 224 / 256
 *   网格       : 从 rbsp 偏移 32 起，每 stride 取 8 字节做 16 轮小端 TEA 解密，
 *                仅当 pos + 16 &lt;= len(rbsp) 时才解密（尾部不足 16 字节保留原样）
 * </pre>
 *
 * <p>算法移植自 LiveTester1.1/core/ysp_web_dec/ysp_tea.py，已通过 518 份 NAL 与
 * 官方 WASM 输出逐字节对拍、15 个真实分片 FFmpeg 解码零错误验证。</p>
 *
 * <p>仅依赖 int/long 位运算与 byte[]，无 API 24+ 特性，可在 Android 4.4 直接运行。</p>
 */
public class YangshipinTsDecrypt {

    private static final String TAG = "YangshipinTsDecrypt";

    private static final int PACKET_SIZE = 188;
    private static final long MASK32 = 0xFFFFFFFFL;
    private static final long DELTA = 0x9E3779B9L;
    private static final int ROUNDS = 16;

    /** 需要解密的 NAL 类型：1 = 非 IDR slice，5 = IDR slice。 */
    private static final int NAL_TYPE_SLICE = 1;
    private static final int NAL_TYPE_IDR = 5;

    /** 加密门槛：原始 NAL 字节数小于该值则视为未加密。 */
    private static final int MIN_ENCRYPTED_NAL_LEN = 129;

    /**
     * 已知明文频道的 cnlid 白名单。
     *
     * <p>算法对明文 NAL 同样会执行 TEA 解密（把它变成伪密文），因此明文频道必须
     * 整频道跳过，否则会造成花屏。来源：逆向报告 §10.5（本地播放器 + FFmpeg
     * 硬解码双重验证）。官方 get_live_info 的 encrypt 字段不可靠（四川卫视
     * encrypt=2 实为明文），故不能用接口字段判定。</p>
     */
    private static final Set<String> PLAINTEXT_CNLIDS = new HashSet<>(Arrays.asList(
            "2013693901",   // CCTV6
            "2022823801",   // 中国教育电视台1频道
            "2024061403",   // 四川卫视
            "2019927003",   // 天津卫视
            "2050898603"    // 新疆卫视
    ));

    /** 跨分片视频 PID 缓存：部分分片从中间开始，PAT/PMT 可能不完整。
     *  按解密器实例保存（一个频道一个代理一个实例），避免切换频道后误用上一频道的 PID。 */
    private volatile Integer mVideoPidCache = null;

    // ============================================================
    // 对外入口
    // ============================================================

    /**
     * 解密一个完整 TS 分片（188 字节对齐的连续包序列）。
     *
     * @param data     原始 TS 分片
     * @param cacheKey 频道标识（cnlid），用于命中明文白名单；可为 null
     * @return 解密后的新字节数组；任一环节失败则返回原数据（原数据全程未被修改）
     */
    public byte[] decrypt(byte[] data, String cacheKey) {
        if (data == null || data.length == 0) {
            return data;
        }
        if (cacheKey != null && PLAINTEXT_CNLIDS.contains(cacheKey)) {
            return data;
        }
        try {
            List<byte[]> packets = splitPackets(data);

            int videoPid;
            try {
                videoPid = findH264Pid(packets);
            } catch (Exception e) {
                Integer cached = mVideoPidCache;
                if (cached == null) throw e;
                videoPid = cached;
            }
            mVideoPidCache = videoPid;

            List<List<Integer>> groups = videoPesGroups(packets, videoPid);
            int decryptedNalCount = 0;

            for (List<Integer> indices : groups) {
                ByteArrayOutputStream pesBuf = new ByteArrayOutputStream();
                for (int i : indices) {
                    byte[] packet = packets.get(i);
                    int off = payloadStart(packet);
                    pesBuf.write(packet, off, packet.length - off);
                }
                byte[] pes = pesBuf.toByteArray();

                if (pes.length < 9 || pes[0] != 0 || pes[1] != 0 || pes[2] != 1
                        || (pes[3] & 0xFF) < 0xE0 || (pes[3] & 0xFF) > 0xEF) {
                    throw new IllegalStateException("Unexpected video PES header");
                }
                if ((pes[6] & 0xC0) != 0x80) {
                    throw new IllegalStateException("Only MPEG-2 style PES headers are supported");
                }
                int headerLength = 9 + (pes[8] & 0xFF);
                if (headerLength >= pes.length) {
                    throw new IllegalStateException("Truncated PES header or empty video access unit");
                }
                int declaredSize = ((pes[4] & 0xFF) << 8) | (pes[5] & 0xFF);
                if (declaredSize != 0 && pes.length != declaredSize + 6) {
                    throw new IllegalStateException("PES size disagrees with assembled TS payload");
                }

                AccessUnitResult au = decryptAccessUnit(pes, headerLength);
                decryptedNalCount += au.decryptedNalCount;

                byte[] header = Arrays.copyOfRange(pes, 0, headerLength);
                if (declaredSize != 0) {
                    int newSize = headerLength + au.body.length - 6;
                    if (newSize > 0xFFFF) {
                        throw new IllegalStateException("PES length overflow");
                    }
                    header[4] = (byte) ((newSize >> 8) & 0xFF);
                    header[5] = (byte) (newSize & 0xFF);
                }

                ByteArrayOutputStream out =
                        new ByteArrayOutputStream(header.length + au.body.length);
                out.write(header, 0, header.length);
                out.write(au.body, 0, au.body.length);
                writePesToOriginalSlots(packets, indices, out.toByteArray());
            }

            if (decryptedNalCount == 0) {
                throw new IllegalStateException("No encrypted slice NAL found");
            }
            normalizeVideoCc(packets, videoPid);
            return joinPackets(packets);
        } catch (Exception e) {
            LogUtil.w(TAG + ": decrypt failed, return raw segment: " + e.getMessage());
            return data;
        }
    }

    /**
     * 修正视频 SPS 的 profile_compatibility 保留位。
     *
     * <p>H.264 规范要求 profile_compatibility 的低 2 位（reserved_zero_2bits）必须为 0。
     * 央视频源 SPS 实测为 {@code 67 64 01 29}（compat=0x01），派生出的 RFC 6381 codec
     * 字符串 {@code avc1.640129} 会被 Chromium 的 MSE addSourceBuffer 直接判为不支持
     * （bufferAddCodecError / NotSupportedError），导致硬解不可用；FFmpeg 软解不校验
     * 该字段，故软解正常。这里仅把保留位清零（avc1.640129 → avc1.640029），
     * 保留位本身无任何语义，对码流无损。</p>
     *
     * @param data 已解密（或本就明文）的完整 TS 分片
     * @return 修正后的新字节数组；无需修正或无法解析时返回原数据
     */
    public static byte[] normalizeSpsCompatibility(byte[] data) {
        if (data == null || data.length == 0 || data.length % PACKET_SIZE != 0) {
            return data;
        }
        List<byte[]> packets;
        int videoPid;
        try {
            packets = splitPackets(data);
            videoPid = findH264Pid(packets);
        } catch (Exception e) {
            return data;
        }
        boolean changed = false;
        for (byte[] packet : packets) {
            if (packetPid(packet) != videoPid) continue;
            int start = payloadStart(packet);
            if (start < 0) continue;
            for (int i = start; i + 7 <= PACKET_SIZE; i++) {
                if (packet[i] == 0 && packet[i + 1] == 0 && packet[i + 2] == 1
                        && packet[i + 3] == 0x67 && (packet[i + 5] & 0x03) != 0) {
                    packet[i + 5] = (byte) (packet[i + 5] & 0xFC);
                    changed = true;
                }
            }
        }
        return changed ? joinPackets(packets) : data;
    }

    // ============================================================
    // TS 分片解析
    // ============================================================

    private static List<byte[]> splitPackets(byte[] data) {
        if (data == null || data.length == 0 || data.length % PACKET_SIZE != 0) {
            throw new IllegalArgumentException(
                    "Input must be a nonempty sequence of 188-byte TS packets");
        }
        int count = data.length / PACKET_SIZE;
        List<byte[]> packets = new ArrayList<>(count + 8);
        for (int i = 0; i < count; i++) {
            byte[] p = Arrays.copyOfRange(data, i * PACKET_SIZE, (i + 1) * PACKET_SIZE);
            if ((p[0] & 0xFF) != 0x47) {
                throw new IllegalStateException("Missing TS sync byte at packet " + i);
            }
            if ((p[1] & 0x80) != 0) {
                throw new IllegalStateException("TS transport_error_indicator at packet " + i);
            }
            payloadStart(p);
            packets.add(p);
        }
        return packets;
    }

    private static byte[] joinPackets(List<byte[]> packets) {
        ByteArrayOutputStream out = new ByteArrayOutputStream(packets.size() * PACKET_SIZE);
        for (byte[] p : packets) out.write(p, 0, p.length);
        return out.toByteArray();
    }

    private static int packetPid(byte[] packet) {
        return ((packet[1] & 0x1F) << 8) | (packet[2] & 0xFF);
    }

    /** 返回 payload 起始偏移；仅 adaptation 的包返回 -1。 */
    private static int payloadStart(byte[] packet) {
        int control = (packet[3] >> 4) & 3;
        if (control == 0) {
            throw new IllegalStateException("Reserved adaptation_field_control=0");
        }
        int end;
        if ((control & 2) != 0) {
            end = 5 + (packet[4] & 0xFF);
            if (end > PACKET_SIZE) {
                throw new IllegalStateException("Adaptation field extends beyond TS packet");
            }
        } else {
            end = 4;
        }
        if ((control & 1) == 0) {
            return -1;
        }
        if (end >= PACKET_SIZE) {
            throw new IllegalStateException(
                    "TS header claims payload but leaves no payload bytes");
        }
        return end;
    }

    // ===================== PSI (PAT/PMT) 解析 =====================

    private static List<byte[]> psiSections(List<byte[]> packets, int pid) {
        List<byte[]> result = new ArrayList<>();
        ByteBuf buffer = new ByteBuf();
        for (byte[] packet : packets) {
            if (packetPid(packet) != pid) continue;
            int offset = payloadStart(packet);
            if (offset < 0) continue;
            byte[] payload = Arrays.copyOfRange(packet, offset, packet.length);
            if ((packet[1] & 0x40) != 0) {
                int pointer = payload[0] & 0xFF;
                if (1 + pointer > payload.length) {
                    throw new IllegalStateException("Invalid PSI pointer field");
                }
                if (buffer.size() > 0) {
                    buffer.append(payload, 1, pointer);
                    consumeSections(result, buffer);
                    if (buffer.size() > 0) {
                        throw new IllegalStateException(
                                "Incomplete PSI section before new section");
                    }
                }
                buffer.clear();
                buffer.append(payload, 1 + pointer, payload.length - 1 - pointer);
            } else if (buffer.size() > 0) {
                buffer.append(payload);
            }
            consumeSections(result, buffer);
        }
        return result;
    }

    private static void consumeSections(List<byte[]> result, ByteBuf buffer) {
        while (buffer.size() > 0) {
            if ((buffer.get(0) & 0xFF) == 0xFF) {
                buffer.clear();
                break;
            }
            if (buffer.size() < 3) break;
            int length = 3 + (((buffer.get(1) & 0x0F) << 8) | (buffer.get(2) & 0xFF));
            if (length < 7 || length > 1024) {
                throw new IllegalStateException("Invalid PSI section length");
            }
            if (buffer.size() < length) break;
            result.add(buffer.copyRange(0, length));
            buffer.deleteFront(length);
        }
    }

    private static int findH264Pid(List<byte[]> packets) {
        Set<Integer> pmtPids = new HashSet<>();
        for (byte[] section : psiSections(packets, 0)) {
            if ((section[0] & 0xFF) != 0 || (section[5] & 0x01) == 0) continue;
            for (int offset = 8; offset < section.length - 4; offset += 4) {
                if (offset + 4 > section.length - 4) {
                    throw new IllegalStateException("Truncated PAT entry");
                }
                int program = ((section[offset] & 0xFF) << 8) | (section[offset + 1] & 0xFF);
                if (program != 0) {
                    pmtPids.add(((section[offset + 2] & 0x1F) << 8) | (section[offset + 3] & 0xFF));
                }
            }
        }
        Set<Integer> videoPids = new HashSet<>();
        List<Integer> sortedPmt = new ArrayList<>(pmtPids);
        Collections.sort(sortedPmt);
        for (int pmtPid : sortedPmt) {
            for (byte[] section : psiSections(packets, pmtPid)) {
                if ((section[0] & 0xFF) != 2 || section.length < 16
                        || (section[5] & 0x01) == 0) continue;
                int offset = 12 + (((section[10] & 0x0F) << 8) | (section[11] & 0xFF));
                while (offset + 5 <= section.length - 4) {
                    int streamType = section[offset] & 0xFF;
                    int pid = ((section[offset + 1] & 0x1F) << 8) | (section[offset + 2] & 0xFF);
                    int infoLen = ((section[offset + 3] & 0x0F) << 8) | (section[offset + 4] & 0xFF);
                    if (offset + 5 + infoLen > section.length - 4) {
                        throw new IllegalStateException("Truncated PMT stream descriptor");
                    }
                    if (streamType == 0x1B) videoPids.add(pid);
                    offset += 5 + infoLen;
                }
            }
        }
        if (videoPids.size() != 1) {
            throw new IllegalStateException("Expected one H.264 PID, found " + videoPids.size());
        }
        return videoPids.iterator().next();
    }

    // ===================== 视频 PES 分组 =====================

    private static List<List<Integer>> videoPesGroups(List<byte[]> packets, int videoPid) {
        List<List<Integer>> groups = new ArrayList<>();
        Integer expectedCc = null;
        for (int index = 0; index < packets.size(); index++) {
            byte[] packet = packets.get(index);
            if (packetPid(packet) != videoPid) continue;
            if ((packet[3] & 0xC0) != 0) {
                throw new IllegalStateException(
                        "Transport-scrambled video is outside this tool's scope");
            }
            int offset = payloadStart(packet);
            if (offset < 0) continue;
            int cc = packet[3] & 0x0F;
            if (expectedCc != null && cc != expectedCc) {
                throw new IllegalStateException("Video continuity counter gap at packet " + index);
            }
            expectedCc = (cc + 1) & 0x0F;
            if ((packet[1] & 0x40) != 0) {
                groups.add(new ArrayList<Integer>());
            }
            if (groups.isEmpty()) {
                throw new IllegalStateException("Input starts in the middle of a video PES");
            }
            groups.get(groups.size() - 1).add(index);
        }
        if (groups.isEmpty()) {
            throw new IllegalStateException("No video PES found on PID " + videoPid);
        }
        return groups;
    }

    // ===================== 访问单元（PES body）解密 =====================

    /** 单个 PES body 的解密结果。 */
    private static final class AccessUnitResult {
        byte[] body;
        int decryptedNalCount;
    }

    /**
     * 解密一个 PES 的 video body（Annex-B 起始码流）。
     *
     * <p>按起始码切分 NAL，对 slice 类型（1/5）的 NAL 调用 {@link #decryptNal}，
     * 其余 NAL 原样保留；尾部 0x00 填充保持不动（不属于 NAL 内容）。</p>
     */
    private static AccessUnitResult decryptAccessUnit(byte[] pes, int headerLength) {
        byte[] body = Arrays.copyOfRange(pes, headerLength, pes.length);
        AccessUnitResult result = new AccessUnitResult();
        List<int[]> starts = findStartCodes(body);
        if (starts.isEmpty()) {
            result.body = body;
            result.decryptedNalCount = 0;
            return result;
        }

        ByteArrayOutputStream output = new ByteArrayOutputStream(body.length);
        output.write(body, 0, starts.get(0)[0]);
        for (int index = 0; index < starts.size(); index++) {
            int[] start = starts.get(index);
            int end = (index + 1 < starts.size()) ? starts.get(index + 1)[0] : body.length;
            byte[] raw = Arrays.copyOfRange(body, start[1], end);

            int nalLen = raw.length;
            while (nalLen > 0 && raw[nalLen - 1] == 0) nalLen--;
            int nalType = nalLen > 0 ? (raw[0] & 0x1F) : -1;

            output.write(body, start[0], start[1] - start[0]);

            byte[] head = Arrays.copyOfRange(raw, 0, nalLen);
            byte[] decrypted;
            if ((nalType == NAL_TYPE_SLICE || nalType == NAL_TYPE_IDR) && nalLen > 0) {
                decrypted = decryptNal(head);
                if (!Arrays.equals(decrypted, head)) {
                    result.decryptedNalCount++;
                }
            } else {
                decrypted = head;
            }
            output.write(decrypted, 0, decrypted.length);
            output.write(raw, nalLen, raw.length - nalLen);
        }
        result.body = output.toByteArray();
        return result;
    }

    // ===================== 稀疏 TEA 解密内核 =====================

    /**
     * 解密单个 NAL（Annex-B 裸 NAL：不含起始码、已去掉尾部 0x00 填充）。
     *
     * <p>若无需解密（长度门槛未过），返回入参本身。</p>
     */
    private static byte[] decryptNal(byte[] nal) {
        if (nal.length < MIN_ENCRYPTED_NAL_LEN) {
            return nal;
        }
        byte[] rbsp = stripEpb(nal);
        if (rbsp.length == 0) {
            return nal;
        }
        int nalType = rbsp[0] & 0x1F;
        int keyOffset = nalType & 7;
        if (keyOffset + 16 > rbsp.length) {
            return nal;
        }
        int k0 = le32(rbsp, keyOffset);
        int k1 = le32(rbsp, keyOffset + 4);
        int k2 = le32(rbsp, keyOffset + 8);
        int k3 = le32(rbsp, keyOffset + 12);
        int stride = 160 + 32 * (k0 & 3);

        int pos = 32;
        int n = rbsp.length;
        while (pos + 16 <= n) {
            tea16InPlace(rbsp, pos, k0, k1, k2, k3);
            pos += stride;
        }
        return rbsp;
    }

    /**
     * H.264 去防竞争字节：所有 {@code 00 00 03 → 00 00}（无条件，与官方行为一致）。
     */
    private static byte[] stripEpb(byte[] data) {
        int n = data.length;
        ByteArrayOutputStream out = new ByteArrayOutputStream(n);
        int i = 0;
        while (i < n) {
            if (i + 2 < n && data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 3) {
                out.write(0);
                out.write(0);
                i += 3;
            } else {
                out.write(data[i]);
                i++;
            }
        }
        return out.toByteArray();
    }

    private static List<int[]> findStartCodes(byte[] es) {
        List<int[]> starts = new ArrayList<>();
        int i = 0;
        while (i < es.length) {
            if (i + 3 < es.length && es[i] == 0 && es[i + 1] == 0
                    && es[i + 2] == 0 && es[i + 3] == 1) {
                starts.add(new int[]{i, i + 4});
                i += 4;
                continue;
            }
            if (i + 2 < es.length && es[i] == 0 && es[i + 1] == 0 && es[i + 2] == 1) {
                starts.add(new int[]{i, i + 3});
                i += 3;
                continue;
            }
            i++;
        }
        return starts;
    }

    /** 对 buf[pos..pos+8) 就地做 16 轮小端 TEA 解密。 */
    private static void tea16InPlace(byte[] buf, int pos, int k0, int k1, int k2, int k3) {
        long left = (le32(buf, pos)) & MASK32;
        long right = (le32(buf, pos + 4)) & MASK32;
        long kk0 = k0 & MASK32;
        long kk1 = k1 & MASK32;
        long kk2 = k2 & MASK32;
        long kk3 = k3 & MASK32;
        long total = (DELTA * ROUNDS) & MASK32;
        for (int i = 0; i < ROUNDS; i++) {
            right = (right - ((((left << 4) + kk2) ^ (left + total)
                    ^ ((left >> 5) + kk3)) & MASK32)) & MASK32;
            left = (left - ((((right << 4) + kk0) ^ (right + total)
                    ^ ((right >> 5) + kk1)) & MASK32)) & MASK32;
            total = (total - DELTA) & MASK32;
        }
        putLe32(buf, pos, (int) left);
        putLe32(buf, pos + 4, (int) right);
    }

    private static int le32(byte[] b, int off) {
        return (b[off] & 0xFF) | ((b[off + 1] & 0xFF) << 8)
                | ((b[off + 2] & 0xFF) << 16) | ((b[off + 3] & 0xFF) << 24);
    }

    private static void putLe32(byte[] b, int off, int v) {
        b[off] = (byte) v;
        b[off + 1] = (byte) (v >>> 8);
        b[off + 2] = (byte) (v >>> 16);
        b[off + 3] = (byte) (v >>> 24);
    }

    // ===================== 回写 + 连续性计数修正 =====================

    /**
     * 把解密后的 PES 数据按原分片的包槽位重新写入。
     *
     * <p>去 EPB 只会让 PES 变短（{@code 00 00 03 → 00 00}），因此数据总能装进原槽位，
     * 剩余空间用 adaptation field 补齐，包序与包数完全不变。</p>
     */
    private static void writePesToOriginalSlots(List<byte[]> packets, List<Integer> indices,
                                                byte[] data) {
        int cursor = 0;
        for (int index : indices) {
            byte[] packet = packets.get(index);
            int offset = payloadStart(packet);
            int take = Math.min(PACKET_SIZE - offset, data.length - cursor);
            if (take == PACKET_SIZE - offset) {
                System.arraycopy(data, cursor, packet, offset, take);
            } else {
                int adaptationLength = 183 - take;
                byte[] oldAdaptation = null;
                if ((packet[3] & 0x20) != 0) {
                    oldAdaptation = Arrays.copyOfRange(packet, 5, offset);
                }
                ByteArrayOutputStream adaptation = new ByteArrayOutputStream(adaptationLength);
                if (adaptationLength > 0) {
                    if (oldAdaptation != null && oldAdaptation.length > 0) {
                        adaptation.write(oldAdaptation, 0,
                                Math.min(oldAdaptation.length, adaptationLength));
                    } else {
                        adaptation.write(0);
                    }
                    while (adaptation.size() < adaptationLength) adaptation.write(0xFF);
                }
                byte[] header = Arrays.copyOfRange(packet, 0, 4);
                header[3] = (byte) ((header[3] & 0xCF) | (take > 0 ? 0x30 : 0x20));
                if (take == 0) header[1] = (byte) (header[1] & 0xBF);
                ByteArrayOutputStream np = new ByteArrayOutputStream(PACKET_SIZE);
                np.write(header, 0, header.length);
                np.write(adaptationLength);
                byte[] adb = adaptation.toByteArray();
                np.write(adb, 0, adb.length);
                np.write(data, cursor, take);
                packet = np.toByteArray();
            }
            if (packet.length != PACKET_SIZE) {
                throw new IllegalStateException("Internal TS repacketization length error");
            }
            packets.set(index, packet);
            cursor += take;
        }
        if (cursor != data.length) {
            throw new IllegalStateException("PES payload exceeds original TS slots");
        }
    }

    private static void normalizeVideoCc(List<byte[]> packets, int videoPid) {
        Integer nextCc = null;
        for (byte[] packet : packets) {
            if (packetPid(packet) != videoPid) continue;
            if (nextCc == null
                    || (((packet[3] & 0x20) != 0) && packet[4] != 0
                    && (packet[5] & 0x80) != 0)) {
                nextCc = packet[3] & 0x0F;
            }
            if (payloadStart(packet) >= 0) {
                packet[3] = (byte) ((packet[3] & 0xF0) | nextCc);
                nextCc = (nextCc + 1) & 0x0F;
            } else {
                packet[3] = (byte) ((packet[3] & 0xF0) | ((nextCc - 1) & 0x0F));
            }
        }
    }

    // ===================== 轻量可变字节缓冲 =====================

    private static final class ByteBuf {
        private byte[] mData = new byte[16];
        private int mSize = 0;

        void append(byte[] src) {
            append(src, 0, src.length);
        }

        void append(byte[] src, int off, int len) {
            ensure(mSize + len);
            System.arraycopy(src, off, mData, mSize, len);
            mSize += len;
        }

        void ensure(int cap) {
            if (cap > mData.length) {
                byte[] next = new byte[Math.max(cap, mData.length * 2)];
                System.arraycopy(mData, 0, next, 0, mSize);
                mData = next;
            }
        }

        void deleteFront(int n) {
            System.arraycopy(mData, n, mData, 0, mSize - n);
            mSize -= n;
        }

        byte get(int i) {
            return mData[i];
        }

        int size() {
            return mSize;
        }

        void clear() {
            mSize = 0;
        }

        byte[] copyRange(int from, int len) {
            return Arrays.copyOfRange(mData, from, from + len);
        }
    }
}