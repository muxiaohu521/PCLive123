package com.ysplayer.parser;

import com.ysplayer.LogUtil;

import java.util.ArrayList;
import java.util.List;

public final class ParserManager {

    private static final String TAG = "ParserManager";
    private static final ParserManager INSTANCE = new ParserManager();

    private final List<ChannelParser> parsers = new ArrayList<>();

    private ParserManager() {
        registerParsers();
    }

    public static ParserManager getInstance() {
        return INSTANCE;
    }

    private void registerParsers() {
        parsers.add(new YangshipinParser());
        parsers.add(new IqiluParser());
        parsers.add(new JstvParser());
        parsers.add(new QtvParser());
        parsers.add(new CztvParser());
        parsers.add(new HebrtvParser());
        parsers.add(new DbwParser());
        parsers.add(new GxtvParser());
        parsers.add(new GzstvParser());
        parsers.add(new GdtvParser());
        parsers.add(new FjtvParser());
        parsers.add(new SnrtvParser());
        parsers.add(new MgtvParser());
        parsers.add(new KankanewsParser());
        parsers.add(new NmtvParser());
        parsers.add(new SxrtvParser());
        parsers.add(new LotustvParser());
        parsers.add(new HkstvParser());
        parsers.add(new HbtvParser());
        parsers.add(new HnntvParser());
        parsers.add(new JxntvParser());
        parsers.add(new BilibiliParser());
        parsers.add(new BilibiliLiveParser());
        parsers.add(new DouyinParser());
        parsers.add(new DouyuParser());
        parsers.add(new HuyaParser());
        parsers.add(new YyParser());
        parsers.add(new ChongqingParser());
        parsers.add(new GansuParser());
        parsers.add(new XizangParser());
        parsers.add(new YunnanParser());
        parsers.add(new CnrRadioParser());
        parsers.add(new CctvParser());
        parsers.add(new GenericParser());

        LogUtil.i(TAG + ": registered " + parsers.size() + " parsers");
    }

    public boolean canParse(String url) {
        return findParser(url) != null;
    }

    public ChannelParser findParser(String url) {
        if (url == null || url.isEmpty()) return null;
        for (ChannelParser parser : parsers) {
            if (parser.canParse(url)) {
                return parser;
            }
        }
        return null;
    }

    public void parse(String url, String userAgent, ChannelParser.ParseCallback callback) {
        ChannelParser parser = findParser(url);
        if (parser == null) {
            LogUtil.w(TAG + ": no parser for: " + url);
            if (callback != null) {
                callback.onError("没有找到适用于该网址的解析器: " + url);
            }
            return;
        }
        LogUtil.i(TAG + ": using parser [" + parser.getName() + "] for: " + url);
        // 央视频已改为「硬编码 BUILTIN_SID 优先，仅当前频道缺失时动态兜底」，不再启动时
        // 全量扫描 capi 频道列表（避免一次拉全部 64 个频道触发上游风控）。
        parser.parse(url, userAgent, callback);
    }

    public void clearAllCaches() {
        for (ChannelParser parser : parsers) {
            try {
                parser.clearCache();
            } catch (Exception e) {
                LogUtil.w(TAG + ": failed to clear cache for " + parser.getName() + ": " + e.getMessage());
            }
        }
        LogUtil.i(TAG + ": all parser caches cleared");
    }

    public List<ChannelParser> getParsers() {
        return new ArrayList<>(parsers);
    }
}