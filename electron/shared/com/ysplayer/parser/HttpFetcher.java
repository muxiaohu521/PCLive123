package com.ysplayer.parser;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.Socket;
import java.net.URL;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.zip.GZIPInputStream;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

public final class HttpFetcher {

    private static final int CONNECT_TIMEOUT = 10000;
    private static final int READ_TIMEOUT = 15000;
    private static final int MAX_REDIRECTS = 5;

    private static volatile SSLSocketFactory sTlsFactory;

    private HttpFetcher() {
    }

    /**
     * 安卓 4.4（API 19）默认只启用 TLSv1（TLS1.1/1.2 自 API 21 起才默认启用），
     * 而央视频 / 央视 CDN 仅接受 TLS1.2+，故在 socket 建立后补开 TLSv1.2。
     * 仅在「协议受支持但未启用」时补开，不额外开启 TLSv1.0/1.1，避免桌面端 ClientHello 指纹偏离浏览器。
     */
    static Socket enableTls12(Socket socket) {
        if (!(socket instanceof SSLSocket)) return socket;
        SSLSocket ssl = (SSLSocket) socket;
        try {
            String[] enabled = ssl.getEnabledProtocols();
            for (String p : enabled) {
                if ("TLSv1.2".equals(p)) return socket;
            }
            List<String> supported = Arrays.asList(ssl.getSupportedProtocols());
            if (!supported.contains("TLSv1.2")) return socket;
            List<String> merged = new ArrayList<>(Arrays.asList(enabled));
            merged.add("TLSv1.2");
            ssl.setEnabledProtocols(merged.toArray(new String[0]));
        } catch (Exception ignored) {
        }
        return socket;
    }

    /** 包装平台默认 SSLSocketFactory，使 HttpsURLConnection 建立的连接自动补开 TLSv1.2。 */
    static SSLSocketFactory tlsSocketFactory() {
        SSLSocketFactory f = sTlsFactory;
        if (f == null) {
            synchronized (HttpFetcher.class) {
                f = sTlsFactory;
                if (f == null) {
                    f = new TlsSocketFactory((SSLSocketFactory) SSLSocketFactory.getDefault());
                    sTlsFactory = f;
                }
            }
        }
        return f;
    }

    private static final class TlsSocketFactory extends SSLSocketFactory {

        private final SSLSocketFactory mBase;

        TlsSocketFactory(SSLSocketFactory base) {
            this.mBase = base;
        }

        @Override
        public String[] getDefaultCipherSuites() {
            return mBase.getDefaultCipherSuites();
        }

        @Override
        public String[] getSupportedCipherSuites() {
            return mBase.getSupportedCipherSuites();
        }

        @Override
        public Socket createSocket() throws IOException {
            return enableTls12(mBase.createSocket());
        }

        @Override
        public Socket createSocket(Socket s, String host, int port, boolean autoClose)
                throws IOException {
            return enableTls12(mBase.createSocket(s, host, port, autoClose));
        }

        @Override
        public Socket createSocket(String host, int port) throws IOException {
            return enableTls12(mBase.createSocket(host, port));
        }

        @Override
        public Socket createSocket(String host, int port, InetAddress localHost, int localPort)
                throws IOException {
            return enableTls12(mBase.createSocket(host, port, localHost, localPort));
        }

        @Override
        public Socket createSocket(InetAddress host, int port) throws IOException {
            return enableTls12(mBase.createSocket(host, port));
        }

        @Override
        public Socket createSocket(InetAddress address, int port,
                InetAddress localAddress, int localPort) throws IOException {
            return enableTls12(mBase.createSocket(address, port, localAddress, localPort));
        }
    }

    public static Response get(String url) throws IOException {
        return get(url, null);
    }

    public static Response get(String url, Map<String, String> headers) throws IOException {
        return request(url, "GET", headers, null);
    }

    /** 指定连接/读取超时（毫秒）的 GET：供短超时场景避免单请求长时间占用解析线程。 */
    public static Response get(String url, Map<String, String> headers,
            int connectTimeoutMs, int readTimeoutMs) throws IOException {
        return request(url, "GET", headers, null, connectTimeoutMs, readTimeoutMs);
    }

    public static Response post(String url, Map<String, String> headers, byte[] body) throws IOException {
        return request(url, "POST", headers, body);
    }

    public static Response options(String url, Map<String, String> headers) throws IOException {
        return request(url, "OPTIONS", headers, null);
    }

    private static Response request(String url, String method,
            Map<String, String> headers, byte[] body) throws IOException {
        return request(url, method, headers, body, CONNECT_TIMEOUT, READ_TIMEOUT);
    }

    private static Response request(String url, String method,
            Map<String, String> headers, byte[] body,
            int connectTimeoutMs, int readTimeoutMs) throws IOException {
        HttpURLConnection conn = null;
        int redirects = 0;

        while (redirects <= MAX_REDIRECTS) {
            URL u = new URL(url);
            conn = (HttpURLConnection) u.openConnection();
            if (conn instanceof HttpsURLConnection) {
                ((HttpsURLConnection) conn).setSSLSocketFactory(tlsSocketFactory());
            }
            conn.setConnectTimeout(connectTimeoutMs);
            conn.setReadTimeout(readTimeoutMs);
            conn.setRequestMethod(method);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestProperty("Accept-Encoding", "gzip");
            conn.setRequestProperty("Accept",
                    "text/html,application/xhtml+xml,application/json,application/xml;q=0.9,*/*;q=0.8");
            conn.setRequestProperty("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8");
            conn.setRequestProperty("Cache-Control", "no-cache, no-store");
            conn.setRequestProperty("Pragma", "no-cache");

            if (headers != null) {
                for (Map.Entry<String, String> e : headers.entrySet()) {
                    conn.setRequestProperty(e.getKey(), e.getValue());
                }
            }

            if (body != null) {
                conn.setDoOutput(true);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(body);
                    os.flush();
                }
            }

            int code = conn.getResponseCode();
            if (code == HttpURLConnection.HTTP_MOVED_PERM
                    || code == HttpURLConnection.HTTP_MOVED_TEMP
                    || code == HttpURLConnection.HTTP_SEE_OTHER
                    || code == 307 || code == 308) {
                String location = conn.getHeaderField("Location");
                if (location == null || location.isEmpty()) {
                    throw new IOException("Redirect without Location header");
                }
                if (!location.startsWith("http")) {
                    URL base = new URL(url);
                    location = new URL(base, location).toString();
                }
                url = location;
                redirects++;
                conn.disconnect();
                continue;
            }

            int respCode = conn.getResponseCode();
            Map<String, String> respHeaders = new HashMap<>();
            Map<String, java.util.List<String>> allHeaders = new HashMap<>();
            for (Map.Entry<String, List<String>> e : conn.getHeaderFields().entrySet()) {
                String key = e.getKey();
                java.util.List<String> vals = e.getValue();
                if (key != null && vals != null && !vals.isEmpty()) {
                    respHeaders.put(key, vals.get(0));
                    allHeaders.put(key, vals);
                }
            }

            byte[] data;
            String contentType = conn.getContentType();
            String contentEncoding = conn.getContentEncoding();

            if (respCode >= 200 && respCode < 300) {
                InputStream is = conn.getInputStream();
                if ("gzip".equalsIgnoreCase(contentEncoding)) {
                    is = new GZIPInputStream(is);
                }
                data = readAll(is);
            } else {
                InputStream es = conn.getErrorStream();
                if (es == null) {
                    data = new byte[0];
                } else {
                    if ("gzip".equalsIgnoreCase(contentEncoding)) {
                        es = new GZIPInputStream(es);
                    }
                    data = readAll(es);
                }
            }

            // 浏览器标准：响应体已完整读完，不主动 disconnect，让连接回到 keep-alive
            // 池供后续同 host 请求复用（旧实现每次 disconnect 等于每次重新握手）。
            return new Response(respCode, data, respHeaders, allHeaders, contentType, url);
        }

        throw new IOException("Too many redirects: " + url);
    }

    private static byte[] readAll(InputStream is) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream(8192);
        byte[] buf = new byte[4096];
        int n;
        while ((n = is.read(buf)) != -1) {
            bos.write(buf, 0, n);
        }
        is.close();
        return bos.toByteArray();
    }

    public static class Response {
        public final int code;
        public final byte[] body;
        public final Map<String, String> headers;
        public final Map<String, java.util.List<String>> allHeaders;
        public final String contentType;
        public final String finalUrl;

        Response(int code, byte[] body, Map<String, String> headers,
                Map<String, java.util.List<String>> allHeaders,
                String contentType, String finalUrl) {
            this.code = code;
            this.body = body;
            this.headers = headers;
            this.allHeaders = allHeaders;
            this.contentType = contentType;
            this.finalUrl = finalUrl;
        }

        public String bodyAsString() {
            if (body == null || body.length == 0) return "";
            String ct = contentType;
            String charset = "UTF-8";
            if (ct != null) {
                int idx = ct.indexOf("charset=");
                if (idx >= 0) {
                    charset = ct.substring(idx + 8).trim();
                    int semi = charset.indexOf(';');
                    if (semi >= 0) charset = charset.substring(0, semi).trim();
                }
            }
            try {
                return new String(body, charset);
            } catch (Exception e) {
                return new String(body);
            }
        }
    }
}