package com.dawnshine.dawnsync;

import org.bukkit.plugin.java.JavaPlugin;
import org.bukkit.scheduler.BukkitTask;

import java.nio.file.Path;
import java.util.logging.Level;

/**
 * DawnSync —— 把 LibertyBans 的封禁名单同步到 Dawn Shine 网站。
 * 只读取 LibertyBans 数据库的临时副本，不写库、不依赖 LibertyBans 的附加组件。
 */
public final class DawnSyncPlugin extends JavaPlugin {

    private SyncCore core;
    private boolean debug;
    private BukkitTask task;
    private String lastError;
    private long lastErrorAt;
    private boolean firstSuccessLogged;

    @Override
    public void onEnable() {
        saveDefaultConfig();

        boolean enabled = getConfig().getBoolean("enabled", true);
        String apiUrl = getConfig().getString("api-url", "");
        String secret = getConfig().getString("secret", "");
        this.debug = getConfig().getBoolean("debug", false);
        int interval = Math.max(15, getConfig().getInt("interval-seconds", 60));

        if (!enabled) {
            getLogger().info("已在 config.yml 中关闭，未启动同步。");
            return;
        }
        if (apiUrl == null || apiUrl.isBlank() || secret == null || secret.isBlank()
                || secret.startsWith("在这里")) {
            getLogger().warning("请先在 plugins/DawnSync/config.yml 填写 secret（BAN_SYNC_SECRET 或后台密码）。");
            return;
        }

        Path dbFolder = resolveDbFolder();
        this.core = new SyncCore(dbFolder, apiUrl, secret, message -> getLogger().info(message));

        getLogger().info("同步已启动：每 " + interval + " 秒读取一次 " + dbFolder);
        this.task = getServer().getScheduler().runTaskTimerAsynchronously(
                this, this::tick, 20L * 10L, 20L * interval);
    }

    @Override
    public void onDisable() {
        if (task != null) {
            task.cancel();
            task = null;
        }
    }

    private Path resolveDbFolder() {
        String configured = getConfig().getString("db-folder", "");
        if (configured != null && !configured.isBlank()) {
            return Path.of(configured);
        }
        // plugins/DawnSync -> plugins/LibertyBans/internal/hypersql
        return getDataFolder().toPath().resolve("../LibertyBans/internal/hypersql").normalize();
    }

    private void tick() {
        try {
            String result = core.runOnce();
            if (debug || !firstSuccessLogged) {
                getLogger().info(result);
                firstSuccessLogged = true;
            }
            lastError = null;
        } catch (Exception exception) {
            String message = exception.getClass().getSimpleName() + ": " + exception.getMessage();
            long now = System.currentTimeMillis();
            if (!message.equals(lastError) || now - lastErrorAt > 300_000L) {
                getLogger().log(Level.WARNING, "同步失败：" + message);
                lastError = message;
                lastErrorAt = now;
            } else if (debug) {
                getLogger().log(Level.FINE, "同步仍然失败：" + message);
            }
        }
    }
}
