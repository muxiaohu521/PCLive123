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
 * 央视网 CDRM 线路 TS 分片「稀疏 TEA」解密器。
 *
 * 央视网 CDRM（dh5.cntv / liveplay.myqcloud.com 等）线路的视频 H.264 NAL 采用
 * 稀疏 TEA 加密：仅在 slice NAL（类型 1/5）内每 80 字节加密 8 字节（起点 NAL 偏移 32），
 * 16 轮 TEA（小端字序），密钥取自该 NAL 内 data[16:32] 的 16 字节。
 * 音频轨（AAC）与 PSI/PES 封装均为明文。普通播放器无法解码该加密视频（有声音、花屏）。
 *
 * 算法移植自 LiveTester1.1/core/cctv_proxy.py（已通过 FFmpeg 严格解码验证）。
 */
public class CctvTsDecrypt {

    private static final String TAG = "CctvTsDecrypt";

    private static final int PACKET_SIZE = 188;
    private static final long MASK32 = 0xFFFFFFFFL;
    private static final long DELTA = 0x9E3779B9L;
    private static final int ROUNDS = 16;

    /** 跨分片缓存：个别分片可能从中间开始（无 PAT/PMT / 无 SPS），复用上次状态。 */
    private static volatile Integer sVideoPidCache = null;
    private static volatile Integer sModeCache = null;

    /** 单分片解密过程中的运行态。 */
    private static final class State {
        Integer mode = null;
        int audCount = 0;
        int decryptedSlices = 0;
    }

    /**
     * 解密一个完整 TS 分片（188 字节对齐的连续包序列）。
     * 返回解密后的新字节数组；任一环节失败则返回原数据（原数据全程未被修改）。
     */
    public byte[] decrypt(byte[] data) {
        try {
            byte[][] packets = splitPackets(data);

            int videoPid;
            try {
                videoPid = findH264Pid(packets);
            } catch (Exception e) {
                Integer cached = sVideoPidCache;
                if (cached == null) throw e;
                videoPid = cached;
            }
            sVideoPidCache = videoPid;

            List<List<Integer>> groups = videoPesGroups(packets, videoPid);
            State state = new State();

            for (List<Integer> indices : groups) {
                ByteArrayOutputStream pesBuf = new ByteArrayOutputStream();
                for (int i : indices) {
                    int off = payloadStart(packets[i]);
                    pesBuf.write(packets[i], off, packets[i].length - off);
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

                byte[] body = decryptAccessUnit(
                        Arrays.copyOfRange(pes, headerLength, pes.length), state);

                byte[] header = Arrays.copyOfRange(pes, 0, headerLength);
                if (declaredSize != 0) {
                    int newSize = headerLength + body.length - 6;
                    if (newSize > 0xFFFF) {
                        throw new IllegalStateException("PES length overflow");
                    }
                    header[4] = (byte) ((newSize >> 8) & 0xFF);
                    header[5] = (byte) (newSize & 0xFF);
                }

                ByteArrayOutputStream out = new ByteArrayOutputStream(header.length + body.length);
                out.write(header, 0, header.length);
                out.write(body, 0, body.length);
                writePesToOriginalSlots(packets, indices, out.toByteArray());
            }

            if (state.mode != null) {
                sModeCache = state.mode;
            }
            if (state.decryptedSlices == 0) {
                throw new IllegalStateException("No mode-1 encrypted slices were processed");
            }
            normalizeVideoCc(packets, videoPid);
            return joinPackets(packets);
        } catch (Exception e) {
            LogUtil.w(TAG + ": decrypt failed, return raw segment: " + e.getMessage());
            return data;
        }
    }

    // ===================== TS 分片切分 =====================

    private static byte[][] splitPackets(byte[] data) {
        if (data == null || data.length == 0 || data.length % PACKET_SIZE != 0) {
            throw new IllegalArgumentException("Input must be a nonempty sequence of 188-byte TS packets");
        }
        int count = data.length / PACKET_SIZE;
        byte[][] packets = new byte[count][];
        for (int i = 0; i < count; i++) {
            byte[] p = Arrays.copyOfRange(data, i * PACKET_SIZE, (i + 1) * PACKET_SIZE);
            if ((p[0] & 0xFF) != 0x47) {
                throw new IllegalStateException("Missing TS sync byte at packet " + i);
            }
            if ((p[1] & 0x80) != 0) {
                throw new IllegalStateException("TS transport_error_indicator at packet " + i);
            }
            payloadStart(p);
            packets[i] = p;
        }
        return packets;
    }

    private static byte[] joinPackets(byte[][] packets) {
        ByteArrayOutputStream out = new ByteArrayOutputStream(packets.length * PACKET_SIZE);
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
            throw new IllegalStateException("TS header claims payload but leaves no payload bytes");
        }
        return end;
    }

    // ===================== PSI (PAT/PMT) 解析 =====================

    private static List<byte[]> psiSections(byte[][] packets, int pid) {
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
                        throw new IllegalStateException("Incomplete PSI section before new section");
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

    private static int findH264Pid(byte[][] packets) {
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
                if ((section[0] & 0xFF) != 2 || section.length < 16 || (section[5] & 0x01) == 0) continue;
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

    private static List<List<Integer>> videoPesGroups(byte[][] packets, int videoPid) {
        List<List<Integer>> groups = new ArrayList<>();
        Integer expectedCc = null;
        for (int index = 0; index < packets.length; index++) {
            byte[] packet = packets[index];
            if (packetPid(packet) != videoPid) continue;
            if ((packet[3] & 0xC0) != 0) {
                throw new IllegalStateException("Transport-scrambled video is outside this tool's scope");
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

    // ===================== 稀疏 TEA 解密 =====================

    private static byte[] decryptAccessUnit(byte[] es, State state) {
        List<int[]> starts = findStartCodes(es);
        if (starts.isEmpty() || starts.get(0)[0] != 0) {
            throw new IllegalStateException("PES payload does not start with Annex B video");
        }
        if (starts.get(0)[1] >= es.length || (es[starts.get(0)[1]] & 0x1F) != 9) {
            throw new IllegalStateException("This tool expects each video PES to begin with an AUD (NAL type 9)");
        }
        ByteArrayOutputStream output = new ByteArrayOutputStream(es.length);
        output.write(es, 0, starts.get(0)[0]);
        for (int index = 0; index < starts.size(); index++) {
            int[] start = starts.get(index);
            int end = (index + 1 < starts.size()) ? starts.get(index + 1)[0] : es.length;
            byte[] raw = Arrays.copyOfRange(es, start[1], end);
            int nalLen = raw.length;
            while (nalLen > 0 && raw[nalLen - 1] == 0) nalLen--;
            if (nalLen > 0 && (raw[0] & 0x1F) == 9) {
                state.audCount++;
            }
            output.write(es, start[0], start[1] - start[0]);
            byte[] decryptedNal = decryptNal(Arrays.copyOfRange(raw, 0, nalLen), state);
            output.write(decryptedNal, 0, decryptedNal.length);
            output.write(raw, nalLen, raw.length - nalLen);
        }
        if (state.audCount != 1) {
            throw new IllegalStateException("Expected one complete access unit per video PES");
        }
        state.audCount = 0;
        return output.toByteArray();
    }

    private static byte[] decryptNal(byte[] nal, State state) {
        if (nal.length == 0) {
            throw new IllegalStateException("Empty NAL");
        }
        int nalType = nal[0] & 0x1F;
        if (nalType == 7) {
            if (nal.length < 4) {
                throw new IllegalStateException("Truncated SPS");
            }
            state.mode = nal[2] & 0x03;
            // 央视网把 SPS 第 3 字节（constraint_set/reserved）低 2 位用作加密模式标记，未按
            // H.264 标准置 0。该字节会被 hls.js 直接拼进 codec 字符串（如 avc1.640128），
            // 非法 reserved 位导致 Chromium MSE 在 addSourceBuffer 阶段拒绝，硬解无法协商。
            // 读取模式后清零低 2 位，输出标准 SPS（avc1.640028），软解/硬解均可正常播放。
            nal[2] &= 0xFC;
            return nal;
        }
        if ((nalType != 1 && nalType != 5) || nal.length < 129) {
            return nal;
        }
        Integer mode = state.mode != null ? state.mode : sModeCache;
        if (mode == null) mode = 1; // 央视网当前实际仅使用 mode 1
        if (mode != 1) {
            throw new IllegalStateException("Unsupported SPS encryption mode " + mode);
        }
        byte[] data = removeOuterEscape(nal);
        if (data.length < 40) {
            throw new IllegalStateException("Slice became too short after outer unescaping");
        }
        int[] key = new int[]{le32(data, 16), le32(data, 20), le32(data, 24), le32(data, 28)};
        for (int offset = 32; offset < data.length - 7; offset += 80) {
            long left = le32(data, offset) & 0xFFFFFFFFL;
            long right = le32(data, offset + 4) & 0xFFFFFFFFL;
            long[] dec = tea16Decrypt(left, right, key);
            putLe32(data, offset, (int) dec[0]);
            putLe32(data, offset + 4, (int) dec[1]);
        }
        state.decryptedSlices++;
        return data;
    }

    private static List<int[]> findStartCodes(byte[] es) {
        List<int[]> starts = new ArrayList<>();
        int i = 0;
        while (i < es.length) {
            if (i + 3 < es.length && es[i] == 0 && es[i + 1] == 0 && es[i + 2] == 0 && es[i + 3] == 1) {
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

    private static byte[] removeOuterEscape(byte[] nal) {
        ByteArrayOutputStream out = new ByteArrayOutputStream(nal.length);
        int i = 0;
        while (i < nal.length) {
            if (i + 3 < nal.length && nal[i] == 0 && nal[i + 1] == 0 && nal[i + 2] == 3
                    && (nal[i + 3] & 0xFF) <= 3) {
                out.write(0);
                out.write(0);
                i += 3;
            } else {
                out.write(nal[i]);
                i++;
            }
        }
        return out.toByteArray();
    }

    private static long[] tea16Decrypt(long left, long right, int[] key) {
        long total = (DELTA * ROUNDS) & MASK32;
        long k0 = key[0] & 0xFFFFFFFFL;
        long k1 = key[1] & 0xFFFFFFFFL;
        long k2 = key[2] & 0xFFFFFFFFL;
        long k3 = key[3] & 0xFFFFFFFFL;
        for (int i = 0; i < ROUNDS; i++) {
            right = (right - ((((left << 4) + k2) ^ (left + total) ^ ((left >> 5) + k3)) & MASK32)) & MASK32;
            left = (left - ((((right << 4) + k0) ^ (right + total) ^ ((right >> 5) + k1)) & MASK32)) & MASK32;
            total = (total - DELTA) & MASK32;
        }
        return new long[]{left, right};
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

    private static void writePesToOriginalSlots(byte[][] packets, List<Integer> indices, byte[] data) {
        int cursor = 0;
        for (int index : indices) {
            byte[] packet = packets[index];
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
                        adaptation.write(oldAdaptation, 0, oldAdaptation.length);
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
            packets[index] = packet;
            cursor += take;
        }
        if (cursor != data.length) {
            throw new IllegalStateException("Decrypted PES does not fit original packet slots");
        }
    }

    private static void normalizeVideoCc(byte[][] packets, int videoPid) {
        Integer nextCc = null;
        for (byte[] packet : packets) {
            if (packetPid(packet) != videoPid) continue;
            if (nextCc == null
                    || (((packet[3] & 0x20) != 0) && packet[4] != 0 && (packet[5] & 0x80) != 0)) {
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

        void clear() {
            mSize = 0;
        }

        int get(int i) {
            return mData[i];
        }

        int size() {
            return mSize;
        }

        byte[] copyRange(int off, int len) {
            return Arrays.copyOfRange(mData, off, off + len);
        }
    }
}