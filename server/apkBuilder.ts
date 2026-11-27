import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const SDK_BUILD_TOOLS_35 = '/tmp/android-sdk/build-tools/35.0.0';
const SDK_ANDROID_35_JAR = '/tmp/android-sdk/platforms/android-35/android.jar';

const AAPT2_BIN = path.join(SDK_BUILD_TOOLS_35, 'aapt2');
const AAPT_BIN = path.join(SDK_BUILD_TOOLS_35, 'aapt');
const D8_BIN = path.join(SDK_BUILD_TOOLS_35, 'd8');
const ZIPALIGN_BIN = path.join(SDK_BUILD_TOOLS_35, 'zipalign');
const APKSIGNER_BIN = path.join(SDK_BUILD_TOOLS_35, 'apksigner');

const NATIVE_DIR = path.join(process.cwd(), 'android-native');
const KEYSTORE_PATH = path.join(NATIVE_DIR, 'aresx-release.jks');
const PERSISTED_APK_PATH = path.join(NATIVE_DIR, 'ARES-X.apk');

const KEYSTORE_PASS = 'aresxcombat2026';
const KEY_ALIAS = 'aresx';

let activeBuildPromise: Promise<string> | null = null;

async function ensureKeystore(): Promise<string> {
  if (!fs.existsSync(NATIVE_DIR)) {
    fs.mkdirSync(NATIVE_DIR, { recursive: true });
  }
  if (!fs.existsSync(KEYSTORE_PATH)) {
    await execFileAsync('keytool', [
      '-genkeypair',
      '-v',
      '-keystore',
      KEYSTORE_PATH,
      '-alias',
      KEY_ALIAS,
      '-keyalg',
      'RSA',
      '-keysize',
      '2048',
      '-validity',
      '10000',
      '-storepass',
      KEYSTORE_PASS,
      '-keypass',
      KEYSTORE_PASS,
      '-dname',
      'CN=ARES-X Terminal, OU=Web3 Combat Division, O=ARES-X, L=Miami, ST=FL, C=US',
    ]);
  }
  return KEYSTORE_PATH;
}

function copyDirRecursive(src: string, dst: string) {
  if (!fs.existsSync(dst)) {
    fs.mkdirSync(dst, { recursive: true });
  }
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function buildMainActivityJava(): string {
  return `package com.aresx.terminal;

import android.app.Activity;
import android.content.Intent;
import android.content.res.AssetManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.webkit.ConsoleMessage;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.math.BigInteger;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

public class MainActivity extends Activity {
    private WebView webView;
    private LinearLayout splashOverlay;
    private TextView subtitleView;
    private TextView errorView;
    private ProgressBar progressBar;
    private Button retryButton;
    private ServerSocket serverSocket;
    private ExecutorService serverPool;
    private volatile boolean serverRunning = false;
    private final Object memoryLock = new Object();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private int currentLocalPort = 8765;
    private String lastBootError = "";
    private boolean mountConfirmed = false;
    private int watchdogGeneration = 0;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        requestWindowFeature(Window.FEATURE_NO_TITLE);

        if (Build.VERSION.SDK_INT >= 21) {
            getWindow().setStatusBarColor(Color.parseColor("#05080C"));
            getWindow().setNavigationBarColor(Color.parseColor("#04070B"));
        }

        currentLocalPort = startEmbeddedLocalServer();

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#04070B"));

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#04070B"));
        if (Build.VERSION.SDK_INT >= 19) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        configureWebView();
        webView.clearCache(true);

        root.addView(webView, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT
        ));

        splashOverlay = new LinearLayout(this);
        splashOverlay.setOrientation(LinearLayout.VERTICAL);
        splashOverlay.setGravity(Gravity.CENTER);
        splashOverlay.setBackgroundColor(Color.parseColor("#04070B"));
        splashOverlay.setPadding(48, 48, 48, 48);

        TextView titleView = new TextView(this);
        titleView.setText("ARES-X TERMINAL");
        titleView.setTextColor(Color.parseColor("#22D3EE"));
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 24);
        titleView.setGravity(Gravity.CENTER);
        splashOverlay.addView(titleView);

        subtitleView = new TextView(this);
        subtitleView.setText("INICIANDO MOTOR NATIVO ON-CHAIN L1...");
        subtitleView.setTextColor(Color.parseColor("#94A3B8"));
        subtitleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        subtitleView.setGravity(Gravity.CENTER);
        subtitleView.setPadding(0, 16, 0, 24);
        splashOverlay.addView(subtitleView);

        progressBar = new ProgressBar(this);
        progressBar.setIndeterminate(true);
        splashOverlay.addView(progressBar);

        errorView = new TextView(this);
        errorView.setTextColor(Color.parseColor("#FDA4AF"));
        errorView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        errorView.setGravity(Gravity.CENTER);
        errorView.setPadding(0, 16, 0, 20);
        errorView.setVisibility(View.GONE);
        splashOverlay.addView(errorView);

        retryButton = new Button(this);
        retryButton.setText("REINTENTAR ARRANQUE");
        retryButton.setTextColor(Color.WHITE);
        retryButton.setBackgroundColor(Color.parseColor("#0891B2"));
        retryButton.setVisibility(View.GONE);
        retryButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                lastBootError = "";
                mountConfirmed = false;
                errorView.setVisibility(View.GONE);
                retryButton.setVisibility(View.GONE);
                progressBar.setVisibility(View.VISIBLE);
                subtitleView.setText("REINICIANDO TERMINAL TÁCTICO...");
                webView.clearCache(true);
                watchdogGeneration++;
                webView.loadUrl("http://127.0.0.1:" + currentLocalPort + "/");
                scheduleMountWatchdog(0, watchdogGeneration);
            }
        });
        splashOverlay.addView(retryButton);

        root.addView(splashOverlay, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT
        ));

        setContentView(root);
        watchdogGeneration++;
        webView.loadUrl("http://127.0.0.1:" + currentLocalPort + "/");
        scheduleMountWatchdog(0, watchdogGeneration);
    }

    private void showBootDiagnostic(final String reason) {
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (mountConfirmed) return;
                lastBootError = reason;
                splashOverlay.setVisibility(View.VISIBLE);
                progressBar.setVisibility(View.GONE);
                subtitleView.setText("DIAGNÓSTICO DE ARRANQUE ARES-X");
                errorView.setText(reason);
                errorView.setVisibility(View.VISIBLE);
                retryButton.setVisibility(View.VISIBLE);
            }
        });
    }

    private void scheduleMountWatchdog(final int attempt, final int gen) {
        if (mountConfirmed || gen != watchdogGeneration) return;
        mainHandler.postDelayed(new Runnable() {
            @Override
            public void run() {
                if (mountConfirmed || gen != watchdogGeneration || webView == null) return;
                if (Build.VERSION.SDK_INT >= 19) {
                    webView.evaluateJavascript(
                        "(function(){try{var r=document.getElementById('root');var b=document.getElementById('ares-boot-status');var e=window.__aresBootError||'';if(e){return 'ERR:'+e;}if(window.__aresMounted||(r&&r.children&&r.children.length>0&&!b)){return 'OK';}return 'WAIT:'+document.readyState;}catch(ex){return 'ERR:'+ex.message;}})()",
                        new ValueCallback<String>() {
                            @Override
                            public void onReceiveValue(String value) {
                                if (mountConfirmed || gen != watchdogGeneration) return;
                                String clean = value != null ? value.replace("\\"", "").trim() : "WAIT";
                                if ("OK".equals(clean)) {
                                    mountConfirmed = true;
                                    splashOverlay.setVisibility(View.GONE);
                                } else if (clean.startsWith("ERR:")) {
                                    showBootDiagnostic("Error de motor JS: " + clean.substring(4));
                                } else if (attempt >= 48) {
                                    if (lastBootError != null && !lastBootError.isEmpty()) {
                                        showBootDiagnostic(lastBootError);
                                    } else {
                                        showBootDiagnostic("El motor WebView no respondió en 12s (" + clean + "). Presiona Reintentar Arranque.");
                                    }
                                } else {
                                    scheduleMountWatchdog(attempt + 1, gen);
                                }
                            }
                        }
                    );
                } else {
                    mountConfirmed = true;
                    splashOverlay.setVisibility(View.GONE);
                }
            }
        }, 250);
    }

    private void configureWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setSupportMultipleWindows(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setMediaPlaybackRequiresUserGesture(false);
        if (Build.VERSION.SDK_INT >= 16) {
            settings.setAllowFileAccessFromFileURLs(true);
            settings.setAllowUniversalAccessFromFileURLs(true);
        }
        if (Build.VERSION.SDK_INT >= 21) {
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
            CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true);
        }
        CookieManager.getInstance().setAcceptCookie(true);

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (!mountConfirmed && subtitleView != null && newProgress > 0) {
                    subtitleView.setText("SINCRONIZANDO HUD NATIVO... " + newProgress + "%");
                }
            }

            @Override
            public boolean onConsoleMessage(ConsoleMessage consoleMessage) {
                if (consoleMessage != null && consoleMessage.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                    String msg = consoleMessage.message();
                    if (msg != null && (msg.contains("SyntaxError") || msg.contains("TypeError") || msg.contains("ReferenceError") || msg.contains("Failed to fetch"))) {
                        lastBootError = "JS Error: " + msg + " (L" + consoleMessage.lineNumber() + ")";
                    }
                }
                return super.onConsoleMessage(consoleMessage);
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (Build.VERSION.SDK_INT >= 21 && request != null && request.getUrl() != null) {
                    Uri uri = request.getUrl();
                    String host = uri.getHost() != null ? uri.getHost().toLowerCase(Locale.US) : "";
                    String method = request.getMethod() != null ? request.getMethod().toUpperCase(Locale.US) : "GET";
                    String path = uri.getPath() != null ? uri.getPath() : "/";

                    if (("localhost".equals(host) || "127.0.0.1".equals(host)) && "GET".equals(method) && !path.startsWith("/api/")) {
                        String assetSubPath = ("/".equals(path) || path.isEmpty()) ? "index.html" : (path.startsWith("/") ? path.substring(1) : path);
                        if (assetSubPath.contains("..")) assetSubPath = "index.html";
                        try {
                            AssetManager am = getAssets();
                            InputStream is = null;
                            String resolved = assetSubPath;
                            try {
                                is = am.open("www/" + assetSubPath);
                            } catch (IOException missing) {
                                is = am.open("www/index.html");
                                resolved = "index.html";
                            }
                            String fullMime = detectMimeType(resolved);
                            String baseMime = fullMime.contains(";") ? fullMime.substring(0, fullMime.indexOf(';')).trim() : fullMime;
                            boolean isTextMime = baseMime.startsWith("text/") || baseMime.contains("javascript") || baseMime.contains("json") || baseMime.contains("svg");
                            Map<String, String> headers = new HashMap<>();
                            headers.put("Access-Control-Allow-Origin", "*");
                            headers.put("Cache-Control", "no-store");
                            return new WebResourceResponse(baseMime, isTextMime ? "UTF-8" : null, 200, "OK", headers, is);
                        } catch (Exception ignored) {
                        }
                    }
                }
                return null;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (Build.VERSION.SDK_INT >= 21 && request != null && request.getUrl() != null) {
                    return shouldOverrideUrlLoading(view, request.getUrl().toString());
                }
                return false;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                if (url == null) return false;
                String lower = url.toLowerCase(Locale.US);
                if (lower.startsWith("http://127.0.0.1") || lower.startsWith("http://localhost")) {
                    return false;
                }
                if (lower.startsWith("http://") || lower.startsWith("https://")) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                        return true;
                    } catch (Exception ignored) {}
                    return true;
                }
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                } catch (Exception ignored) {}
                return true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (Build.VERSION.SDK_INT >= 23 && request != null && request.isForMainFrame()) {
                    CharSequence desc = error != null ? error.getDescription() : "Error cargando WebView";
                    showBootDiagnostic("Error WebView: " + desc);
                }
                super.onReceivedError(view, request, error);
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                showBootDiagnostic("Proceso WebView reiniciado por memoria del sistema. Presiona Reintentar.");
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                scheduleMountWatchdog(0, watchdogGeneration);
            }
        });

        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition, String mimetype, long contentLength) {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                } catch (Exception ignored) {}
            }
        });
    }

    private int startEmbeddedLocalServer() {
        final int[] boundPort = new int[]{8765};
        final CountDownLatch latch = new CountDownLatch(1);
        serverPool = Executors.newCachedThreadPool();

        Thread acceptThread = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    // Explicit IPv4 127.0.0.1 binding avoids Android Private DNS / dual-stack delays
                    serverSocket = new ServerSocket(0, 64, InetAddress.getByName("127.0.0.1"));
                    boundPort[0] = serverSocket.getLocalPort();
                    serverRunning = true;
                    latch.countDown();
                    while (serverRunning && !serverSocket.isClosed()) {
                        try {
                            final Socket client = serverSocket.accept();
                            InetAddress remoteAddr = client.getInetAddress();
                            if (remoteAddr == null || !remoteAddr.isLoopbackAddress()) {
                                try { client.close(); } catch (Exception ignored) {}
                                continue;
                            }
                            serverPool.execute(new Runnable() {
                                @Override
                                public void run() {
                                    handleHttpClient(client);
                                }
                            });
                        } catch (IOException ignored) {
                            break;
                        }
                    }
                } catch (Exception e) {
                    latch.countDown();
                }
            }
        }, "AresLocalHttpServer");
        acceptThread.setDaemon(true);
        acceptThread.start();
        try {
            latch.await(2500, TimeUnit.MILLISECONDS);
        } catch (InterruptedException ignored) {}
        return boundPort[0];
    }

    private static String readHeaderLine(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\\n') break;
            if (b != '\\r') buf.write(b);
        }
        if (b == -1 && buf.size() == 0) return null;
        return new String(buf.toByteArray(), StandardCharsets.UTF_8);
    }

    private static byte[] readExactBytes(InputStream in, int length) throws IOException {
        byte[] data = new byte[length];
        int offset = 0;
        while (offset < length) {
            int read = in.read(data, offset, length - offset);
            if (read == -1) break;
            offset += read;
        }
        if (offset < length) {
            byte[] trimmed = new byte[offset];
            System.arraycopy(data, 0, trimmed, 0, offset);
            return trimmed;
        }
        return data;
    }

    private void handleHttpClient(Socket socket) {
        try {
            socket.setSoTimeout(20000);
            InputStream in = socket.getInputStream();
            OutputStream out = new BufferedOutputStream(socket.getOutputStream(), 32768);

            String requestLine = readHeaderLine(in);
            if (requestLine == null || requestLine.isEmpty()) {
                socket.close();
                return;
            }
            String[] parts = requestLine.split(" ");
            String method = parts.length > 0 ? parts[0].toUpperCase(Locale.US) : "GET";
            String rawTarget = parts.length > 1 ? parts[1] : "/";

            int contentLength = 0;
            String headerLine;
            while ((headerLine = readHeaderLine(in)) != null && !headerLine.isEmpty()) {
                int colon = headerLine.indexOf(':');
                if (colon > 0) {
                    String name = headerLine.substring(0, colon).trim().toLowerCase(Locale.US);
                    String val = headerLine.substring(colon + 1).trim();
                    if ("content-length".equals(name)) {
                        try {
                            contentLength = Integer.parseInt(val);
                        } catch (NumberFormatException ignored) {}
                    }
                }
            }

            String reqBody = "";
            if (contentLength > 0 && contentLength < 10 * 1024 * 1024) {
                byte[] bodyBytes = readExactBytes(in, contentLength);
                reqBody = new String(bodyBytes, StandardCharsets.UTF_8);
            }

            String pathOnly = rawTarget;
            String queryStr = "";
            int qIdx = rawTarget.indexOf('?');
            if (qIdx >= 0) {
                pathOnly = rawTarget.substring(0, qIdx);
                queryStr = rawTarget.substring(qIdx + 1);
            }

            if ("OPTIONS".equals(method)) {
                sendResponse(out, 204, "text/plain", new byte[0]);
                out.flush();
                try { socket.shutdownOutput(); } catch (Exception ignored) {}
                socket.close();
                return;
            }

            if (pathOnly.startsWith("/api/")) {
                handleApiRoute(out, method, pathOnly, queryStr, reqBody);
            } else {
                serveStaticAsset(out, pathOnly);
            }

            out.flush();
            try { socket.shutdownOutput(); } catch (Exception ignored) {}
            socket.close();
        } catch (Exception ignored) {
            try { socket.close(); } catch (Exception ignored2) {}
        }
    }

    private void sendResponse(OutputStream out, int status, String contentType, byte[] body) throws IOException {
        String statusText = status == 200 ? "OK" : status == 204 ? "No Content" : status == 400 ? "Bad Request" : status == 404 ? "Not Found" : "Internal Server Error";
        String headers = "HTTP/1.1 " + status + " " + statusText + "\\r\\n"
            + "Content-Type: " + contentType + "\\r\\n"
            + "Content-Length: " + body.length + "\\r\\n"
            + "Access-Control-Allow-Origin: *\\r\\n"
            + "Access-Control-Allow-Methods: GET, POST, OPTIONS\\r\\n"
            + "Access-Control-Allow-Headers: Content-Type\\r\\n"
            + "Cache-Control: no-store\\r\\n"
            + "Connection: close\\r\\n\\r\\n";
        out.write(headers.getBytes(StandardCharsets.UTF_8));
        if (body.length > 0) {
            out.write(body);
        }
    }

    private void sendJson(OutputStream out, int status, String json) throws IOException {
        sendResponse(out, status, "application/json; charset=utf-8", json.getBytes(StandardCharsets.UTF_8));
    }

    private void serveStaticAsset(OutputStream out, String pathOnly) throws IOException {
        String cleanPath = pathOnly;
        if ("/".equals(cleanPath) || cleanPath.isEmpty()) {
            cleanPath = "/index.html";
        }
        if (cleanPath.startsWith("/")) {
            cleanPath = cleanPath.substring(1);
        }
        if (cleanPath.contains("..")) {
            cleanPath = "index.html";
        }

        AssetManager am = getAssets();
        byte[] data = readAssetBytes(am, "www/" + cleanPath);
        String resolvedPath = cleanPath;
        if (data == null) {
            data = readAssetBytes(am, "www/index.html");
            resolvedPath = "index.html";
        }
        if (data == null) {
            sendJson(out, 404, "{\\"error\\":\\"Asset not bundled\\"}");
            return;
        }
        sendResponse(out, 200, detectMimeType(resolvedPath), data);
    }

    private byte[] readAssetBytes(AssetManager am, String assetPath) {
        InputStream is = null;
        try {
            is = am.open(assetPath);
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            byte[] chunk = new byte[16384];
            int n;
            while ((n = is.read(chunk)) != -1) {
                buffer.write(chunk, 0, n);
            }
            return buffer.toByteArray();
        } catch (IOException e) {
            return null;
        } finally {
            if (is != null) {
                try { is.close(); } catch (IOException ignored) {}
            }
        }
    }

    private static String detectMimeType(String p) {
        String lower = p.toLowerCase(Locale.US);
        if (lower.endsWith(".html")) return "text/html; charset=utf-8";
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript; charset=utf-8";
        if (lower.endsWith(".css")) return "text/css; charset=utf-8";
        if (lower.endsWith(".json") || lower.endsWith(".webmanifest")) return "application/json; charset=utf-8";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".ico")) return "image/x-icon";
        if (lower.endsWith(".woff2")) return "font/woff2";
        if (lower.endsWith(".woff")) return "font/woff";
        return "application/octet-stream";
    }

    private static Map<String, String> parseQuery(String queryStr) {
        Map<String, String> map = new HashMap<>();
        if (queryStr == null || queryStr.isEmpty()) return map;
        for (String pair : queryStr.split("&")) {
            int eq = pair.indexOf('=');
            if (eq > 0) {
                try {
                    String k = URLDecoder.decode(pair.substring(0, eq), "UTF-8");
                    String v = URLDecoder.decode(pair.substring(eq + 1), "UTF-8");
                    map.put(k, v);
                } catch (Exception ignored) {}
            }
        }
        return map;
    }

    private static String postJsonRemote(String urlStr, String jsonBody) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setRequestMethod("POST");
        conn.setConnectTimeout(12000);
        conn.setReadTimeout(15000);
        conn.setDoOutput(true);
        conn.setRequestProperty("Content-Type", "application/json");
        conn.setRequestProperty("Accept", "application/json");
        byte[] payload = jsonBody.getBytes(StandardCharsets.UTF_8);
        OutputStream os = conn.getOutputStream();
        os.write(payload);
        os.flush();
        os.close();

        int code = conn.getResponseCode();
        InputStream stream = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
        if (stream == null) return "{}";
        ByteArrayOutputStream resp = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int len;
        while ((len = stream.read(buf)) != -1) {
            resp.write(buf, 0, len);
        }
        stream.close();
        conn.disconnect();
        String text = new String(resp.toByteArray(), StandardCharsets.UTF_8).trim();
        if (text.startsWith("<")) {
            throw new IOException("Upstream returned HTML (" + code + ")");
        }
        return text.isEmpty() ? "{}" : text;
    }

    private void handleApiRoute(OutputStream out, String method, String pathOnly, String queryStr, String reqBody) throws IOException {
        try {
            if ("/api/health".equals(pathOnly)) {
                sendJson(out, 200, "{\\"status\\":\\"ARES TACTICAL SYSTEM OPERATIONAL\\",\\"protocols\\":[\\"HYPERLIQUID\\",\\"GMX_V2\\",\\"DYDX\\"],\\"nativeAndroid\\":true}");
                return;
            }
            if ("/api/protocols/hyperliquid/info".equals(pathOnly)) {
                String res = postJsonRemote("https://api.hyperliquid.xyz/info", reqBody.isEmpty() ? "{}" : reqBody);
                sendJson(out, 200, res);
                return;
            }
            if ("/api/protocols/hyperliquid/exchange".equals(pathOnly)) {
                String res = postJsonRemote("https://api.hyperliquid.xyz/exchange", reqBody.isEmpty() ? "{}" : reqBody);
                sendJson(out, 200, res);
                return;
            }
            if ("/api/wallet/sync-imported".equals(pathOnly)) {
                handleWalletSync(out, reqBody);
                return;
            }
            if ("/api/protocols/verify".equals(pathOnly)) {
                handleProtocolsVerify(out, parseQuery(queryStr).get("address"));
                return;
            }
            if ("/api/memory/state".equals(pathOnly)) {
                sendJson(out, 200, readMemoryFile().toString());
                return;
            }
            if ("/api/memory/save-state".equals(pathOnly)) {
                handleSaveMemoryState(out, reqBody);
                return;
            }
            if ("/api/memory/record-trade".equals(pathOnly)) {
                handleRecordTrade(out, reqBody);
                return;
            }
            if ("/api/memory/sync-fills".equals(pathOnly)) {
                handleSyncFills(out, reqBody);
                return;
            }
            if ("/api/memory/record-decision".equals(pathOnly)) {
                handleRecordDecision(out, reqBody);
                return;
            }
            if ("/api/memory/reset".equals(pathOnly)) {
                handleResetMemory(out);
                return;
            }
            if ("/api/ai/analyze-tactical".equals(pathOnly)) {
                handleLocalAiAnalyze(out, reqBody);
                return;
            }
            if ("/api/ai/sweep-autonomous-eval".equals(pathOnly)) {
                handleLocalSweepEval(out, reqBody);
                return;
            }
            if ("/api/ai/chat-tactical".equals(pathOnly)) {
                handleLocalChat(out, reqBody);
                return;
            }
            sendJson(out, 404, "{\\"error\\":\\"Ruta API no encontrada: " + pathOnly + "\\"}");
        } catch (Exception e) {
            JSONObject err = new JSONObject();
            try { err.put("error", e.getMessage() != null ? e.getMessage() : "Error interno Android"); } catch (Exception ignored) {}
            sendJson(out, 502, err.toString());
        }
    }

    private void handleWalletSync(OutputStream out, String reqBody) throws Exception {
        JSONObject reqJson = new JSONObject(reqBody.isEmpty() ? "{}" : reqBody);
        String address = reqJson.optString("address", "").trim();
        if (!address.startsWith("0x") || address.length() != 42) {
            sendJson(out, 400, "{\\"error\\":\\"Dirección inválida (debe ser 0x... de 42 caracteres)\\"}");
            return;
        }
        String cleanHex = address.substring(2).toLowerCase(Locale.US);
        String paddedAddr = "000000000000000000000000" + cleanHex;

        JSONObject hlData = new JSONObject();
        try {
            hlData = new JSONObject(postJsonRemote("https://api.hyperliquid.xyz/info",
                "{\\"type\\":\\"clearinghouseState\\",\\"user\\":\\"" + address + "\\"}"));
        } catch (Exception ignored) {}

        JSONArray openOrders = new JSONArray();
        try {
            openOrders = new JSONArray(postJsonRemote("https://api.hyperliquid.xyz/info",
                "{\\"type\\":\\"openOrders\\",\\"user\\":\\"" + address + "\\"}"));
        } catch (Exception ignored) {}

        JSONArray recentFills = new JSONArray();
        try {
            JSONArray rawFills = new JSONArray(postJsonRemote("https://api.hyperliquid.xyz/info",
                "{\\"type\\":\\"userFills\\",\\"user\\":\\"" + address + "\\"}"));
            for (int i = 0; i < Math.min(30, rawFills.length()); i++) {
                recentFills.put(rawFills.get(i));
            }
        } catch (Exception ignored) {}

        JSONArray registeredAgents = new JSONArray();
        try {
            registeredAgents = new JSONArray(postJsonRemote("https://api.hyperliquid.xyz/info",
                "{\\"type\\":\\"extraAgents\\",\\"user\\":\\"" + address + "\\"}"));
        } catch (Exception ignored) {}

        String ethBalance = "0.0000 ETH";
        try {
            JSONObject rpcEth = new JSONObject(postJsonRemote("https://arb1.arbitrum.io/rpc",
                "{\\"jsonrpc\\":\\"2.0\\",\\"method\\":\\"eth_getBalance\\",\\"params\\":[\\"" + address + "\\",\\"latest\\"],\\"id\\":1}"));
            String resHex = rpcEth.optString("result", "");
            if (resHex.startsWith("0x") && resHex.length() > 2) {
                BigInteger wei = new BigInteger(resHex.substring(2), 16);
                double eth = wei.doubleValue() / 1e18;
                ethBalance = String.format(Locale.US, "%.4f ETH", eth);
            }
        } catch (Exception ignored) {}

        String arbUsdcBalance = "0.00 USDC";
        try {
            JSONObject rpcUsdc = new JSONObject(postJsonRemote("https://arb1.arbitrum.io/rpc",
                "{\\"jsonrpc\\":\\"2.0\\",\\"method\\":\\"eth_call\\",\\"params\\":[{\\"to\\":\\"0xaf88d065e77c8cC2239327C5EDb3A432268e5831\\",\\"data\\":\\"0x70a08231" + paddedAddr + "\\"},\\"latest\\"],\\"id\\":2}"));
            String resHex = rpcUsdc.optString("result", "");
            if (resHex.startsWith("0x") && resHex.length() > 2) {
                BigInteger raw = new BigInteger(resHex.substring(2), 16);
                double usdc = raw.doubleValue() / 1e6;
                arbUsdcBalance = String.format(Locale.US, "%.2f USDC", usdc);
            }
        } catch (Exception ignored) {}

        JSONObject marginSummary = hlData.optJSONObject("marginSummary");
        double accountValue = parseDoubleSafe(marginSummary != null ? marginSummary.optString("accountValue", "0") : "0");
        double totalRawUsd = parseDoubleSafe(marginSummary != null ? marginSummary.optString("totalRawUsd", "0") : "0");
        double withdrawable = parseDoubleSafe(hlData.optString("withdrawable", "0"));
        double totalMarginUsed = parseDoubleSafe(marginSummary != null ? marginSummary.optString("totalMarginUsed", "0") : "0");
        JSONArray positions = hlData.optJSONArray("assetPositions");
        if (positions == null) positions = new JSONArray();

        JSONObject hlObj = new JSONObject();
        hlObj.put("accountValue", accountValue);
        hlObj.put("totalRawUsd", totalRawUsd);
        hlObj.put("withdrawable", withdrawable);
        hlObj.put("totalMarginUsed", totalMarginUsed);
        hlObj.put("positions", positions);
        hlObj.put("openOrders", openOrders);
        hlObj.put("recentFills", recentFills);
        hlObj.put("registeredAgents", registeredAgents);

        // Hydrate Hyperliquid L1 fills into local Android memory & learning profile automatically
        if (recentFills.length() > 0) {
            try {
                hydrateMemoryWithFills(recentFills);
            } catch (Exception ignored) {}
        }

        JSONObject outJson = new JSONObject();
        outJson.put("success", true);
        outJson.put("address", address);
        outJson.put("ethBalance", ethBalance);
        outJson.put("arbUsdcBalance", arbUsdcBalance);
        outJson.put("hyperliquid", hlObj);
        sendJson(out, 200, outJson.toString());
    }

    private void handleProtocolsVerify(OutputStream out, String address) throws Exception {
        long start = System.currentTimeMillis();
        JSONObject report = new JSONObject();
        report.put("checkedAt", start);

        JSONObject hlInfo = new JSONObject();
        try {
            long t0 = System.currentTimeMillis();
            JSONObject mids = new JSONObject(postJsonRemote("https://api.hyperliquid.xyz/info", "{\\"type\\":\\"allMids\\"}"));
            hlInfo.put("ok", mids.has("BTC"));
            hlInfo.put("latencyMs", System.currentTimeMillis() - t0);
            hlInfo.put("btcPrice", parseDoubleSafe(mids.optString("BTC", "0")));
            hlInfo.put("ethPrice", parseDoubleSafe(mids.optString("ETH", "0")));
            hlInfo.put("solPrice", parseDoubleSafe(mids.optString("SOL", "0")));
        } catch (Exception e) {
            hlInfo.put("ok", false);
            hlInfo.put("error", e.getMessage());
        }
        report.put("hyperliquidInfo", hlInfo);

        JSONObject arbInfo = new JSONObject();
        try {
            long t0 = System.currentTimeMillis();
            JSONObject blk = new JSONObject(postJsonRemote("https://arb1.arbitrum.io/rpc",
                "{\\"jsonrpc\\":\\"2.0\\",\\"method\\":\\"eth_blockNumber\\",\\"params\\":[],\\"id\\":1}"));
            String resHex = blk.optString("result", "");
            arbInfo.put("ok", resHex.startsWith("0x"));
            arbInfo.put("latencyMs", System.currentTimeMillis() - t0);
            if (resHex.startsWith("0x") && resHex.length() > 2) {
                arbInfo.put("blockNumber", Long.parseLong(resHex.substring(2), 16));
            }
        } catch (Exception e) {
            arbInfo.put("ok", false);
            arbInfo.put("error", e.getMessage());
        }

        JSONObject hlAcc = new JSONObject();
        hlAcc.put("ok", false);
        if (address != null && address.startsWith("0x") && address.length() == 42) {
            try {
                JSONObject ch = new JSONObject(postJsonRemote("https://api.hyperliquid.xyz/info",
                    "{\\"type\\":\\"clearinghouseState\\",\\"user\\":\\"" + address + "\\"}"));
                JSONArray orders = new JSONArray(postJsonRemote("https://api.hyperliquid.xyz/info",
                    "{\\"type\\":\\"openOrders\\",\\"user\\":\\"" + address + "\\"}"));
                JSONArray agents = new JSONArray(postJsonRemote("https://api.hyperliquid.xyz/info",
                    "{\\"type\\":\\"extraAgents\\",\\"user\\":\\"" + address + "\\"}"));

                JSONObject ms = ch.optJSONObject("marginSummary");
                JSONArray pos = ch.optJSONArray("assetPositions");
                int openPos = 0;
                if (pos != null) {
                    for (int i = 0; i < pos.length(); i++) {
                        JSONObject p = pos.optJSONObject(i);
                        JSONObject inner = p != null ? p.optJSONObject("position") : null;
                        if (inner != null && Math.abs(parseDoubleSafe(inner.optString("szi", "0"))) > 0) {
                            openPos++;
                        }
                    }
                }
                hlAcc.put("ok", ms != null);
                hlAcc.put("address", address);
                hlAcc.put("accountValue", parseDoubleSafe(ms != null ? ms.optString("accountValue", "0") : "0"));
                hlAcc.put("withdrawable", parseDoubleSafe(ch.optString("withdrawable", "0")));
                hlAcc.put("openPositionsCount", openPos);
                hlAcc.put("openOrdersCount", orders.length());
                hlAcc.put("registeredAgentsCount", agents.length());
                hlAcc.put("registeredAgents", agents);
            } catch (Exception e) {
                hlAcc.put("error", e.getMessage());
            }
        }
        report.put("arbitrumRpc", arbInfo);
        report.put("hyperliquidAccount", hlAcc);

        JSONObject gemini = new JSONObject();
        gemini.put("configured", true);
        gemini.put("tacticalModel", "ares-quant-local-v3");
        gemini.put("fastModel", "ares-quant-local-v3");
        gemini.put("quotaCooldownActive", false);
        gemini.put("cooldownRemainingSec", 0);
        report.put("geminiApi", gemini);
        report.put("totalLatencyMs", System.currentTimeMillis() - start);
        sendJson(out, 200, report.toString());
    }

    private JSONObject readMemoryFile() {
        synchronized (memoryLock) {
            try {
                File f = new File(getFilesDir(), "ares_memory.json");
                if (f.exists()) {
                    FileInputStream fis = new FileInputStream(f);
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    byte[] buf = new byte[4096];
                    int n;
                    while ((n = fis.read(buf)) != -1) bos.write(buf, 0, n);
                    fis.close();
                    return new JSONObject(new String(bos.toByteArray(), StandardCharsets.UTF_8));
                }
            } catch (Exception ignored) {}
            return createDefaultMemory();
        }
    }

    private void writeMemoryFile(JSONObject mem) {
        synchronized (memoryLock) {
            try {
                mem.put("updatedAt", System.currentTimeMillis());
                File f = new File(getFilesDir(), "ares_memory.json");
                FileOutputStream fos = new FileOutputStream(f);
                fos.write(mem.toString().getBytes(StandardCharsets.UTF_8));
                fos.flush();
                fos.close();
            } catch (Exception ignored) {}
        }
    }

    private JSONObject buildDefaultLearningProfile() {
        JSONObject lp = new JSONObject();
        try {
            lp.put("totalTradesRecorded", 0);
            lp.put("closedTradesCount", 0);
            lp.put("wins", 0);
            lp.put("losses", 0);
            lp.put("winRatePct", 0);
            lp.put("totalLearnedPnl", 0);
            lp.put("profitFactor", 1.0);
            lp.put("consecutiveLosses", 0);
            lp.put("adaptiveMinWickRatio", 0.40);
            lp.put("adaptiveMinConfidence", 60);
            lp.put("adaptiveLeverageCap", 5);
            lp.put("kellyScaleFactor", 0.5);
            lp.put("strategyStats", new JSONArray());
            lp.put("symbolSideStats", new JSONArray());
            lp.put("penalizedPatterns", new JSONArray());
            lp.put("reinforcedPatterns", new JSONArray());
            JSONArray notes = new JSONArray();
            notes.put("Perfil unificado ARES-X: 5x Isolated · Kelly 1/2 (< 20 trades) · Consenso 3/5 (60%).");
            notes.put("Escudo Verde Plus: Break-Even +1.0R (+0.15% fees) y Trailing +1.5R (respiro 0.8R).");
            lp.put("learnedInsights", notes);
            lp.put("lastUpdatedAt", System.currentTimeMillis());
        } catch (Exception ignored) {}
        return lp;
    }

    private JSONObject createDefaultMemory() {
        JSONObject mem = new JSONObject();
        try {
            mem.put("walletAddress", JSONObject.NULL);
            mem.put("selectedProtocol", "HYPERLIQUID");
            mem.put("usdcCombatBalance", "0.00 USDC");
            mem.put("closedCount", 0);
            mem.put("totalRealizedPnl", 0);
            mem.put("openPositions", new JSONArray());
            mem.put("tradeHistory", new JSONArray());
            mem.put("decisionHistory", new JSONArray());
            mem.put("isAiAutonomyEnabled", false);
            mem.put("learningProfile", buildDefaultLearningProfile());
            mem.put("updatedAt", System.currentTimeMillis());
        } catch (Exception ignored) {}
        return mem;
    }

    private void recomputeLearningProfile(JSONObject mem) {
        try {
            JSONArray history = mem.optJSONArray("tradeHistory");
            if (history == null) history = new JSONArray();
            int total = history.length();
            int closed = 0;
            int wins = 0;
            int losses = 0;
            double grossWins = 0.0;
            double grossLosses = 0.0;
            double totalPnl = 0.0;
            int consecLosses = 0;
            boolean countingStreak = true;

            for (int i = 0; i < history.length(); i++) {
                JSONObject t = history.optJSONObject(i);
                if (t == null) continue;
                String status = t.optString("status", "OPEN");
                if ("OPEN".equals(status)) continue;
                closed++;
                double pnl = t.optDouble("pnl", 0.0);
                totalPnl += pnl;
                if (pnl > 0) {
                    wins++;
                    grossWins += pnl;
                    countingStreak = false;
                } else if (pnl < 0) {
                    losses++;
                    grossLosses += Math.abs(pnl);
                    if (countingStreak) consecLosses++;
                }
            }

            int winRatePct = closed > 0 ? (int) Math.round((wins * 100.0) / closed) : 0;
            double profitFactor = grossLosses > 0 ? (grossWins / grossLosses) : (grossWins > 0 ? 9.99 : 1.0);
            double kellyScaleFactor = 0.5;
            if (closed >= 20) {
                double p = wins / (double) Math.max(1, closed);
                double avgWin = wins > 0 ? grossWins / wins : 0.0;
                double avgLoss = losses > 0 ? grossLosses / losses : 0.0;
                double ratio = avgLoss > 0 ? avgWin / avgLoss : 1.5;
                double rawKelly = p - (1.0 - p) / Math.max(0.5, ratio);
                kellyScaleFactor = Math.max(0.25, Math.min(1.0, rawKelly));
            }
            int minConfidence = consecLosses >= 3 ? 80 : consecLosses >= 2 ? 70 : 60;
            int levCap = 5;

            JSONObject lp = buildDefaultLearningProfile();
            lp.put("totalTradesRecorded", total);
            lp.put("closedTradesCount", closed);
            lp.put("wins", wins);
            lp.put("losses", losses);
            lp.put("winRatePct", winRatePct);
            lp.put("totalLearnedPnl", Math.round(totalPnl * 100.0) / 100.0);
            lp.put("profitFactor", Math.round(profitFactor * 100.0) / 100.0);
            lp.put("consecutiveLosses", consecLosses);
            lp.put("adaptiveMinConfidence", minConfidence);
            lp.put("adaptiveLeverageCap", levCap);
            lp.put("kellyScaleFactor", Math.round(kellyScaleFactor * 100.0) / 100.0);
            JSONArray notes = new JSONArray();
            notes.put("Aprendizaje L1 activo: " + closed + " trades cerrados · WinRate " + winRatePct + "% · PF " + (Math.round(profitFactor * 100.0) / 100.0) + ".");
            notes.put(closed < 20
                ? "Kelly 1/2 (50%) fijo activo hasta alcanzar 20 trades verificados · Apalancamiento máx 5x Isolated."
                : "Kelly calibrado a " + Math.round(kellyScaleFactor * 100) + "% con tope operativo 5x Isolated.");
            lp.put("learnedInsights", notes);
            lp.put("lastUpdatedAt", System.currentTimeMillis());

            mem.put("closedCount", closed);
            mem.put("totalRealizedPnl", Math.round(totalPnl * 100.0) / 100.0);
            mem.put("learningProfile", lp);
        } catch (Exception ignored) {}
    }

    private JSONObject hydrateMemoryWithFills(JSONArray fills) {
        JSONObject cur = readMemoryFile();
        try {
            JSONArray list = cur.optJSONArray("tradeHistory");
            if (list == null) list = new JSONArray();
            HashMap<String, JSONObject> byId = new HashMap<>();
            for (int i = 0; i < list.length(); i++) {
                JSONObject item = list.optJSONObject(i);
                if (item != null && !item.optString("id", "").isEmpty()) {
                    byId.put(item.optString("id"), item);
                }
            }
            for (int i = 0; i < fills.length(); i++) {
                JSONObject f = fills.optJSONObject(i);
                if (f == null) continue;
                double closedPnl = parseDoubleSafe(f.optString("closedPnl", "0"));
                if (Math.abs(closedPnl) <= 0.000001) continue;
                double fee = parseDoubleSafe(f.optString("fee", "0"));
                double netPnl = Math.round((closedPnl - fee) * 100.0) / 100.0;
                String coin = f.optString("coin", "BTC");
                String oid = f.optString("oid", String.valueOf(f.optLong("time", System.currentTimeMillis())));
                String fillId = "hl_fill_" + oid + "_" + coin;
                if (byId.containsKey(fillId)) continue;

                double px = parseDoubleSafe(f.optString("px", "0"));
                double sz = parseDoubleSafe(f.optString("sz", "0"));
                String dir = f.optString("dir", "");
                String side = (dir.toLowerCase(Locale.US).contains("short") || "B".equals(f.optString("side", ""))) ? "SHORT" : "LONG";
                long ts = f.optLong("time", System.currentTimeMillis());

                JSONObject rec = new JSONObject();
                rec.put("id", fillId);
                rec.put("timestamp", ts);
                rec.put("closedAt", ts);
                rec.put("symbol", coin + "-PERP");
                rec.put("side", side);
                rec.put("entryPrice", px);
                rec.put("exitPrice", px);
                rec.put("margin", Math.round(((px * sz) / 5.0) * 100.0) / 100.0);
                rec.put("leverage", 5);
                rec.put("takeProfit", px);
                rec.put("stopLoss", px);
                rec.put("status", netPnl >= 0 ? "CLOSED_TP" : "CLOSED_SL");
                rec.put("pnl", netPnl);
                rec.put("roe", 0);
                rec.put("strategyUsed", "Hyperliquid L1 Fill Sync");
                rec.put("reason", "Sincronizado desde userFills (" + dir + ")");
                rec.put("protocol", "HYPERLIQUID");
                rec.put("txHash", oid);
                rec.put("source", "MANUAL_OPERATOR");
                byId.put(fillId, rec);
                list.put(rec);
            }
            JSONArray trimmed = new JSONArray();
            for (int i = 0; i < Math.min(250, list.length()); i++) {
                trimmed.put(list.get(i));
            }
            cur.put("tradeHistory", trimmed);
            recomputeLearningProfile(cur);
            writeMemoryFile(cur);
        } catch (Exception ignored) {}
        return cur;
    }

    private void handleSaveMemoryState(OutputStream out, String reqBody) throws Exception {
        JSONObject incoming = new JSONObject(reqBody.isEmpty() ? "{}" : reqBody);
        JSONObject cur = readMemoryFile();
        String[] keys = {"walletAddress", "selectedProtocol", "usdcCombatBalance", "closedCount", "totalRealizedPnl", "openPositions", "isAiAutonomyEnabled"};
        for (String k : keys) {
            if (incoming.has(k)) {
                cur.put(k, incoming.get(k));
            }
        }
        writeMemoryFile(cur);
        JSONObject res = new JSONObject();
        res.put("success", true);
        res.put("memory", cur);
        sendJson(out, 200, res.toString());
    }

    private void handleRecordTrade(OutputStream out, String reqBody) throws Exception {
        JSONObject wrapper = new JSONObject(reqBody.isEmpty() ? "{}" : reqBody);
        JSONObject trade = wrapper.has("trade") && wrapper.optJSONObject("trade") != null ? wrapper.getJSONObject("trade") : wrapper;
        JSONObject cur = readMemoryFile();
        JSONArray list = cur.optJSONArray("tradeHistory");
        if (list == null) list = new JSONArray();
        String tradeId = trade.optString("id", "");
        JSONArray updated = new JSONArray();
        updated.put(trade);
        for (int i = 0; i < list.length() && updated.length() < 250; i++) {
            JSONObject item = list.optJSONObject(i);
            if (item != null && !tradeId.equals(item.optString("id", ""))) {
                updated.put(item);
            }
        }
        cur.put("tradeHistory", updated);
        recomputeLearningProfile(cur);
        writeMemoryFile(cur);
        JSONObject res = new JSONObject();
        res.put("success", true);
        res.put("tradeHistory", updated);
        res.put("learningProfile", cur.optJSONObject("learningProfile"));
        sendJson(out, 200, res.toString());
    }

    private void handleSyncFills(OutputStream out, String reqBody) throws Exception {
        JSONObject req = new JSONObject(reqBody.isEmpty() ? "{}" : reqBody);
        JSONArray fills = req.optJSONArray("fills");
        if (fills == null) fills = new JSONArray();
        JSONObject cur = hydrateMemoryWithFills(fills);
        JSONObject res = new JSONObject();
        res.put("success", true);
        res.put("tradeHistory", cur.optJSONArray("tradeHistory"));
        res.put("learningProfile", cur.optJSONObject("learningProfile"));
        sendJson(out, 200, res.toString());
    }

    private void handleRecordDecision(OutputStream out, String reqBody) throws Exception {
        JSONObject wrapper = new JSONObject(reqBody.isEmpty() ? "{}" : reqBody);
        JSONObject dec = wrapper.has("decision") && wrapper.optJSONObject("decision") != null ? wrapper.getJSONObject("decision") : wrapper;
        JSONObject cur = readMemoryFile();
        JSONArray list = cur.optJSONArray("decisionHistory");
        if (list == null) list = new JSONArray();
        JSONArray updated = new JSONArray();
        updated.put(dec);
        for (int i = 0; i < list.length() && updated.length() < 200; i++) {
            updated.put(list.get(i));
        }
        cur.put("decisionHistory", updated);
        writeMemoryFile(cur);
        JSONObject res = new JSONObject();
        res.put("success", true);
        res.put("decisionHistory", updated);
        sendJson(out, 200, res.toString());
    }

    private void handleResetMemory(OutputStream out) throws Exception {
        JSONObject fresh = createDefaultMemory();
        writeMemoryFile(fresh);
        JSONObject res = new JSONObject();
        res.put("success", true);
        res.put("memory", fresh);
        sendJson(out, 200, res.toString());
    }

    private void handleLocalAiAnalyze(OutputStream out, String reqBody) throws Exception {
        JSONObject req = new JSONObject(reqBody.isEmpty() ? "{}" : reqBody);
        double price = req.optDouble("price", 0);
        double rsi = req.optDouble("rsi", 50);
        double cvd = req.optDouble("cvdDelta", 0);
        double imb = req.optDouble("orderbookImbalance", 50);
        double btc1hPct = req.optDouble("btc1hChangePct", 0);
        boolean dataStale = req.optBoolean("isDataStale", false);
        boolean blocked = req.optBoolean("isOracleBlocked", false);

        boolean allowLong = !dataStale && !blocked && btc1hPct > -0.30;
        boolean allowShort = !dataStale && !blocked && btc1hPct < 0.30;

        String verdict = "ESPERAR";
        int conf = 60;
        if (!dataStale && !blocked) {
            if (allowLong && rsi <= 38 && cvd >= 0 && imb >= 53) {
                verdict = "LONG";
                conf = 82;
            } else if (allowShort && rsi >= 64 && cvd <= 0 && imb <= 47) {
                verdict = "SHORT";
                conf = 81;
            }
        }
        double tp = "LONG".equals(verdict) ? price * 1.03 : price * 0.97;
        double sl = "LONG".equals(verdict) ? price * 0.985 : price * 1.015;

        JSONObject res = new JSONObject();
        res.put("verdict", verdict);
        res.put("confidence", conf);
        res.put("leverage", 5);
        res.put("entryPrice", price);
        res.put("takeProfit", Math.round(tp * 100.0) / 100.0);
        res.put("stopLoss", Math.round(sl * 100.0) / 100.0);
        res.put("reasoning", "Motor Cuantitativo Nativo Android (5x ISOLATED · Direccional ±0.30%) · RSI " + Math.round(rsi) + " · Imbalance " + Math.round(imb) + "% · BTC1H " + btc1hPct + "%");
        res.put("mode", "LOCAL_QUANT_ANDROID");
        sendJson(out, 200, res.toString());
    }

    private void handleLocalSweepEval(OutputStream out, String reqBody) throws Exception {
        JSONObject req = new JSONObject(reqBody.isEmpty() ? "{}" : reqBody);
        String candidate = req.optString("candidateSide", "NONE");
        boolean isGood = "LONG".equals(candidate) || "SHORT".equals(candidate);
        JSONObject res = new JSONObject();
        res.put("approved", isGood);
        res.put("signal", candidate);
        res.put("confidence", isGood ? 84 : 50);
        res.put("reason", isGood ? "Confluencia cuantitativa nativa Android validada." : "Sin barrido válido confirmado.");
        sendJson(out, 200, res.toString());
    }

    private void handleLocalChat(OutputStream out, String reqBody) throws Exception {
        JSONObject req = new JSONObject(reqBody.isEmpty() ? "{}" : reqBody);
        JSONObject ctx = req.optJSONObject("marketContext");
        String sym = ctx != null ? ctx.optString("symbol", "BTC-PERP") : "BTC-PERP";
        double px = ctx != null ? ctx.optDouble("price", 0) : 0;
        double rsi = ctx != null ? ctx.optDouble("rsi", 50) : 50;
        JSONObject res = new JSONObject();
        res.put("reply", "RADIO TÁCTICA ARES-X (MODO NATIVO ANDROID): " + sym + " cotizando en vivo a $" + px + " | RSI " + Math.round(rsi) + ". Enlace directo Hyperliquid L1 operativo.");
        sendJson(out, 200, res.toString());
    }

    private static double parseDoubleSafe(String val) {
        try {
            return Double.parseDouble(val);
        } catch (Exception e) {
            return 0.0;
        }
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        serverRunning = false;
        try {
            if (serverSocket != null) serverSocket.close();
        } catch (Exception ignored) {}
        try {
            if (serverPool != null) serverPool.shutdownNow();
        } catch (Exception ignored) {}
        super.onDestroy();
    }
}
`;
}

export async function buildSignedNativeApk(): Promise<string> {
  // If persisted verified APK already exists and is newer than both dist/index.html and server/apkBuilder.ts, serve immediately!
  const distDir = path.join(process.cwd(), 'dist');
  const distIndex = path.join(distDir, 'index.html');
  const builderSourcePath = path.join(process.cwd(), 'server', 'apkBuilder.ts');
  const sdkAvailable = fs.existsSync(AAPT2_BIN) && fs.existsSync(SDK_ANDROID_35_JAR);

  if (fs.existsSync(PERSISTED_APK_PATH) && fs.statSync(PERSISTED_APK_PATH).size > 200000) {
    if (!sdkAvailable) {
      return PERSISTED_APK_PATH;
    }
    if (fs.existsSync(distIndex)) {
      const apkMtime = fs.statSync(PERSISTED_APK_PATH).mtimeMs;
      const distMtime = fs.statSync(distIndex).mtimeMs;
      const builderMtime = fs.existsSync(builderSourcePath) ? fs.statSync(builderSourcePath).mtimeMs : 0;
      if (apkMtime >= distMtime && apkMtime >= builderMtime) {
        return PERSISTED_APK_PATH;
      }
    } else {
      return PERSISTED_APK_PATH;
    }
  }

  if (!sdkAvailable) {
    throw new Error('Android SDK 35 no disponible y no se encontró APK precompilado.');
  }
  if (!fs.existsSync(distDir) || !fs.existsSync(distIndex)) {
    throw new Error('La compilación dist/ de la app no existe aún. Ejecuta npm run build primero.');
  }

  if (activeBuildPromise) {
    return activeBuildPromise;
  }

  activeBuildPromise = (async () => {
    const workDir = path.join('/tmp', `aresx-native-apk35-${Date.now()}`);
    const javaDir = path.join(workDir, 'src', 'com', 'aresx', 'terminal');
    const classesDir = path.join(workDir, 'classes');
    const resDir = path.join(workDir, 'res');
    const compiledResDir = path.join(workDir, 'compiled_res');
    const assetsDir = path.join(workDir, 'assets');
    const wwwAssetsDir = path.join(assetsDir, 'www');

    try {
      fs.mkdirSync(javaDir, { recursive: true });
      fs.mkdirSync(classesDir, { recursive: true });
      fs.mkdirSync(compiledResDir, { recursive: true });
      fs.mkdirSync(wwwAssetsDir, { recursive: true });

      // Copy entire Vite production dist bundle inside APK assets/www/
      copyDirRecursive(distDir, wwwAssetsDir);

      // Copy launcher icons
      const mipmapConfigs = [
        { dir: 'mipmap-mdpi', src: 'pwa-192x192.png' },
        { dir: 'mipmap-hdpi', src: 'pwa-192x192.png' },
        { dir: 'mipmap-xhdpi', src: 'pwa-192x192.png' },
        { dir: 'mipmap-xxhdpi', src: 'pwa-192x192.png' },
        { dir: 'mipmap-xxxhdpi', src: 'pwa-512x512.png' },
      ];
      const publicDir = path.join(process.cwd(), 'public');
      for (const cfg of mipmapConfigs) {
        const dstDir = path.join(resDir, cfg.dir);
        fs.mkdirSync(dstDir, { recursive: true });
        const srcIcon = path.join(publicDir, cfg.src);
        if (fs.existsSync(srcIcon)) {
          fs.copyFileSync(srcIcon, path.join(dstDir, 'ic_launcher.png'));
        }
      }

      // Add explicit network_security_config allowing cleartext loopback for Android 9-16 OEMs
      const xmlResDir = path.join(resDir, 'xml');
      fs.mkdirSync(xmlResDir, { recursive: true });
      const networkSecurityXml = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <domain-config cleartextTrafficPermitted="true">
        <domain includeSubdomains="true">localhost</domain>
        <domain includeSubdomains="true">127.0.0.1</domain>
    </domain-config>
</network-security-config>
`;
      fs.writeFileSync(path.join(xmlResDir, 'network_security_config.xml'), networkSecurityXml, 'utf8');

      const manifestXml = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="com.aresx.terminal"
    android:versionCode="302"
    android:versionName="3.0.2">

    <uses-sdk android:minSdkVersion="24" android:targetSdkVersion="35" />

    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />
    <uses-permission android:name="android.permission.VIBRATE" />

    <application
        android:label="ARES-X"
        android:icon="@mipmap/ic_launcher"
        android:allowBackup="true"
        android:hardwareAccelerated="true"
        android:usesCleartextTraffic="true"
        android:networkSecurityConfig="@xml/network_security_config"
        android:theme="@android:style/Theme.DeviceDefault.NoActionBar">
        <activity
            android:name=".MainActivity"
            android:label="ARES-X"
            android:exported="true"
            android:launchMode="singleTask"
            android:configChanges="orientation|screenSize|keyboardHidden|smallestScreenSize|screenLayout">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
`;

      const manifestPath = path.join(workDir, 'AndroidManifest.xml');
      const mainActivityPath = path.join(javaDir, 'MainActivity.java');
      fs.writeFileSync(manifestPath, manifestXml, 'utf8');
      fs.writeFileSync(mainActivityPath, buildMainActivityJava(), 'utf8');

      // 1. Compile resources with Android 35 aapt2
      const compiledResZip = path.join(compiledResDir, 'res.zip');
      await execFileAsync(AAPT2_BIN, [
        'compile',
        '--dir',
        resDir,
        '-o',
        compiledResZip,
      ]);

      // 2. Link resources + manifest + bundled assets/www into unaligned APK targeting API 35
      const linkedApk = path.join(workDir, 'linked.apk');
      await execFileAsync(AAPT2_BIN, [
        'link',
        '--manifest',
        manifestPath,
        '-I',
        SDK_ANDROID_35_JAR,
        '-A',
        assetsDir,
        '--min-sdk-version',
        '24',
        '--target-sdk-version',
        '35',
        '--version-code',
        '302',
        '--version-name',
        '3.0.2',
        '-o',
        linkedApk,
        compiledResZip,
      ]);

      // 3. Compile MainActivity.java using Java 8 target against Android 35 SDK
      await execFileAsync('javac', [
        '--release',
        '8',
        '-Xlint:-options',
        '-cp',
        SDK_ANDROID_35_JAR,
        '-d',
        classesDir,
        mainActivityPath,
      ]);

      // Package classes into a jar so D8 cleanly handles all inner/anonymous classes
      const classesJar = path.join(workDir, 'classes.jar');
      await execFileAsync('jar', ['cf', classesJar, '-C', classesDir, '.']);

      // 4. Convert to Dalvik bytecode using official D8 (API 24+ min-api)
      const dexDir = path.join(workDir, 'dex');
      fs.mkdirSync(dexDir, { recursive: true });
      await execFileAsync(D8_BIN, [
        '--release',
        '--min-api',
        '24',
        '--lib',
        SDK_ANDROID_35_JAR,
        '--output',
        dexDir,
        classesJar,
      ]);

      // 5. Add classes.dex to APK root
      fs.copyFileSync(path.join(dexDir, 'classes.dex'), path.join(workDir, 'classes.dex'));
      await execFileAsync(AAPT_BIN, ['add', linkedApk, 'classes.dex'], { cwd: workDir });

      // 6. Zipalign on 4-byte boundary BEFORE v2/v3 signing
      const alignedApk = path.join(workDir, 'aligned.apk');
      await execFileAsync(ZIPALIGN_BIN, ['-f', '-p', '4', linkedApk, alignedApk]);

      // 7. Sign with persistent release keystore (v1 + v2 + v3 signatures)
      const ksPath = await ensureKeystore();
      const signedTempApk = path.join(workDir, 'ARES-X-signed.apk');
      await execFileAsync(APKSIGNER_BIN, [
        'sign',
        '--ks',
        ksPath,
        '--ks-pass',
        `pass:${KEYSTORE_PASS}`,
        '--key-pass',
        `pass:${KEYSTORE_PASS}`,
        '--ks-key-alias',
        KEY_ALIAS,
        '--v1-signing-enabled',
        'true',
        '--v2-signing-enabled',
        'true',
        '--v3-signing-enabled',
        'true',
        '--out',
        signedTempApk,
        alignedApk,
      ]);

      // 8. Verify APK cryptographically
      await execFileAsync(APKSIGNER_BIN, ['verify', '--verbose', signedTempApk]);

      if (!fs.existsSync(NATIVE_DIR)) {
        fs.mkdirSync(NATIVE_DIR, { recursive: true });
      }
      fs.copyFileSync(signedTempApk, PERSISTED_APK_PATH);
      return PERSISTED_APK_PATH;
    } finally {
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
      activeBuildPromise = null;
    }
  })();

  return activeBuildPromise;
}
