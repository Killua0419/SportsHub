# Sports Hub 本地/云端代理服务

## 用途

前端页面（网页、Electron、手机 WebView）受浏览器跨域策略限制，只能直连开放 CORS 的公开 JSON（如 ESPN）。国内公开源**不开放跨域头**，页面内直接请求会被拦截。本服务在本机（或部署到后端）代为请求上游公开数据，解析成前端统一结构后返回，并补上 CORS 头，供各端共用。

> 合规边界：仅请求公开免费、可公开访问的数据；不携带登录态，不抓取付费/受限内容。

## 运行环境

- Node.js 18+（内置 `http` / `fetch`，无第三方依赖，无需 `npm install`）

## 启动

```bash
cd proxy
node server.js
# 默认监听 http://127.0.0.1:8787
# 自定义端口：
PROXY_PORT=9000 node server.js
# 对外提供服务时监听所有网卡（公网部署）：
PROXY_HOST=0.0.0.0 PROXY_PORT=8787 node server.js
```

### HTTPS（可选，二选一）

**方式一：Node 直挂证书（内置 TLS）。** 同时提供证书与私钥环境变量即自动起 `https`；值可以是 PEM 文件路径，也可以是内联 PEM 文本（含 `-----BEGIN`）：

```bash
PROXY_HOST=0.0.0.0 PROXY_PORT=8787 \
PROXY_TLS_CERT=/etc/letsencrypt/live/你的域名/fullchain.pem \
PROXY_TLS_KEY=/etc/letsencrypt/live/你的域名/privkey.pem \
node server.js
```

**方式二：反代终结 TLS。** Node 保持纯 `http`，由 Nginx / Caddy 在 443 终结 HTTPS 并反代到 8787；此场景无需配置 `PROXY_TLS_*`。

> 两种方式都不要在公网直接暴露明文 `http` 域名。配了 TLS 后响应会自动带上 `Strict-Transport-Security`。

### 访问限流（内置内存固定窗口）

零第三方依赖，按客户端 IP 分三档限流，超限返回 `429 Too Many Requests` 与 `Retry-After` 头；重启后计数清零。

| 档位 | 端点 | 额度（每分钟·IP） |
|---|---|---|
| `auth` | `/proxy/account/register`、`/proxy/account/login` | 10 次 |
| `sync` | `/proxy/account/sync`（GET/POST） | 60 次 |
| `public` | 其余 `/proxy/**` 赛事公开端点 | 120 次 |

客户端 IP 优先取 `X-Forwarded-For` 首段（反代场景），否则取连接地址。**用反代时需把真实 IP 透传给后端**（Nginx 配置 `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`），否则限流会把所有用户识别成反代 IP。

健康检查 `GET /` 与 `OPTIONS` 预检不纳入限流。


健康检查：`GET http://127.0.0.1:8787/` → `{ "ok": true, "service": "sports-hub-proxy" }`

模块两用：被 Electron 主进程 `require` 时导出 `startProxy(port)`，不自行监听；直接 `node server.js` 时自行启动。

## 端点

| 端点 | 说明 | 上游 |
|---|---|---|
| `GET /proxy/games/all` | 赛程聚合：内部并发拉取腾讯各联赛、WCBA、斯诺克等源，按 id 去重后一次性返回；单源 3s 超时降级，代理侧 30s 短缓存 | 多源并发聚合 |
| `GET /proxy/tencent/games?league=<id>` | 腾讯赛程/比分（统一 game[]） | 腾讯体育 feeds |
| `GET /proxy/tencent/league?league=<id>` | 腾讯积分榜 + 赛程表 | 腾讯体育排名 / feeds |
| `GET /proxy/tencent/game?mid=<联赛ID:比赛ID>` | 单场名单 / 技术统计 / 事件流（league 可省略，按 mid 前缀反查） | 腾讯体育单场统计 / 详情 |
| `GET /proxy/wcba/games` | WCBA 赛程/比分（旧官网回退） | WCBA 公开数据接口 |
| `GET /proxy/wcba/league` | WCBA 积分榜 + 赛程表 | 同上 |
| `GET /proxy/cba/games`、`/proxy/cba/league` | 旧官网 CBA 端点（保留备用，前端当前走腾讯） | CBA 旧官网 |
| `GET /proxy/raw?url=<上游URL>` | 通用转发（备用，原样回传上游 body） | 任意公开 URL |

响应统一为 `{ "ok": true, "data": ... }`；上游失败返回 `502` 与 `{ "ok": false, "error": ... }`。代理侧带短缓存。

## 与前端的关系

- 前端 `ProxyAdapter` / `TencentAdapter` 请求本服务；代理基址在「设置 → 通用 → 代理服务地址」配置，默认 `http://127.0.0.1:8787`。
- ESPN 直连为主源；ESPN 未覆盖的国内联赛由代理回退，腾讯适配器覆盖 CBA、足球、网球相关项目。
- 切换到云端部署时，把前端代理地址改成云端域名即可，前端代码无需改动。

## 当前数据范围与限制

- **腾讯源**：CBA 赛程/比分/名单/个人统计；足球五大联赛、中超、欧冠积分榜与赛程；网球 ATP 等赛程。日职联、WTA、美网/温网/法网赛事 ID 待有赛程时补录。
- **WCBA**：今日赛程、比分、积分榜；完整历史赛程端点待补充。
- 腾讯源暂无投篮坐标与逐回合动作流；部分名单/事件字段随上游开放程度补充。

## 跨端说明

- PC 端：Electron 主进程启动时内嵌拉起本服务（`proxy.js`），或由用户手动 `node server.js`。
- 手机端：WebView 内无法运行 Node，需把本服务部署到可公网访问的后端，并在设置里填云端地址。

## 账号与跨设备同步

同一账号在手机 / PC / 网页多台设备登录后，关注、浏览历史、赛事预测、预测参照在设备间同步；**账号之间数据相互隔离，不做跨用户互通**。

| 端点 | 方法 | 说明 |
|---|---|---|
| `/proxy/account/register` | POST | 注册：body `{name, pass}`，返回 `{name, token}`；重名 409 |
| `/proxy/account/login` | POST | 登录：body `{name, pass}`，返回 `{name, token}`；凭证错误 401 |
| `/proxy/account/sync?token=` | GET | 拉取本账号云端快照 |
| `/proxy/account/sync` | POST | 上传本机快照；服务端按**时间戳最新优先 + 条目并集**合并到云端，多设备交替上传互不覆盖 |

快照结构：`{ follows:[], history:[], predict:{}, predictRef:{}, ts }`。

数据落盘在 `data/` 目录：
- `data/accounts.json`：账号（昵称、加盐密码哈希、云端快照）；
- `data/secret.key`：签名密钥，**首次启动自动生成并持久化**；服务器重启/更新后已登录设备不掉线。请勿删除，删除后所有 token 失效需重新登录。

## 云端部署（VPS，同账号跨设备同步）

### 1. 环境要求
- 一台可公网访问的 Linux VPS，Node.js 18+，无第三方依赖、无需 `npm install`。

### 2. 上传文件
把 `proxy/server.js` 放到服务器某目录（例如 `/opt/sports-hub/proxy/`）。`data/` 目录首次启动会自动创建；如需保留历史账号，一并备份上传旧的 `data/`。

### 3. 启动并监听公网
默认只监听 `127.0.0.1`（本机回环）。对外提供服务时把监听地址改为 `0.0.0.0`：

```bash
cd /opt/sports-hub/proxy
# 监听所有网卡，端口 8787
PROXY_HOST=0.0.0.0 PROXY_PORT=8787 node server.js
```

后台常驻（任选其一）：

```bash
# nohup
PROXY_HOST=0.0.0.0 PROXY_PORT=8787 nohup node server.js > proxy.log 2>&1 &

# 或 PM2
pm2 start server.js --name sports-hub-proxy --env PROXY_HOST=0.0.0.0 --env PROXY_PORT=8787
pm2 save && pm2 startup
```

### 4. 网络放行
- 云厂商安全组 / 防火墙放行对应端口（如 8787）；
- 建议用 Nginx 反向代理到 80/443 并配 HTTPS 域名，前端填 `https://你的域名`，避免明文 HTTP 与混合内容拦截。

### 5. 前端接入
在各端「设置 → 通用 → 代理服务地址」填入云端地址：
- 直连：`http://服务器公网IP:8787`
- 域名反代：`https://你的域名`

之后在任一设备注册/登录，其他设备登录同一账号即自动拉取并合并本机与云端数据。

### 6. 运维注意
- 定期备份 `data/accounts.json` 与 `data/secret.key`；
- 内置可选 HTTPS（直挂证书或反代终结 TLS）与分档访问限流，见上文「HTTPS」「访问限流」两节；
- 当前密码为加盐 SHA-256，token 为长期 HMAC 令牌；公网长期运行可再评估短期 token / 刷新令牌机制。

