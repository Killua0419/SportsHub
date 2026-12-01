package com.sportshub.app;

import java.io.*;
import java.net.HttpURLConnection;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLDecoder;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.zip.GZIPInputStream;

import javax.crypto.Cipher;
import javax.crypto.spec.SecretKeySpec;

/**
 * 手机端本地数据代理。
 *
 * 只做一件事：把前端发出的 /proxy/raw?url=... 请求代为抓取上游，并把响应文本
 * 统一成 UTF-8 后回传（附 CORS 头）。真正的解析逻辑跑在前端 proxy-mobile.js 里，
 * 与 PC 版 proxy.js 完全同源，因此两端返回结构一致。
 */
public class ProxyService {

    private static final String UA =
            "Mozilla/5.0 (Linux; Android 13; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) "
                    + "Chrome/126.0.6478.234 Mobile Safari/537.36";
    private static final String CBA_KEY = "uVayqL4ONKjFbVzQ";

    private ServerSocket server;
    private ExecutorService pool;
    private volatile boolean running;

    public int start(int port) throws IOException {
        server = new ServerSocket(port, 50, java.net.InetAddress.getByName("127.0.0.1"));
        running = true;
        pool = Executors.newFixedThreadPool(8);
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                while (running) {
                    try {
                        final Socket s = server.accept();
                        pool.execute(new Runnable() {
                            @Override
                            public void run() {
                                try {
                                    handle(s);
                                } catch (Throwable ignore) {
                                } finally {
                                    try { s.close(); } catch (IOException ignore) {}
                                }
                            }
                        });
                    } catch (IOException e) {
                        if (running) { /* accept 循环继续 */ }
                    }
                }
            }
        }, "sportshub-proxy");
        t.setDaemon(true);
        t.start();
        return server.getLocalPort();
    }

    public void stop() {
        running = false;
        try { if (server != null) server.close(); } catch (IOException ignore) {}
        if (pool != null) pool.shutdownNow();
    }

    /* ---------------- HTTP ---------------- */

    private void handle(Socket s) throws IOException {
        s.setSoTimeout(40000);
        BufferedReader in = new BufferedReader(new InputStreamReader(s.getInputStream(), "UTF-8"));
        String line = in.readLine();
        if (line == null) return;
        String[] parts = line.split(" ");
        String method = parts.length > 0 ? parts[0] : "GET";
        String target = parts.length > 1 ? parts[1] : "/";

        Map<String, String> headers = new HashMap<>();
        String h;
        while ((h = in.readLine()) != null && !h.isEmpty()) {
            int i = h.indexOf(':');
            if (i > 0) headers.put(h.substring(0, i).trim().toLowerCase(), h.substring(i + 1).trim());
        }
        String body = null;
        String cl = headers.get("content-length");
        if (cl != null) {
            int n;
            try { n = Integer.parseInt(cl.trim()); } catch (NumberFormatException e) { n = 0; }
            if (n > 0 && n < 1 << 20) {
                StringBuilder sb = new StringBuilder();
                char[] buf = new char[1024];
                int got = 0;
                while (got < n) {
                    int r = in.read(buf);
                    if (r < 0) break;
                    sb.append(buf, 0, r);
                    got += r;
                }
                body = sb.toString();
            }
        }

        int q = target.indexOf('?');
        String path = q < 0 ? target : target.substring(0, q);
        Map<String, String> params = parseQuery(q < 0 ? "" : target.substring(q + 1));

        if ("OPTIONS".equals(method)) {
            write(s, 204, "application/json; charset=utf-8", "");
            return;
        }
        if ("/".equals(path)) {
            write(s, 200, "application/json; charset=utf-8",
                    "{\"ok\":true,\"service\":\"sports-hub-proxy\",\"native\":true}");
            return;
        }
        if ("/proxy/raw".equals(path)) {
            String url = params.get("url");
            if (url == null || url.isEmpty()) {
                write(s, 400, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"missing url\"}");
                return;
            }
            try {
                String text = fetch(url, params.get("referer"), params.get("decrypt"),
                        "POST".equals(method) ? body : null, headers.get("content-type"));
                write(s, 200, "text/plain; charset=utf-8", text);
            } catch (Exception e) {
                write(s, 502, "application/json; charset=utf-8",
                        "{\"ok\":false,\"error\":\"" + escape(String.valueOf(e.getMessage())) + "\"}");
            }
            return;
        }
        write(s, 404, "application/json; charset=utf-8", "{\"ok\":false,\"error\":\"not found: " + escape(path) + "\"}");
    }

    private void write(Socket s, int code, String type, String body) throws IOException {
        byte[] bytes = body == null ? new byte[0] : body.getBytes("UTF-8");
        OutputStream out = s.getOutputStream();
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(code).append(" ").append(code == 200 ? "OK" : (code == 204 ? "No Content" : "ERR")).append("\r\n");
        sb.append("Content-Type: ").append(type).append("\r\n");
        sb.append("Access-Control-Allow-Origin: *\r\n");
        sb.append("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n");
        sb.append("Access-Control-Allow-Headers: Content-Type\r\n");
        sb.append("Cache-Control: no-store\r\n");
        sb.append("Content-Length: ").append(bytes.length).append("\r\n");
        sb.append("Connection: close\r\n\r\n");
        out.write(sb.toString().getBytes("UTF-8"));
        if (bytes.length > 0) out.write(bytes);
        out.flush();
    }

    /* ---------------- 上游抓取 ---------------- */

    private String fetch(String url, String referer, String decrypt, String body, String contentType) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(12000);
        conn.setReadTimeout(25000);
        conn.setInstanceFollowRedirects(true);
        conn.setRequestProperty("User-Agent", UA);
        conn.setRequestProperty("Accept", "*/*");
        conn.setRequestProperty("Accept-Encoding", "gzip");
        if (referer != null && !referer.isEmpty()) conn.setRequestProperty("Referer", referer);
        if ("POST".equals(conn.getRequestMethod()) || body != null) {
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", contentType != null ? contentType : "application/json");
            byte[] payload = body == null ? new byte[0] : body.getBytes("UTF-8");
            conn.setRequestProperty("Content-Length", String.valueOf(payload.length));
            OutputStream os = conn.getOutputStream();
            os.write(payload);
            os.flush();
            os.close();
        }
        int code = conn.getResponseCode();
        InputStream is = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
        if (is == null) throw new IOException("empty stream, HTTP " + code);
        String enc = conn.getContentEncoding();
        if (enc != null && enc.toLowerCase().contains("gzip")) is = new GZIPInputStream(is);

        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int r;
        while ((r = is.read(buf)) > 0) bos.write(buf, 0, r);
        is.close();

        byte[] data = bos.toByteArray();
        String text;
        String cs = charsetOf(conn.getContentType());
        if (cs != null) {
            text = new String(data, cs);
        } else {
            text = decodeSmart(data);
        }
        if ("cba".equals(decrypt)) {
            return cbaDecrypt(text);
        }
        if (code >= 400) throw new IOException("upstream HTTP " + code);
        return text;
    }

    private String charsetOf(String contentType) {
        if (contentType == null) return null;
        String lower = contentType.toLowerCase();
        int i = lower.indexOf("charset=");
        if (i < 0) return null;
        String cs = contentType.substring(i + 8).trim();
        int semi = cs.indexOf(';');
        if (semi > 0) cs = cs.substring(0, semi);
        cs = cs.replace("\"", "").trim();
        if (cs.isEmpty()) return null;
        if (cs.equalsIgnoreCase("gbk") || cs.equalsIgnoreCase("gb2312")) cs = "GB18030";
        return cs;
    }

    /** 无 charset 时：先按 UTF-8 解，出现替换符（乱码）则改按 GB18030 解 */
    private String decodeSmart(byte[] data) {
        String utf8 = new String(data, java.nio.charset.Charset.forName("UTF-8"));
        if (utf8.indexOf('\uFFFD') < 0) return utf8;
        String gb = new String(data, java.nio.charset.Charset.forName("GB18030"));
        return gb.indexOf('\uFFFD') < 0 ? gb : utf8;
    }

    /** CBA 官网报文：AES-128-ECB/PKCS5Padding，base64 密文；解密失败原样返回 */
    private String cbaDecrypt(String text) {
        try {
            String t = text.trim();
            int start = t.indexOf('"');
            if (t.startsWith("{") || t.startsWith("[")) return t;
            Cipher c = Cipher.getInstance("AES/ECB/PKCS5Padding");
            c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(CBA_KEY.getBytes("UTF-8"), "AES"));
            byte[] plain = c.doFinal(base64(t));
            return new String(plain, java.nio.charset.Charset.forName("UTF-8"));
        } catch (Throwable e) {
            return text;
        }
    }

    /** 自带 base64 解码，避免 API 21 上没有 java.util.Base64 */
    private static byte[] base64(String s) {
        String t = s.replaceAll("\\s+", "");
        int len = t.length();
        byte[] out = new byte[(len / 4) * 3 + 3];
        int o = 0, buf = 0, bits = 0;
        for (int i = 0; i < len; i++) {
            char c = t.charAt(i);
            if (c == '=') break;
            int v;
            if (c >= 'A' && c <= 'Z') v = c - 'A';
            else if (c >= 'a' && c <= 'z') v = c - 'a' + 26;
            else if (c >= '0' && c <= '9') v = c - '0' + 52;
            else if (c == '+' || c == '-') v = 62;
            else if (c == '/' || c == '_') v = 63;
            else continue;
            buf = (buf << 6) | v;
            bits += 6;
            if (bits >= 8) {
                bits -= 8;
                out[o++] = (byte) ((buf >> bits) & 0xFF);
            }
        }
        byte[] trimmed = new byte[o];
        System.arraycopy(out, 0, trimmed, 0, o);
        return trimmed;
    }

    private static Map<String, String> parseQuery(String qs) {
        Map<String, String> out = new HashMap<>();
        if (qs == null || qs.isEmpty()) return out;
        for (String kv : qs.split("&")) {
            if (kv.isEmpty()) continue;
            int i = kv.indexOf('=');
            String k = i < 0 ? kv : kv.substring(0, i);
            String v = i < 0 ? "" : kv.substring(i + 1);
            try {
                out.put(URLDecoder.decode(k, "UTF-8"), URLDecoder.decode(v, "UTF-8"));
            } catch (Exception ignore) {}
        }
        return out;
    }

    private static String escape(String s) {
        if (s == null) return "";
        return s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", " ");
    }
}
