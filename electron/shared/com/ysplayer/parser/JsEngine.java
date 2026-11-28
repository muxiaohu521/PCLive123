package com.ysplayer.parser;

/**
 * 轻量 JS 执行后端（对齐 PCLive1.5 js-engine 的 call(jsCode, fnName, args) 契约）。
 *
 * 仅用于个别站点动态下发的签名函数（如斗鱼 crptext 中的 ub98484234）。
 * 本类本身不依赖任何 JS 引擎实现，实际执行委托给 {@link Platform#evalJsFunction}：
 * 安卓端由 AndroidPlatform 用 Rhino 解释执行，桌面端由 DesktopPlatform 调用 Node 执行，
 * 无任何 Node/Electron/WebView 专属 API 依赖，兼容安卓 5 运行环境。
 */
public final class JsEngine {

    private JsEngine() {
    }

    /**
     * 在给定 JS 源码中执行函数并返回其字符串结果。
     *
     * @param jsCode 完整 JS 源码（包含目标函数定义）
     * @param fnName 目标函数名
     * @param args   参数列表
     * @return 函数返回值的字符串表示；失败返回 null
     */
    public static String callFunction(String jsCode, String fnName, Object[] args) {
        if (jsCode == null || fnName == null) return null;
        String[] strArgs = new String[args == null ? 0 : args.length];
        for (int i = 0; i < strArgs.length; i++) {
            Object a = args[i];
            strArgs[i] = a == null ? "" : String.valueOf(a);
        }
        return Platforms.get().evalJsFunction(jsCode, fnName, strArgs);
    }
}