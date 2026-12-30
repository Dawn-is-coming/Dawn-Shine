package com.dawnshine.dawnsync;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Properties;
import java.util.function.Consumer;
import java.util.stream.Stream;

/**
 * 读取 LibertyBans 数据库副本并推送到网站。
 * 只读取副本，不接触运行中的数据库文件，也不需要 LibertyBans 的 API。
 */
public final class SyncCore {

    private static final long PERMANENT_THRESHOLD = 4_102_444_800L; // 2100-01-01，超过视为永久
    private static final String[] DB_EXTENSIONS = {".properties", ".script", ".data", ".log"};

    private final Path dbFolder;
    private final String apiUrl;
    private final String secret;
    private final Consumer<String> logger;
    private final HttpClient http;

    public SyncCore(Path dbFolder, String apiUrl, String secret, Consumer<String> logger) {
        this.dbFolder = dbFolder;
        this.apiUrl = apiUrl == null ? "" : apiUrl.trim();
        this.secret = secret == null ? "" : secret.trim();
        this.logger = logger;
        this.http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
    }

    /** 执行一次同步，返回结果描述；失败时抛出异常由调用方处理。 */
    public String runOnce() throws Exception {
        List<Ban> bans = readBans();
        String json = toJson(bans);
        HttpRequest request = HttpRequest.newBuilder(URI.create(apiUrl))
                .timeout(Duration.ofSeconds(20))
                .header("Content-Type", "application/json; charset=utf-8")
                .header("X-Sync-Secret", secret)
                .POST(HttpRequest.BodyPublishers.ofString(json, StandardCharsets.UTF_8))
                .build();
        HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        String body = response.body() == null ? "" : response.body().trim();
        if (response.statusCode() != 200) {
            throw new IOException("同步接口返回 HTTP " + response.statusCode() + "：" + shorten(body));
        }
        return "已推送 " + bans.size() + " 条封禁 · " + shorten(body);
    }

    private List<Ban> readBans() throws Exception {
        Path tempDir = Files.createTempDirectory("dawnsync-");
        try {
            int copied = copyDatabase(tempDir);
            if (copied == 0) {
                throw new IOException("未找到 LibertyBans 数据库：" + dbFolder);
            }
            Class.forName("org.hsqldb.jdbc.JDBCDriver");
            Properties props = new Properties();
            props.setProperty("user", "SA");
            props.setProperty("password", "");
            props.setProperty("hsqldb.lock_file", "false");
            props.setProperty("hsqldb.files_readonly", "true");
            String url = "jdbc:hsqldb:file:" + tempDir.resolve("punishments-database").toAbsolutePath() + ";readonly=true";
            try (Connection connection = DriverManager.getConnection(url, props)) {
                return queryBans(connection);
            }
        } finally {
            deleteQuietly(tempDir);
        }
    }

    private int copyDatabase(Path target) throws IOException {
        int copied = 0;
        for (String extension : DB_EXTENSIONS) {
            Path source = dbFolder.resolve("punishments-database" + extension);
            if (Files.isRegularFile(source)) {
                Files.copy(source, target.resolve(source.getFileName()), StandardCopyOption.REPLACE_EXISTING);
                copied++;
            }
        }
        return copied;
    }

    private List<Ban> queryBans(Connection connection) throws SQLException {
        String sql = "SELECT b.\"victim_uuid\", n.\"name\", b.\"reason\", b.\"start\", b.\"end\" "
                + "FROM \"libertybans_simple_bans\" b "
                + "LEFT JOIN \"libertybans_latest_names\" n ON n.\"uuid\" = b.\"victim_uuid\" "
                + "WHERE b.\"victim_type\" = 0";
        List<Ban> bans = new ArrayList<>();
        try (Statement statement = connection.createStatement();
             ResultSet rs = statement.executeQuery(sql)) {
            while (rs.next()) {
                String uuid = rs.getString(1);
                if (uuid == null || uuid.isBlank()) {
                    continue;
                }
                String name = rs.getString(2);
                if (name == null || name.isBlank()) {
                    name = "未知玩家-" + uuid.replace("-", "").substring(0, Math.min(8, uuid.replace("-", "").length()));
                }
                String reason = rs.getString(3);
                long start = rs.getLong(4);
                long end = rs.getLong(5);
                Long expiresAt = (end <= 0 || end >= PERMANENT_THRESHOLD) ? null : end * 1000L;
                bans.add(new Ban(uuid, name, reason, start * 1000L, expiresAt));
            }
        }
        bans.sort(Comparator.comparing(Ban::name, String.CASE_INSENSITIVE_ORDER));
        return bans;
    }

    private String toJson(List<Ban> bans) {
        StringBuilder sb = new StringBuilder("{\"bans\":[");
        for (int i = 0; i < bans.size(); i++) {
            Ban ban = bans.get(i);
            if (i > 0) {
                sb.append(',');
            }
            sb.append("{\"uuid\":\"").append(escape(ban.uuid()))
                    .append("\",\"name\":\"").append(escape(ban.name()))
                    .append("\",\"reason\":\"").append(escape(ban.reason()))
                    .append("\",\"created\":").append(ban.bannedAt());
            if (ban.expiresAt() == null) {
                sb.append(",\"expires\":\"forever\"");
            } else {
                sb.append(",\"expires\":").append(ban.expiresAt());
            }
            sb.append('}');
        }
        return sb.append("]}").toString();
    }

    private static String escape(String value) {
        if (value == null) {
            return "";
        }
        StringBuilder sb = new StringBuilder(value.length() + 8);
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (c < 0x20) {
                        sb.append(String.format("\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
                }
            }
        }
        return sb.toString();
    }

    private static String shorten(String text) {
        if (text == null) {
            return "";
        }
        String singleLine = text.replace('\n', ' ').replace('\r', ' ');
        return singleLine.length() <= 160 ? singleLine : singleLine.substring(0, 160) + "…";
    }

    private static void deleteQuietly(Path dir) {
        try (Stream<Path> paths = Files.walk(dir)) {
            paths.sorted(Comparator.reverseOrder()).forEach(path -> {
                try {
                    Files.deleteIfExists(path);
                } catch (IOException ignored) {
                    // 临时目录清理失败不影响同步
                }
            });
        } catch (IOException ignored) {
            // 同上
        }
    }

    public record Ban(String uuid, String name, String reason, long bannedAt, Long expiresAt) {
    }
}
