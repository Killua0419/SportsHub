package com.sportshub.app;

import android.app.Activity;
import android.os.Build;
import android.os.Bundle;
import android.view.KeyEvent;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/**
 * 赛事中心 手机端壳。
 *
 * 结构：WebView 加载 assets/index.html（与 PC 端同一份前端），
 *      前台 JS 负责界面与解析，本地 8787 端口由 ProxyService 提供上游转发。
 */
public class MainActivity extends Activity {

    private WebView web;
    private ProxyService proxy;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        /* 先起本地代理，页面加载时即可用；8787 被占则退回 8788 并同步给前端 */
        int port = 8787;
        proxy = new ProxyService();
        try {
            proxy.start(port);
        } catch (Exception e) {
            try {
                port = proxy.start(8788);
            } catch (Exception e2) {
                port = 0;
            }
        }

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        try {
            s.setAllowFileAccessFromFileURLs(true);
            s.setAllowUniversalAccessFromFileURLs(true);
        } catch (Throwable ignore) {}
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        }
        s.setUserAgentString("Mozilla/5.0 (Linux; Android 13; Pixel 6) AppleWebKit/537.36 "
                + "(KHTML, like Gecko) Chrome/126.0.6478.234 Mobile Safari/537.36");
        s.setSupportZoom(false);
        s.setTextZoom(100);
        web.setWebViewClient(new WebViewClient());
        web.setBackgroundColor(0xFF0B0818);

        /* 端口不是默认值时，通过查询参数告诉前端换地址 */
        String url = "file:///android_asset/index.html";
        if (port > 0 && port != 8787) url += "?proxyPort=" + port;
        web.loadUrl(url);
        setContentView(web);
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK && web != null && web.canGoBack()) {
            web.goBack();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    protected void onDestroy() {
        if (proxy != null) proxy.stop();
        if (web != null) {
            web.stopLoading();
            web.destroy();
        }
        super.onDestroy();
    }
}
