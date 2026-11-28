package com.ysplayer.parser;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

import org.json.JSONObject;

/**
 * 桌面 JVM 平台实现 —— 纯 Java 标准库，无任何安卓依赖。
 *
 * 供 PCLive1.5 桌面端（Electron + 本地解析服务）使用，是共享模块的默认实现。
 */
public final class DesktopPlatform implements Platform {

    private final SSLSocketFactory mSslFactory = createSslFactory();

    private static SSLSocketFactory createSslFactory() {
        try {
            SSLContext ctx = SSLContext.getInstance("TLS");
            ctx.init(null, null, null);
            return ctx.getSocketFactory();
        } catch (Exception e) {
            throw new RuntimeException("DesktopPlatform: init SSL context failed", e);
        }
    }

    @Override
    public void log(int priority, String tag, String message, Throwable t) {
        char c;
        switch (priority) {
            case LOG_DEBUG:
                c = 'D';
                break;
            case LOG_INFO:
                c = 'I';
                break;
            case LOG_WARN:
                c = 'W';
                break;
            case LOG_ERROR:
                c = 'E';
                break;
            default:
                c = 'V';
                break;
        }
        String line = "[" + c + "] " + (tag != null ? tag + " " : "") + (message != null ? message : "");
        if (priority >= LOG_WARN) {
            System.err.println(line);
        } else {
            System.out.println(line);
        }
        if (t != null) {
            t.printStackTrace(System.err);
        }
    }

    @Override
    public boolean logEnabled() {
        return true;
    }

    @Override
    public String logDirectory() {
        return System.getProperty("java.io.tmpdir", ".");
    }

    /** 桌面端持久化目录：用户主目录下的 .ysplayer。 */
    private static File stateDir() {
        String home = System.getProperty("user.home", ".");
        return new File(home, ".ysplayer");
    }

    private static String safeKey(String key) {
        return key == null ? "state" : key.replaceAll("[^A-Za-z0-9._-]", "_");
    }

    @Override
    public String readPersistedText(String key) {
        try {
            File f = new File(stateDir(), safeKey(key) + ".txt");
            if (!f.isFile()) return null;
            // 用 java.io 而非 java.nio.file.Files（API 26+）：安卓 minSdk 19 无 Files。
            try (InputStream in = new java.io.FileInputStream(f)) {
                return readAll(in);
            }
        } catch (Exception e) {
            return null;
        }
    }

    @Override
    public void writePersistedText(String key, String text) {
        try {
            File dir = stateDir();
            if (!dir.isDirectory() && !dir.mkdirs() && !dir.isDirectory()) return;
            File f = new File(dir, safeKey(key) + ".txt");
            File tmp = new File(dir, safeKey(key) + ".txt.tmp");
            // 用 java.io 而非 java.nio.file.Files（API 26+）：安卓 minSdk 19 无 Files。
            String content = text == null ? "" : text;
            writeText(tmp, content);
            if (!tmp.renameTo(f)) {
                writeText(f, content);
                if (!tmp.delete()) tmp.deleteOnExit();
            }
        } catch (Exception ignored) {
            // 落盘失败不影响主流程
        }
    }

    @Override
    public int pid() {
        // 内置 JRE 是 jlink 精简镜像（仅 java.base / jdk.crypto.ec / jdk.httpserver），
        // 缺少 java.management 模块，反射 ManagementFactory 会抛 ClassNotFoundException，
        // 导致日志文件名恒为 pid0。改用 java.base 自带的 ProcessHandle 取进程号，无需额外模块。
        // 通过 Class.forName 反射访问 ProcessHandle：安卓端 android.jar 不含该类，直接引用会导致
        // 安卓编译失败；反射在安卓端抛 ClassNotFoundException 返回 0（DesktopPlatform 在安卓为
        // 死代码，实际 pid 由 AndroidPlatform 提供）。
        try {
            Class<?> handle = Class.forName("java.lang.ProcessHandle");
            Object current = handle.getMethod("current").invoke(null);
            return ((Number) handle.getMethod("pid").invoke(current)).intValue();
        } catch (Throwable t) {
            return 0;
        }
    }

    @Override
    public String deviceModel() {
        return "desktop";
    }

    @Override
    public String deviceBrand() {
        return "desktop";
    }

    @Override
    public String deviceManufacturer() {
        return "desktop";
    }

    @Override
    public int sdkInt() {
        return 26;
    }

    @Override
    public SSLSocketFactory sslSocketFactory() {
        return mSslFactory;
    }

    @Override
    public void setSni(SSLSocket socket, String host) {
        try {
            SSLParameters params = socket.getSSLParameters();
            // SNIHostName / SSLParameters.setServerNames 均为 API 24+，安卓 minSdk 19 设备无
            // 该类/方法，改为反射调用：桌面 JVM（Java 8+）恒有，反射成功；安卓端为死代码。
            Class<?> sniHostName = Class.forName("javax.net.ssl.SNIHostName");
            Object hostName = sniHostName.getConstructor(String.class).newInstance(host);
            List<Object> names = new ArrayList<>();
            names.add(hostName);
            SSLParameters.class.getMethod("setServerNames", List.class).invoke(params, names);
            socket.setSSLParameters(params);
        } catch (Exception ignored) {
        }
    }

    @Override
    public BrowserNet browserNet() {
        return new NodeBrowserNet(System.getProperty("ysp.browser.bridge"));
    }

    @Override
    public String evalJsFunction(String jsCode, String fnName, String[] args) {
        File script = null;
        File argFile = null;
        try {
            script = File.createTempFile("ysp_js_", ".js");
            argFile = File.createTempFile("ysp_js_args_", ".json");

            StringBuilder src = new StringBuilder(jsCode.length() + 512);
            src.append(jsCode).append('\n');
            src.append("var __fs = require('fs');\n");
            src.append("var __args = JSON.parse(__fs.readFileSync(process.argv[2], 'utf8'));\n");
            src.append("var __fn = eval(process.argv[3]);\n");
            src.append("var __r = (typeof __fn === 'function') ? __fn.apply(null, __args) : null;\n");
            src.append("process.stdout.write(__r == null ? '' : String(__r));\n");
            writeText(script, src.toString());

            StringBuilder json = new StringBuilder("[");
            for (int i = 0; i < args.length; i++) {
                if (i > 0) json.append(',');
                json.append(quoteJson(args[i] == null ? "" : args[i]));
            }
            json.append(']');
            writeText(argFile, json.toString());

            List<String> cmd = new ArrayList<>();
            cmd.add(findNodeBinary());
            cmd.add(script.getAbsolutePath());
            cmd.add(argFile.getAbsolutePath());
            cmd.add(fnName);

            ProcessBuilder pb = new ProcessBuilder(cmd);
            pb.redirectErrorStream(true);
            Process p = pb.start();
            String out = readAll(p.getInputStream());
            if (!waitForProcess(p, 10)) {
                return null;
            }
            if (p.exitValue() != 0) {
                System.err.println("[E] DesktopPlatform: node exited " + p.exitValue() + ": " + out);
                return null;
            }
            return out.isEmpty() ? null : out;
        } catch (Exception e) {
            System.err.println("[E] DesktopPlatform: evalJsFunction failed: " + e.getMessage());
            return null;
        } finally {
            deleteQuietly(script);
            deleteQuietly(argFile);
        }
    }

    /**
     * 等待子进程退出。{@code Process.waitFor(long, TimeUnit)} 与 {@code destroyForcibly}
     * 均为 API 26+，安卓 4.4（API 19）无此方法，故改为轮询 {@code exitValue()}，超时后 {@code destroy()}。
     */
    private static boolean waitForProcess(Process p, int seconds) {
        long deadline = System.currentTimeMillis() + seconds * 1000L;
        while (System.currentTimeMillis() < deadline) {
            try {
                p.exitValue();
                return true;
            } catch (IllegalThreadStateException running) {
                try {
                    Thread.sleep(50);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
        }
        try {
            p.destroy();
        } catch (Exception ignored) {
        }
        return false;
    }

    private static String findNodeBinary() {
        String env = System.getenv("NODE_BINARY");
        if (env != null && !env.trim().isEmpty()) return env.trim();
        return "node";
    }

    private static void writeText(File f, String text) throws IOException {
        try (FileOutputStream fos = new FileOutputStream(f)) {
            fos.write(text.getBytes(StandardCharsets.UTF_8));
        }
    }

    private static void deleteQuietly(File f) {
        if (f != null) {
            try {
                if (!f.delete()) {
                    f.deleteOnExit();
                }
            } catch (Exception ignored) {
            }
        }
    }

    private static String readAll(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) != -1) bos.write(buf, 0, n);
        return new String(bos.toByteArray(), StandardCharsets.UTF_8);
    }

    private static String quoteJson(String s) {
        StringBuilder sb = new StringBuilder(s.length() + 8);
        sb.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                default:
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else sb.append(c);
            }
        }
        return sb.append('"').toString();
    }

    /**
     * 桌面端浏览器指纹网络桥接：调用独立 Node 脚本（gdtv-bridge.js），
     * 该脚本用 browserless 栈（Node https + Chrome TLS 指纹 + 浏览器头）发请求，
     * 规避 SunJSSE 指纹被目标 CDN 拦截的问题。
     */
    private static final class NodeBrowserNet implements BrowserNet {

        private final String mBridgePath;

        NodeBrowserNet(String bridgePath) {
            mBridgePath = (bridgePath == null || bridgePath.trim().isEmpty()) ? null : bridgePath.trim();
        }

        @Override
        public String[] request(String method, String url, Map<String, String> headers) throws Exception {
            StringBuilder json = new StringBuilder(256);
            json.append("{\"method\":").append(quoteJson(method == null ? "GET" : method));
            json.append(",\"url\":").append(quoteJson(url));
            json.append(",\"headers\":").append(headersJson(headers));
            json.append('}');
            JSONObject j = runBridge(json.toString());
            if (j == null || !j.optBoolean("ok", false)) {
                return null;
            }
            return new String[]{String.valueOf(j.optInt("status", 0)), j.optString("body", "")};
        }

        @Override
        public String wsExchange(String url, Map<String, String> headers, String message) throws Exception {
            StringBuilder json = new StringBuilder(256);
            json.append("{\"type\":\"ws\"");
            json.append(",\"url\":").append(quoteJson(url));
            json.append(",\"headers\":").append(headersJson(headers));
            json.append(",\"message\":").append(quoteJson(message == null ? "" : message));
            json.append('}');
            JSONObject j = runBridge(json.toString());
            if (j == null || !j.optBoolean("ok", false)) {
                return null;
            }
            String node = j.optString("body", "");
            return node.isEmpty() ? null : node;
        }

        private static String headersJson(Map<String, String> headers) {
            StringBuilder sb = new StringBuilder(64);
            sb.append('{');
            boolean first = true;
            if (headers != null) {
                for (Map.Entry<String, String> e : headers.entrySet()) {
                    if (!first) {
                        sb.append(',');
                    }
                    sb.append(quoteJson(e.getKey())).append(':').append(quoteJson(e.getValue()));
                    first = false;
                }
            }
            return sb.append('}').toString();
        }

        private JSONObject runBridge(String json) throws Exception {
            if (mBridgePath == null) {
                return null;
            }
            List<String> cmd = new ArrayList<>();
            cmd.add(findNodeBinary());
            cmd.add(mBridgePath);

            ProcessBuilder pb = new ProcessBuilder(cmd);
            pb.redirectErrorStream(true);
            Process p = pb.start();
            try (OutputStream os = p.getOutputStream()) {
                os.write(json.getBytes(StandardCharsets.UTF_8));
            }
            String out = readAll(p.getInputStream());
            if (!waitForProcess(p, 30)) {
                return null;
            }
            if (p.exitValue() != 0) {
                System.err.println("[E] DesktopPlatform: browser bridge exited " + p.exitValue() + ": " + out);
                return null;
            }
            if (out.trim().isEmpty()) {
                return null;
            }
            try {
                return new JSONObject(out.trim());
            } catch (Exception e) {
                System.err.println("[E] DesktopPlatform: browser bridge bad output: " + out);
                return null;
            }
        }
    }
}