# 赛事中心 · Sports Hub

多端体育赛事聚合客户端：一个单文件前端 + 两个原生壳（PC Electron / Android WebView），加一个本地数据代理。

## 目录结构

```
赛事中心.html                  前端唯一真源（内嵌全部样式/脚本/多语言）
app-release/pc/                PC 端 Electron 壳
    main.js                    主进程：窗口、内嵌代理自启、观看页白名单新窗口
    preload.js                 暴露 window.__sportsHubShell（ensureProxy / openWatch）
    proxy.js                   内嵌代理服务实现（导出 startProxy(port)）
    package.json               依赖与 electron-builder 打包配置
app-release/mobile/android/    安卓端独立壳（WebView + 自带本地代理，无 Gradle 也可构建）
    app/src/main/assets/       前端副本 index.html + 代理脚本（proxy-mobile.js 由 proxy.js 生成）
    app/src/main/java/         MainActivity.java / ProxyService.java（127.0.0.1:8787 转发 + CBA 解密）
    build.ps1                  aapt2 + javac + d8 + zipalign + apksigner 全链路构建脚本
proxy/server.js                独立代理服务（等同 proxy.js），可手动 node server.js
proxy/start-proxy.bat          Windows 手动拉起代理
check_syntax.js                前端脚本块语法自检：node check_syntax.js
```

## 数据代理

前端在 `file://` 下受 CORS 限制，所有官网直连请求统一走本机代理：

- 默认 `http://127.0.0.1:8787`，被占用时 PC 壳自动切 `8788`
- 探活：`GET http://127.0.0.1:8787/` → `{ok:true,service:"sports-hub-proxy"}`
- PC 端启动即自启，无需手动跑 bat；手机端不依赖电脑，App 内自带 `ProxyService` 监听 127.0.0.1:8787（被占用时退 8788，并通过 `?proxyPort=` 告知前端），数据解析逻辑随前端脚本一起跑在 WebView 里

## 构建

PC（Windows x64，产物在 `app-release/pc/dist/`）：

```bash
cd app-release/pc
npm install
npx electron-builder --win --x64
```

国内网络可加镜像变量：

```powershell
$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/"
```

安卓（需 JDK 17 + Android SDK build-tools 34 + platform android-34；工程为手工构建链，不依赖 Gradle，产物在 `app-release/mobile/android/build/`）：

```powershell
cd app-release/mobile/android
powershell -File build.ps1 -Jdk "C:\path\to\jdk17" -Sdk "C:\path\to\sdk"
```

签名用工程内 `sportshub-debug.keystore`（口令 `sportshub2024`，alias `sportshub`），仅供自测分发。

## 前端自检

改任何前端代码后先跑：

```bash
node check_syntax.js
```

期望输出 `script blocks: 2 errors: 0`。

## 版本

当前 0.4.1，变更见 `docs/CHANGELOG.md`。
