package com.ysplayer;

import com.ysplayer.parser.Platform;
import com.ysplayer.parser.Platforms;

import java.io.BufferedWriter;
import java.io.File;
import java.io.FilenameFilter;
import java.io.FileWriter;
import java.io.IOException;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.text.SimpleDateFormat;
import java.util.Arrays;
import java.util.Comparator;
import java.util.Date;
import java.util.Locale;

/**
 * 跨运行时日志门面（无安卓依赖）。
 *
 * 对外保留原有静态方法签名（init/close/flush/cleanup 与 d/i/w/e），
 * 供全部站点 Parser 以 LogUtil.i/e/d/w 直接调用；内部输出委托给
 * {@link Platform}（安卓用 android.util.Log，桌面用标准输出），
 * 文件日志走纯 Java 标准库，日志目录/进程号由 Platform 提供。
 */
public final class LogUtil {

    private static final String TAG = "YSPlayer";
    private static final int MAX_LOG_FILES = 5;
    private static final SimpleDateFormat DATE_FMT =
            new SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.US);
    private static final SimpleDateFormat FILE_FMT =
            new SimpleDateFormat("yyyyMMdd", Locale.US);
    private static BufferedWriter sWriter;
    private static boolean sFileEnabled = true;
    private static boolean sInitialized;

    private LogUtil() {
    }

    public static void init() {
        if (sInitialized || !Platforms.get().logEnabled()) return;
        try {
            File dir = new File(Platforms.get().logDirectory());
            cleanupOldLogs(dir);
            if (!dir.exists()) {
                dir.mkdirs();
            }
            if (dir.isDirectory()) {
                rotateLogFiles(dir);
                String filename = "ysplayer_" + FILE_FMT.format(new Date())
                        + "_pid" + Platforms.get().pid() + ".log";
                // 每次启动覆盖旧日志（而非追加），保证日志文件只保留本次会话内容。
                sWriter = new BufferedWriter(new FileWriter(new File(dir, filename), false),
                        8192);
                sInitialized = true;
                Platforms.get().log(Platform.LOG_INFO, TAG,
                        "[LOG] file created: " + new File(dir, filename).getAbsolutePath(), null);
            }
        } catch (IOException e) {
            sFileEnabled = false;
            Platforms.get().log(Platform.LOG_WARN, TAG, "[LOG] Failed to init log file", e);
        }
    }

    private static void rotateLogFiles(File dir) {
        File[] logFiles = dir.listFiles(new FilenameFilter() {
            @Override
            public boolean accept(File dir, String name) {
                return name.endsWith(".log");
            }
        });
        if (logFiles == null || logFiles.length < MAX_LOG_FILES) {
            return;
        }
        Arrays.sort(logFiles, new Comparator<File>() {
            @Override
            public int compare(File a, File b) {
                return Long.compare(a.lastModified(), b.lastModified());
            }
        });
        int toDelete = logFiles.length - MAX_LOG_FILES + 1;
        for (int i = 0; i < toDelete && i < logFiles.length; i++) {
            logFiles[i].delete();
        }
    }

    public static void close() {
        if (!Platforms.get().logEnabled()) return;
        if (sWriter != null) {
            try {
                sWriter.flush();
                sWriter.close();
            } catch (IOException ignored) {
            }
            sWriter = null;
        }
    }

    public static void flush() {
        if (sWriter != null) {
            try {
                sWriter.flush();
            } catch (IOException ignored) {
            }
        }
    }

    public static void cleanup() {
        File dir = new File(Platforms.get().logDirectory());
        if (!dir.exists() || !dir.isDirectory()) return;
        File[] files = dir.listFiles();
        if (files != null) {
            for (File f : files) {
                f.delete();
            }
        }
    }

    private static void cleanupOldLogs(File dir) {
        if (!dir.exists() || !dir.isDirectory()) return;
        File[] files = dir.listFiles();
        if (files != null) {
            if (files.length > 10) {
                Arrays.sort(files, (a, b) -> Long.compare(a.lastModified(), b.lastModified()));
                for (int i = 0; i < files.length - 10 && i < files.length; i++) {
                    files[i].delete();
                }
            }
        }
    }

    public static void d(String msg) {
        log(Platform.LOG_DEBUG, msg, null);
    }

    public static void i(String msg) {
        log(Platform.LOG_INFO, msg, null);
    }

    public static void w(String msg) {
        log(Platform.LOG_WARN, msg, null);
    }

    public static void w(String msg, Throwable tr) {
        log(Platform.LOG_WARN, msg, tr);
    }

    public static void e(String msg) {
        log(Platform.LOG_ERROR, msg, null);
    }

    public static void e(String msg, Throwable tr) {
        log(Platform.LOG_ERROR, msg, tr);
    }

    private static void log(int priority, String msg, Throwable tr) {
        if (!Platforms.get().logEnabled()) {
            return;
        }

        String fullLine = DATE_FMT.format(new Date()) + " ["
                + priorityChar(priority) + "] " + msg;

        if (tr != null) {
            StringWriter sw = new StringWriter();
            tr.printStackTrace(new PrintWriter(sw));
            fullLine += "\n" + sw.toString();
        }

        Platforms.get().log(priority, TAG, fullLine, tr);
        writeToFile(fullLine);
    }

    private static char priorityChar(int priority) {
        switch (priority) {
            case Platform.LOG_DEBUG:
                return 'D';
            case Platform.LOG_INFO:
                return 'I';
            case Platform.LOG_WARN:
                return 'W';
            case Platform.LOG_ERROR:
                return 'E';
            default:
                return 'V';
        }
    }

    private static void writeToFile(String line) {
        if (!sFileEnabled || sWriter == null) {
            return;
        }
        try {
            sWriter.write(line);
            sWriter.newLine();
            // 逐条落盘：解析服务日志量低，逐条 flush 保证日志文件实时可读；
            // 原「每 20 条刷新」会让启动期不足 20 条的日志滞留内存，日志文件长时间为 0 字节。
            sWriter.flush();
        } catch (IOException e) {
            sFileEnabled = false;
            try {
                sWriter.close();
            } catch (IOException ignored) {
            }
            sWriter = null;
        }
    }

    public static String getLogDirectory() {
        return Platforms.get().logDirectory();
    }
}