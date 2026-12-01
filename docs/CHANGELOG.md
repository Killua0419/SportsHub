# 更新记录

## 0.4.1

打磨23 三项修复，前端唯一真源 `赛事中心.html` 从 578,716 B 更新为 581,348 B。

1. **详情页「可观看」行按钮截断**
   - 现象：PC 端 1520 宽下，`#game-detail` 两栏 grid 里 `.watch-row` 不在 `grid-column:1/-1` 清单内，行宽只有 572px，而 7 个站点按钮内容总宽 684px，最后一个「说球帝」被裁成半截空框。
   - 修复：`.watch-row` 由横向滚动改为 `flex-wrap:wrap; overflow:hidden`，并把 `#game-detail .watch-row` 加入跨栏清单。1520 宽行宽 1164，7 个按钮完整；390 宽分三排不截断。

2. **「我的」页暂时隐藏登录/注册表单**
   - 新增开关常量 `ME_ACCT_UI = false`，访客态不再渲染昵称/密码输入框与登录/注册按钮，只保留访客卡片、关注、浏览历史、偏好与数据源。
   - 账号、云端同步、登出逻辑全部保留；登录入口绑定处本就判空，不报错。恢复时把 `ME_ACCT_UI` 改回 `true` 即可。

3. **赛程页并发取数提速**
   - `SportsProvider.getLeague(id)` 各数据源由串行 await 改为 `Promise.all` 并发，单源加 `Promise.race` 超时（38s），首个非空结果为主源、其余并入 extras；代理离线时直接跳过 proxy 源。
   - `checkProxy()` 首次探活超时从 2.5s 降到 1.2s，失败仅在有 PC 壳时请壳拉起并复探一次，不再无壳连打三次。
   - `_loadSummary()` 每个联赛独立 42s 上限，已到区块实时回调、最多每 2.5s 重绘一次；`renderSchedule()` 抽出 `paint()`，离线或未到数据时先画骨架再渐进填充。
   - 实测（冷缓存）：首个联赛块 2.6–5s（原 24.5–34.5s），20s 内到 11–13 个联赛块；二次进入（有缓存）3s 全量；代理离线 1.8s 出红条骨架。

4. 「我的 → 关于」版本号从 0.3.0 更正为 0.4.1（简/繁/英三语）。

5. **手机端重建为独立版（架构变更）**
   - 原安卓端依赖手工移植的原生代理（Kotlin），本轮改为「WebView 壳 + 壳内自带代理」：`ProxyService` 只做 127.0.0.1:8787 的原始转发（`/proxy/raw`，支持 referer / gzip / GB18030 兜底编码 / CBA 报文 AES-128-ECB 解密），全部解析逻辑随前端脚本 `proxy-mobile.js` 跑在页面内，不依赖电脑上的 PC 端。
   - `proxy-mobile.js` 由 `app-release/pc/proxy.js` 第 149–1528 行（纯解析逻辑）自动抽取 + `proxy-mobile-wrapper.js`（raw 请求转发与约 20 条路由分发）拼装生成，PC/手机共用同一套解析代码，避免两端行为漂移。
   - 前端副本 `assets/index.html` 在 `_proxyJson` 处优先走 `window.MobileProxy.handle(path)`，取不到再回落原 XHR 直连。
   - 构建改为 `aapt2 + javac + d8 + zipalign + apksigner` 手工链路（`build.ps1`），无需 Gradle；APK 0.24 MB，versionCode 6 / versionName 0.4.1 / targetSdk 34 / minSdk 21。
   - 实测：赛程页 7.6s 出 11 个联赛块（WCBA/英超/西甲/德甲/CBA/意甲/欧冠/ATP/中超/NBA/NCAA），`/proxy/games/all` 聚合返回 76 场，腾讯英超 9 场、CBA 官网 490 场均正常。


## 0.4.0

- 打磨21：多语言文本修复（联赛英文名、日期格式化、文档标题与 html lang、时区英文名、排名标签）；预测「判断依据」折叠面板；代理离线红条。
- 打磨22：PC 壳启动即自启内嵌代理（8787 被占切 8788，失败重试），前端 `checkProxy()` 改为「ping → 请壳启动 → 重试 → 缓存 8s」并加 8s 周期探活；首发名单按官方公布时间规则刷新；预测核心球员块支持按赛季排名预判。
- 打包：Setup / 便携版 / pc.zip / APK。

## 0.3.0

- 赛程页状态/时间/队名三维排序并本地记忆；绿台记并入斯诺克跨源互补；中超 CFL 官网与 MLB statsapi 适配器；NBA 详情页首屏骨架与增量刷新。
