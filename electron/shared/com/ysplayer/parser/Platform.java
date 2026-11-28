package com.ysplayer.parser;

import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * 平台抽象层 —— 屏蔽安卓运行时与桌面 JVM 的差异。
 *
 * 共享模块（全部站点 Parser 及基础设施）只依赖本接口，绝不直接引用
 * android.* 专属 API。安卓端在进程启动时通过 {@link Platforms#set(Platform)}
 * 注入 AndroidPlatform；桌面端使用默认的 DesktopPlatform。
 *
 * 覆盖的差异点：
 *   1. 日志输出（android.util.Log vs 标准输出/文件）
 *   2. 设备信息（android.os.Build vs 桌面固定值）
 *   3. SSL/TLS 与 SNI（SSLCertificateSocketFactory vs 标准 SSLSocketFactory）
 *   4. JS 执行引擎（Rhino vs 桌面 Node）
 */
public interface Platform {

    // 日志级别（与 android.util.Log 对齐，但常量自包含，不依赖安卓）
    int LOG_VERBOSE = 0;
    int LOG_DEBUG = 1;
    int LOG_INFO = 2;
    int LOG_WARN = 3;
    int LOG_ERROR = 4;

    /** 输出一条日志。 */
    void log(int priority, String tag, String message, Throwable t);

    /** 日志总开关（对应安卓 BuildConfig.LOG_ENABLED）。 */
    boolean logEnabled();

    /** 日志文件目录（安卓为 /sdcard/YSPlayerLogs，桌面为临时目录）。 */
    String logDirectory();

    /** 当前进程 PID，用于日志文件名去重。 */
    int pid();

    // ================= 设备信息 =================

    String deviceModel();

    String deviceBrand();

    String deviceManufacturer();

    /** 等价于 Build.VERSION.SDK_INT，桌面 JVM 恒返回 >= 24。 */
    int sdkInt();

    // ================= SSL / SNI =================

    /** 返回可用的 SSLSocketFactory。 */
    SSLSocketFactory sslSocketFactory();

    /** 为指定 SSLSocket 设置 SNI 主机名（安卓 5 走反射降级）。 */
    void setSni(SSLSocket socket, String host);

    /**
     * 返回浏览器指纹网络桥接。桌面端返回 Node browserless 栈桥接（用于广东台等
     * 强校验 TLS 指纹的站点）；安卓端原生 Conscrypt 栈即浏览器指纹，返回 null，
     * 调用方回退到原生 HttpFetcher。
     */
    default BrowserNet browserNet() { return null; }

    // ================= JS 执行 =================

    /**
     * 执行一段 JS 源码中的指定函数并返回其字符串结果。
     * 安卓端由 AndroidPlatform 用 Rhino 解释执行；桌面端由 DesktopPlatform 调用 Node 执行；
     * 不支持时返回 null。
     */
    String evalJsFunction(String jsCode, String fnName, String[] args);

    // ================= 持久化 =================

    /**
     * 读取一个键值持久化文本（不存在或读取失败时返回 null）。
     * 用于跨进程重启复用风控敏感状态（如央视频设备身份 androidId/mac），
     * 避免每次冷启动都重新随机生成设备身份触发静态封禁。
     */
    String readPersistedText(String key);

    /** 写入一个键值持久化文本；失败时静默忽略（落盘不成功不影响主流程）。 */
    void writePersistedText(String key, String text);
}