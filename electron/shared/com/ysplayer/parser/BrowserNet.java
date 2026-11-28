package com.ysplayer.parser;

import java.util.Map;

/**
 * 浏览器指纹网络桥接 —— 桌面端通过 Node browserless 栈发 HTTP 请求，
 * 绕过 Java 侧 SunJSSE 的 TLS 指纹被目标 CDN 拦截的问题（如广东台 gdtv）。
 *
 * 安卓端原生 Conscrypt 栈本身即为浏览器指纹，无需桥接，{@link Platform#browserNet()}
 * 返回 null，调用方回退到原生 HttpFetcher。
 */
public interface BrowserNet {

    /**
     * 用浏览器指纹栈发请求。
     *
     * @return 长度为 2 的数组 {@code [statusCode, body]}；网络错误 / 超时 / 桥接失败返回 null。
     */
    String[] request(String method, String url, Map<String, String> headers) throws Exception;

    /**
     * 用浏览器指纹栈做 WebSocket 会话交换（广东台会话节点换发：连接 → 发送 message →
     * 等待服务端返回 status=201 的 wsnode）。
     *
     * @return 会话节点（wsnode）字符串；失败返回 null。
     */
    String wsExchange(String url, Map<String, String> headers, String message) throws Exception;
}