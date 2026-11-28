package com.ysplayer.parser;

/**
 * 平台实现持有器。
 *
 * 桌面端默认通过反射加载 {@code DesktopPlatform}（无需注入即可运行）；
 * 安卓端在应用启动早期调用 {@link #set(Platform)} 注入 AndroidPlatform。
 */
public final class Platforms {

    private static volatile Platform sPlatform;

    private Platforms() {
    }

    public static void set(Platform platform) {
        if (platform != null) {
            sPlatform = platform;
        }
    }

    public static Platform get() {
        Platform p = sPlatform;
        if (p == null) {
            synchronized (Platforms.class) {
                p = sPlatform;
                if (p == null) {
                    p = createDefault();
                    sPlatform = p;
                }
            }
        }
        return p;
    }

    private static Platform createDefault() {
        try {
            Class<?> cls = Class.forName("com.ysplayer.parser.DesktopPlatform");
            return (Platform) cls.getDeclaredConstructor().newInstance();
        } catch (Throwable t) {
            throw new IllegalStateException("Platform not injected and DesktopPlatform unavailable", t);
        }
    }
}