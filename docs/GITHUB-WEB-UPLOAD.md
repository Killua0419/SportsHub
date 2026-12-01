# 0.4.1 上传 GitHub 操作指南（网页版，无需 Git 命令）

全程在浏览器里完成，两件事：**上传源码**、**发 Release 挂安装包**。

---

## 一、准备

1. 把 `SportsHub-0.4.1-src.zip` 解压，得到 `SportsHub` 文件夹。
2. 里面应该是这些内容（先点开核对一眼）：

```
SportsHub/
├─ 赛事中心.html            ← 前端唯一真源，581,348 B
├─ README.md
├─ .gitignore
├─ check_syntax.js
├─ docs/
│   ├─ CHANGELOG.md
│   └─ GITHUB-WEB-UPLOAD.md
├─ app-release/
│   ├─ pc/   main.js / preload.js / proxy.js / package.json
│   └─ mobile/   android/ （Kotlin 源码 + Gradle 配置）
└─ proxy/    server.js / start-proxy.bat
```

3. 安装包（Release 附件）单独放着，共 4 个：

| 文件 | 大小 | 用途 |
| --- | --- | --- |
| `SportsHub-Setup-0.4.1.exe` | 约 74.9 MB | 安装版（可选安装目录） |
| `SportsHub-0.4.1-portable.exe` | 约 74.7 MB | 便携版，双击即用不写注册表 |
| `SportsHub-0.4.1-pc.zip` | 约 103 MB | 绿色解压包，解压后跑 `SportsHub.exe` |
| `SportsHub-0.4.1.apk` | 约 0.24 MB | 安卓安装包（自带本地代理，无需电脑） |

---

## 二、上传源码（覆盖旧版）

1. 打开仓库主页（`https://github.com/你的账号/你的仓库`）。
2. 点右上 **Add file → Upload files**。
3. 打开解压出来的 `SportsHub` 文件夹，**全选里面的内容**（不是选 SportsHub 文件夹本身），拖进网页虚线框。
   - 拖文件夹是支持的：`app-release`、`docs`、`proxy` 会整目录上传，层级保持原样。
   - 已有同名文件会提示覆盖，选择覆盖即可。
4. 页面下方 Commit changes：
   - 提交信息填 `0.4.1: 可观看按钮截断/我的页隐藏登录/赛程并发取数提速`
   - 选 Commit directly to the `main` branch
   - 点绿色 **Commit changes**
5. 等进度条走完（103 MB 的安装包**不要**在这一步上传，源码只有 5 MB 左右，很快）。

### 上传后核对

在仓库根目录应该能看到 `赛事中心.html`、`README.md`、`docs`、`app-release`、`proxy` 五项。点进 `app-release/pc`，四个文件都在；点进 `app-release/mobile`，能看到 `android` 目录。

---

## 三、发 Release（挂 4 个安装包）

1. 仓库右侧 **Releases** → **Create a new release**（或地址栏直接进 `/releases/new`）。
2. 填写：
   - **Choose a tag**：输入 `v0.4.1`，点 “Create new tag: v0.4.1 on publish”
   - **Target**：`main`
   - **Release title**：`赛事中心 Sports Hub v0.4.1`
   - **Describe this release**：粘贴下面这段

```
打磨23：三处修复

1. 详情页「可观看」站点行：PC 端宽度不足导致最后一个站点按钮被裁成半截空框，已改为自动换行显示，7 个站点按钮完整可见。
2. 「我的」页暂时隐藏登录/注册表单：只保留访客卡片、关注、浏览历史与偏好；账号与云端同步逻辑保留，需要时一个开关即可恢复。
3. 赛程页并发取数提速：各数据源由串行改为并发，首屏先出骨架再渐进填充。冷缓存首次进入首个联赛块 2.6–5 秒（原 25–35 秒），20 秒内可到 11–13 个联赛块；二次进入 3 秒全量。

安装包说明
- SportsHub-Setup-0.4.1.exe：Windows 安装版（可自选安装目录）
- SportsHub-0.4.1-portable.exe：Windows 便携版，双击即用
- SportsHub-0.4.1-pc.zip：Windows 绿色解压包，解压后运行 SportsHub.exe
- SportsHub-0.4.1.apk：安卓安装包

Windows 内嵌数据代理会随软件自动启动（默认 127.0.0.1:8787，被占用时自动切 8788）。
```

3. 把 4 个安装包拖进 **Attach binaries** 区域（一次可拖多个，单个上限 2 GB，没问题）。
4. 等 4 个附件都显示成链接（`pc.zip` 最大，传得久一点）。
5. 点 **Publish release**。

发布后页面会呈现：左侧自动生成的源码 zip/tar.gz，下方是你传的 4 个附件。

---

## 四、常见问题

**上传时报 “Yowza, that’s a big file”**
说明把安装包拖进了源码上传区。源码仓库只放代码；安装包走 Release 附件。

**上传后中文文件名乱码或丢失**
GitHub 网页上传对中文名是支持的。若有文件没上去，单独再传一次该文件即可。

**想改 Release 描述或补附件**
进 Releases → 点该版本 → 右上 Edit release，改完 Update release；附件可直接追加。

**要不要传 node_modules / dist**
不要。已在 `.gitignore` 中排除，源码包也没带。

**APK 想自己重新打**
需要 JDK 17 + Android SDK（build-tools 34 + platform android-34），`cd app-release/mobile/android` 后执行 `powershell -File build.ps1 -Jdk "…\jdk17" -Sdk "…\sdk"`，产物在 `build\SportsHub-0.4.1.apk`；脚本走 aapt2+javac+d8+zipalign+apksigner，不依赖 Gradle。
