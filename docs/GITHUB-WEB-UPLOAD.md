# GitHub 网页版更新步骤（0.3.0 同版号重打包）

前提：仓库里已上传过 0.3.0 源码，且已发过 `v0.3.0` Release。本次**不升版本号**，只做两件事：

1. **覆盖仓库源码**（把 `github-upload/SportsHub/` 里的改动文件重新传一遍，同名覆盖，历史提交保留）。
2. **替换 `v0.3.0` Release 的附件**（先删旧附件，再上传本次重新打的二进制；tag 保持不变）。

全程浏览器网页操作，不需要本机装 Git。源码进仓库，exe/zip/apk 只挂 Release 附件。

## 0. 本次准备清单

### 本地源码目录（覆盖上传）

`github-upload/SportsHub/`，顶层直接是 `web/ proxy/ pc/ mobile/ docs/ README.md .gitignore`，已剔除 `node_modules`、`build`、`.gradle`、`local.properties`、二进制与密钥。

### 本轮相对上一次 0.3.0 变动的文件（上传后重点核对）

| 路径 | 变更 |
| --- | --- |
| `web/赛事中心.html` | 足球技术统计队头（队徽＋队名）、全站比赛详情吸顶条、名单赛季口径按队匹配修复 |
| `pc/resources/赛事中心.html` | 同上（桌面壳内嵌副本） |
| `mobile/android/app/src/main/assets/index.html` | 同上（安卓壳内嵌副本） |
| `docs/CHANGELOG.md` | 新增「名单赛季口径修复」「比赛详情吸顶条与统计队头」「足球球位显示（评估结论：不做）」 |
| `docs/GITHUB-WEB-UPLOAD.md` | 本文件（0.3.0 重发步骤） |

版本相关文件**不变**：`pc/package.json` 仍 0.3.0，`mobile/android/app/build.gradle` 仍 versionCode 4 / versionName "0.3.0"。
根壳与三个公开壳副本 MD5 完全一致（`A44497E0C2D3F2296D8F43B5BB3373FE`），可作上传后的一致性判据。

### 本次二进制产物（挂 `v0.3.0` Release 附件）

| 文件 | 大小 | 用途 |
| --- | --- | --- |
| `releases/pc/SportsHub Setup 0.3.0.exe` | ~75.2 MB | NSIS 安装包（可选安装目录、建桌面快捷方式） |
| `releases/pc/SportsHub 0.3.0.exe` | ~74.9 MB | 单文件便携版，双击即用 |
| `releases/pc/SportsHub-0.3.0-pc.zip` | ~109.2 MB | 绿色免安装压缩包（解压即用） |
| `releases/mobile/SportsHub-0.3.0-mobile.apk` | ~1.34 MB | 安卓安装包（debug 签名，versionCode 4） |
| `github-upload/SportsHub-0.3.0-src.zip` | ~4.3 MB | 源码整包（不含依赖，克隆不便时的备用） |

`releases/pc/win-unpacked/` 是解包目录，不要上传。

## 1. 更新仓库源码（同名覆盖）

1. 浏览器打开仓库主页。
2. 点 **Add file** → **Upload files**。
3. 打开本地 `github-upload/SportsHub/`，把里面的内容拖进上传区（拖 `web`、`pc`、`mobile`、`proxy`、`docs`、`README.md`、`.gitignore`，不要把外层 `SportsHub` 整个套进去）。
4. 同名文件会显示为 modified（覆盖），新文件显示 added。文件多可分批传。
5. 页面底部 **Commit changes**：
   - 标题：`chore: 0.3.0 重打包（名单赛季口径 + 详情吸顶条 + 统计队头）`
   - 描述：`同版号重打包：足球统计队头、全站详情吸顶条、名单赛季数据按队匹配简称；版本号维持 0.3.0。`
   - 选 **Commit directly to the main branch**。

> 网页上传**只覆盖不删除**。本轮没有删文件，无需手动 Delete file。

## 2. 核对仓库内容

- `web/赛事中心.html` 打开后搜 `det-sticky`，能命中（说明吸顶条代码已进仓库）。
- `pc/package.json` 仍 `"version": "0.3.0"`；`mobile/android/app/build.gradle` 仍 `versionCode 4`、`versionName "0.3.0"`。
- 目录里**没有** `node_modules/`、`build/`、`.gradle/`、`local.properties`、`*.exe/*.zip/*.apk`。

## 3. 替换 v0.3.0 Release 附件

> 已发布 Release 的附件不能直接覆盖同名上传，必须**先删后传**。

1. 仓库主页右侧点 **Releases**，进入 `v0.3.0`。
2. 点右上 **Edit release**。
3. 在附件（Assets）列表里逐个点垃圾桶图标，删除旧的四件：`SportsHub Setup 0.3.0.exe`、`SportsHub 0.3.0.exe`、`SportsHub-0.3.0-pc.zip`、`SportsHub-0.3.0-mobile.apk`。
4. 保持 **Tag** 不动（仍是 `v0.3.0`），在 **Attach binaries** 区把本次新产物拖进去（此时同名已无冲突）：
   - `SportsHub Setup 0.3.0.exe`
   - `SportsHub 0.3.0.exe`
   - `SportsHub-0.3.0-pc.zip`
   - `SportsHub-0.3.0-mobile.apk`
5. 可顺手把 Release 说明补一段本轮改动（见 `docs/CHANGELOG.md` 的「0.3.0 · 2026-11-29 同版号重打包」一节）。
6. 点 **Update release**。

> 若想保留旧 0.3.0 二进制做对照：不要删附件，改为新建 tag（如 `v0.3.0-build2`）发新 Release 挂新产物，旧 `v0.3.0` 保持不动。两种做法二选一，不要在同一 Release 里留两套同名文件（GitHub 会拒绝重名）。

## 4. 验证下载后可用

- **Web**：浏览器打开 `web/赛事中心.html`，进任一比赛详情向下滚动，看顶部吸顶条（返回行＋双方队名＋比分＋比赛时间）；足球详情看「实时技术统计」上方的队徽队名。
- **PC**：装 `SportsHub Setup 0.3.0.exe`（或直接跑便携 exe / 解压 zip 里的 `SportsHub.exe`）；源码方式为 `cd pc && npm install && npm start`。
- **安卓**：装 `SportsHub-0.3.0-mobile.apk`（需允许未知来源）；源码方式用 Android Studio 打开 `mobile/android/` 或 `./gradlew assembleRelease`。
- **代理**：需要国内源时 `cd proxy && node server.js`，默认 `http://127.0.0.1:8787`。

## 5. 常见问题

- **上传后仍是旧内容？** 核对路径层级：`web/赛事中心.html` 必须正好落在仓库 `web/` 下；提交后点开文件搜 `det-sticky` 确认。
- **附件传不动（大文件）？** `SportsHub-0.3.0-pc.zip` 约 109 MB，网页拖拽易超时。可改用命令行补传：`gh release upload v0.3.0 "SportsHub-0.3.0-pc.zip" --clobber`（需已 `gh auth login`），或先挂安装包＋便携版＋APK，绿色包稍后补。
- **同名附件上传报冲突？** 说明第 3 步旧附件没删干净，回 Edit release 删除后再传。
- **`gh` 单文件覆盖**：`gh release upload v0.3.0 <文件> --clobber`，效果等同网页删了再传。
- **依赖不入库**：`node_modules`、`.gradle`、`build` 均已被 `.gitignore` 与源码包剔除；拉代码后 PC 需 `npm install`。
- **密钥**：`*.keystore/*.jks` 禁止入库；当前 APK 为 debug 签名，正式发布前换自有 release 密钥。

## 6. 版本号约定（后续沿用）

- 优化阶段**先不打包**，等明确下达打包命令再出二进制。
- 版本号按更新体量定级：修订/小改动 → 第三位（patch，如 0.3.1）；功能/联赛级更新 → 第二位（minor，如 0.4.0）；整体体制/架构重构 → 第一位（major，如 1.0.0）。
- 同版号重打包（如本轮的 0.3.0 → 0.3.0 重发）：沿用第 1～3 节，Release 附件先删后传；若需保留旧二进制，则另建 tag（如 `v0.3.0-build2`）。
