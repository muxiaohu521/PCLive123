package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import java.net.URL;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 官方 HLS「多频道」解析器共享基类。
 *
 * 适用于「一次性拉取频道列表 → 每频道一条官方 HLS → 每条线路一个 LocalHttpProxy」
 * 的广电站点（甘肃 / 西藏 / 云南 / 重庆等）。统一封装：
 * 1) 代理生命周期（切频道/线路先 stopAllProxies 再重建，避免端口/线程/上游连接残留）；
 * 2) 每条线路统一接入被动续签（清单失败 → 重新拉列表换新鲜签名地址）与主动预签；
 * 3) ParseResult / 线路组装。
 *
 * 子类仅需实现 {@link #fetchChannels(String)} 返回频道列表（含官方 HLS），
 * 并可按需覆盖 {@link #proactiveRefreshIntervalMs()} 与 {@link #buildProxyHeaders(String)}。
 */
public abstract class MultiChannelLiveParser extends BaseParser {

    private static final String TAG = "MultiChannelLiveParser";

    private final Map<String, LocalHttpProxy> mProxies = new ConcurrentHashMap<>();

    /** 频道定义：名称 + 官方 HLS 地址。 */
    protected static final class LiveChannel {
        public final String name;
        public final String url;

        public LiveChannel(String name, String url) {
            this.name = name;
            this.url = url;
        }
    }

    /** 站点展示名（用于 ParseResult 标题与错误文案）。 */
    protected abstract String displayName();

    /**
     * 拉取频道列表（返回官方 HLS）。子类实现各站 API 与 URL 校验。
     * 续签时也会复用本方法重拉列表、按频道名匹配换新地址。
     */
    protected abstract List<LiveChannel> fetchChannels(String ua) throws Exception;

    /**
     * 主动预签间隔（毫秒）。<=0 表示 token 长效/静态，仅被动续签。
     * 短效签名站点按「token 有效期 * 0.8」覆盖（提前 20% 刷新）。
     */
    protected long proactiveRefreshIntervalMs() {
        return 0;
    }

    /** 代理拉流/分片请求头，默认仅带 UA，站点按需覆盖（如甘肃需 Origin/Referer）。 */
    protected Map<String, String> buildProxyHeaders(String ua) {
        Map<String, String> h = new HashMap<>();
        h.put("User-Agent", ua);
        return h;
    }

    /**
     * 按频道粒度续签（单个频道换新地址）。默认返回 null（回退到 {@link #fetchChannels(String)}
     * 重拉全列表后按频道名匹配）。个别「每频道独立换签、且重拉全列表成本高/会被限流」的
     * 站点（如重庆，每频道单独调 getLiveUrl）覆盖此方法，仅换签目标频道，避免打爆上游。
     */
    protected String refreshChannelUrl(String name, String ua) {
        return null;
    }

    @Override
    public void clearCache() {
        stopAllProxies();
    }

    private void stopAllProxies() {
        for (String k : new ArrayList<>(mProxies.keySet())) {
            LocalHttpProxy old = mProxies.remove(k);
            if (old != null) {
                old.stop();
            }
        }
    }

    @Override
    public void parse(final String url, final String userAgent, final ParseCallback callback) {
        executeParse(url, userAgent, new Runnable() {
            @Override
            public void run() {
                try {
                    String ua = resolveUa(userAgent);
                    List<LiveChannel> channels = fetchChannels(ua);
                    if (channels.isEmpty()) {
                        callback.onError(displayName() + "：未获取到有效直播地址");
                        return;
                    }
                    Map<String, String> headers = buildProxyHeaders(ua);

                    // 切频道/线路时先清空全部旧代理，再为最新频道列表重建，避免旧代理残留。
                    stopAllProxies();
                    List<LiveChannel> proxied = new ArrayList<>();
                    for (final LiveChannel c : channels) {
                        String local = c.url;
                        try {
                            LocalHttpProxy proxy = createProxy(c, headers, ua);
                            proxy.start();
                            mProxies.put(c.name, proxy);
                            local = proxy.getLocalUrl();
                        } catch (Exception e) {
                            LogUtil.w(TAG + ": proxy failed for " + c.name, e);
                        }
                        proxied.add(new LiveChannel(c.name, local));
                    }
                    callback.onSuccess(buildResult(proxied, headers));
                } catch (Exception e) {
                    LogUtil.e(TAG + ": parse error for " + displayName(), e);
                    callback.onError(displayName() + "：解析失败 " + e.getMessage());
                }
            }
        });
    }

    // 为每条线路创建代理，统一接入被动续签（重新拉列表换新）+ 主动预签（短效站点）。
    private LocalHttpProxy createProxy(final LiveChannel c,
            final Map<String, String> headers, final String ua) throws Exception {
        String cdnHost = new URL(c.url).getHost();
        String m3u8Base = c.url.substring(0, c.url.lastIndexOf('/') + 1);
        final LocalHttpProxy proxy = new LocalHttpProxy(cdnHost, c.url, m3u8Base, headers);

        // 被动续签：清单失败（403/401/超时等 token 过期）→ 换新鲜地址。
        // 优先走「按频道续签」钩子（个别站点专用）；否则重拉列表后按频道名匹配。
        proxy.setManifestUrlRefresher(new LocalHttpProxy.ManifestUrlRefresher() {
            @Override
            public String refreshM3u8Url() {
                try {
                    String perChannel = refreshChannelUrl(c.name, ua);
                    if (perChannel != null && !perChannel.isEmpty()) {
                        return perChannel;
                    }
                } catch (Exception e) {
                    LogUtil.w(TAG + ": per-channel renew " + c.name + " failed: " + e.getMessage());
                }
                try {
                    List<LiveChannel> fresh = fetchChannels(ua);
                    for (LiveChannel f : fresh) {
                        if (f.name.equals(c.name)) {
                            return f.url;
                        }
                    }
                    LogUtil.w(TAG + ": renew " + c.name + " not found in fresh list");
                } catch (Exception e) {
                    LogUtil.e(TAG + ": renew " + c.name + " failed: " + e.getMessage());
                }
                return null;
            }
        });

        long interval = proactiveRefreshIntervalMs();
        if (interval > 0) {
            proxy.setManifestRefreshIntervalMs(interval);
        }
        return proxy;
    }

    protected ParseResult buildResult(List<LiveChannel> channels, Map<String, String> headers) {
        List<ParseResult.QualityOption> options = new ArrayList<>();
        for (LiveChannel c : channels) {
            options.add(new ParseResult.QualityOption(c.url, c.name, 0, 0));
        }
        return new ParseResult(channels.get(0).url, displayName(), "HD", headers, options);
    }
}