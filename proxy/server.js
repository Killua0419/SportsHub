/* =====================================================================
 * Sports Hub 独立本地代理服务（零第三方依赖，Node 18+ 内置 http/fetch）
 *
 * 作用：前端（网页 / Electron WebView / 手机 WebView）受浏览器跨域策略限制，
 *       无法直连不开放 CORS 的国内公开源；本服务在本机（或部署到后端）代为
 *       请求上游公开 JSON，解析成前端统一结构后返回，并补上 CORS 头。
 *
 * 上游均为公开免费、可公开访问的数据；不携带登录态、不抓取付费内容。
 *
 * 启动：  node server.js            （默认端口 8787）
 * 端口：  环境变量 PROXY_PORT=9000 node server.js
 * 健康检查： GET http://127.0.0.1:8787/
 *
 * 端点（返回前端统一结构，与内置 ESPN 适配器输出对齐）：
 *   GET /proxy/cba/games     CBA 赛程/比分（game[]）
 *   GET /proxy/cba/league    CBA 积分榜 + 赛程表
 *   GET /proxy/wcba/games    WCBA 赛程/比分（game[]）
 *   GET /proxy/wcba/league   WCBA 积分榜 + 赛程表
 *   GET /proxy/raw?url=<上游URL>  通用转发（备用，原样回传上游 body）
 * ===================================================================== */

const http = require('http');
const https = require('https');
const { URL } = require('url');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/* ----------------------------- 账号与云端快照（最简本地落盘） ----------------------------- */
const DATA_DIR = path.join(__dirname, 'data');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
const SECRET_FILE = path.join(DATA_DIR, 'secret.key');
/* 签名密钥落盘持久化：服务器重启/更新后已签发 token 仍有效，无需全员重登 */
function loadSecret() {
  try { if (fs.existsSync(SECRET_FILE)) { const s = fs.readFileSync(SECRET_FILE, 'utf8').trim(); if (s) return s; } } catch (e) { /* 损坏则重新生成 */ }
  const s = crypto.randomBytes(16).toString('hex');
  try { if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(SECRET_FILE, s); } catch (e) { /* 落盘失败则仅本次进程有效 */ }
  return s;
}
const ACCT_SECRET = loadSecret();
function loadAccounts() {
  try { if (fs.existsSync(ACCOUNTS_FILE)) return JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8')); } catch (e) { /* 损坏则重置 */ }
  return {};
}
let accounts = loadAccounts();
function saveAccounts() {
  try { if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts, null, 2)); } catch (e) { /* 落盘失败不阻断赛事代理 */ }
}
function hashPass(salt, pass) { return crypto.createHash('sha256').update(salt + ':' + pass).digest('hex'); }
function makeToken(name) { return crypto.createHmac('sha256', ACCT_SECRET).update(name).digest('hex'); }
function tokenName(token) { for (const n of Object.keys(accounts)) { if (makeToken(n) === token) return n; } return null; }
function emptySnapshot() { return { follows: [], history: [], predict: {}, predictRef: {}, ts: 0 }; }
function _ts(x) { return (x && x.ts) || 0; }
function _followKey(f) { return (f && f.type) + ':' + (f && f.id); }
function _normName(n) { return String(n || '').replace(/\s+/g, '').replace(/(俱乐部|篮球队|男篮|女篮|队)$/, ''); }
/* 云端与上传快照按时间戳最新优先 + 条目并集合并：同一账号多台设备交替上传互不覆盖 */
function mergeSnapshot(cloud, incoming) {
  cloud = cloud || emptySnapshot(); incoming = incoming || {};
  const out = emptySnapshot();
  // 关注：按 type:id 并集，同键取 ts 大的
  const mapF = {};
  (cloud.follows || []).forEach(f => mapF[_followKey(f)] = f);
  (incoming.follows || []).forEach(f => { const k = _followKey(f); if (!mapF[k] || _ts(f) > _ts(mapF[k])) mapF[k] = f; });
  out.follows = Object.values(mapF);
  // 历史：按 kind:id 并集，同键取 ts 大的，保留最近 30 条
  const mapH = {};
  (cloud.history || []).forEach(h => mapH[(h && h.kind) + ':' + (h && h.id)] = h);
  (incoming.history || []).forEach(h => { const k = (h && h.kind) + ':' + (h && h.id); if (!mapH[k] || _ts(h) > _ts(mapH[k])) mapH[k] = h; });
  out.history = Object.values(mapH).sort((a, b) => _ts(b) - _ts(a)).slice(0, 30);
  // 预测：按比赛 id 并集，同键取 ts 大的
  const lp = {};
  Object.keys(cloud.predict || {}).forEach(k => lp[k] = cloud.predict[k]);
  Object.keys(incoming.predict || {}).forEach(k => { const c = incoming.predict[k]; if (!lp[k] || _ts(c) > _ts(lp[k])) lp[k] = c; });
  out.predict = lp;
  // 参照桶：按队名合并近况条目（对手去重，ts 新者覆盖），保留近 10 场
  const lr = {};
  Object.keys(cloud.predictRef || {}).forEach(k => lr[k] = cloud.predictRef[k]);
  Object.keys(incoming.predictRef || {}).forEach(k => {
    const cb = incoming.predictRef[k]; if (!cb) return;
    const cur = lr[k] || { hash: '', games: [] };
    const games = (cur.games || []).slice();
    (cb.games || []).forEach(x => {
      const i = games.findIndex(y => _normName(y.opp) === _normName(x.opp));
      if (i >= 0) { if (_ts(x) > _ts(games[i])) games[i] = x; } else games.push(x);
    });
    games.sort((a, b) => _ts(b) - _ts(a));
    lr[k] = { hash: cur.hash || cb.hash || '', games: games.slice(0, 10) };
  });
  out.predictRef = lr;
  out.ts = Date.now();
  return out;
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''; req.on('data', c => { raw += c; if (raw.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

/* ----------------------------- 访问限流（内存固定窗口，零第三方依赖） ----------------------------- */
/* 分三档：注册/登录防撞库刷注册；账号快照中等；赛事公开 GET 宽松。重启后计数清零。 */
const RATE_LIMITS = {
  auth:   { windowMs: 60000, max: 10 },
  sync:   { windowMs: 60000, max: 60 },
  public: { windowMs: 60000, max: 240 }
};
const rateBuckets = new Map(); // `${bucket}:${ip}` -> { bucket, start, count }
function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) { const first = String(xff).split(',')[0].trim(); if (first) return first; }
  const addr = (req.socket && req.socket.remoteAddress) || '';
  return addr.replace(/^::ffff:/, '');
}
function rateCheck(bucket, req) {
  const cfg = RATE_LIMITS[bucket];
  if (!cfg) return { ok: true };
  const key = bucket + ':' + clientIp(req);
  const now = Date.now();
  let b = rateBuckets.get(key);
  if (!b || now - b.start >= cfg.windowMs) { b = { bucket, start: now, count: 0 }; rateBuckets.set(key, b); }
  b.count += 1;
  if (b.count > cfg.max) {
    return { ok: false, retryAfter: Math.max(1, Math.ceil((cfg.windowMs - (now - b.start)) / 1000)) };
  }
  return { ok: true };
}
/* 定期回收过期限流桶，避免长时间运行内存膨胀 */
const _rateTimer = setInterval(() => {
  const now = Date.now();
  for (const [k, b] of rateBuckets) { if (now - b.start >= RATE_LIMITS[b.bucket].windowMs) rateBuckets.delete(k); }
}, 5 * 60000);
if (_rateTimer.unref) _rateTimer.unref();

/* ----------------------------- 可选 TLS（HTTPS） ----------------------------- */
/* 证书/私钥走环境变量：值为 PEM 文件路径，或直接内联 PEM 文本（含 -----BEGIN）。
   两者都提供才起 https；否则保持 http（本机回环，或交由 Nginx/Caddy 反代终结 TLS）。 */
function readPemEnv(name) {
  const v = process.env[name];
  if (!v) return null;
  if (v.includes('-----BEGIN')) return v;
  try { return fs.readFileSync(v, 'utf8'); } catch (e) { return null; }
}
const TLS_CERT = readPemEnv('PROXY_TLS_CERT');
const TLS_KEY = readPemEnv('PROXY_TLS_KEY');
const USE_TLS = !!(TLS_CERT && TLS_KEY);

const PORT = Number(process.env.PROXY_PORT || 8787);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.234 Safari/537.36';

/* 上游公开端点（如需切换赛季/赛事，只改这里） */
const UPSTREAM = {
  cbaSchedule: 'https://server.cbaleague.com/home/home_schedules',
  cbaData:     'https://data-server.cbaleague.com',
  wcbaToday:   'https://www.cba.net.cn/datahub/cbamatch/home/todaymatches?competitionId=56',
  wcbaRank:    'https://www.cba.net.cn/datahub/cbamatch/home/matchoutrank?competitionId=56&seasonId=2286',
  txFeeds:     'https://matchweb.sports.qq.com/feeds/type/list',
  txStat:      'https://matchweb.sports.qq.com/kbs/matchStat',
  txDetail:    'https://matchweb.sports.qq.com/kbs/matchDetail',
  txRank:       'https://matchweb.sports.qq.com/team/rank',
  txRankings:   'https://matchweb.sports.qq.com/match/api/v2/statistic/rankings',
  dqData:       'https://www.dongqiudi.com/data',
  zbRank:       'https://data.zhibo8.cc/manage/public/app.php?_url=/basketball/paihang',
  zbTop:        'https://data.zhibo8.cc/manage/public/app.php?_url=/nba/league_top_data',
  zbHome:       'https://www.zhibo8.cc/',
  zbLive:       'https://dingshi4m.qiumibao.com',
  zbDc:         'https://dc.qiumibao.com',
  wstMatches:   'https://matches.snooker.web.gc.wstservices.co.uk/v2',
  wstRankings:  'https://rankings.snooker.web.gc.wstservices.co.uk/v2',
  wstImg:       'https://images.gc.wstservices.co.uk/fit-in/700x700/',
  greenBase:    'https://snookergreen.com'
};

/* 懂球帝联赛 cid 映射（前端 leagueId → 站点 cid）；仅本轮已验证可解析的足球联赛 */
const DQ_CID = {
  epl: 4, laliga: 3, seriea: 9, bundes: 5, csl: 43, ucl: 6, worldcup: 61
};
/* 懂球帝球员榜 type → 前端排名 key（仅接已验证有效值；其余 type 站点回退射手榜，暂不接） */
const DQ_PERSON_TYPE = { goals: 'goals', assists: 'assists', shots: 'shots' };
/* 直播吧篮球排行/球员榜覆盖的联赛 */
const ZB_BASKET = { nba: 1 };

/* 腾讯体育赛事映射：前端 leagueId → 腾讯 competitionId（mid 前缀）。
 * cid 为空表示该赛事当前赛季/档期在腾讯侧暂无公开赛程流，先留空待补；
 * sport 与前端 LEAGUES 对齐：basketball / football / tennis。 */
const TENCENT_LEAGUES = {
  nba:      { cid: '100000',  sport: 'basketball' },
  cba:      { cid: '100009',  sport: 'basketball' },
  epl:      { cid: '10082',   sport: 'football' },
  laliga:   { cid: '10120',   sport: 'football' },
  seriea:   { cid: '10108',   sport: 'football' },
  bundes:   { cid: '10129',   sport: 'football' },
  csl:      { cid: '10542',   sport: 'football' },
  ucl:      { cid: '10046',   sport: 'football' },
  jleague:  { cid: '',        sport: 'football' },
  atp:      { cid: '100309',  sport: 'tennis' },
  wta:      { cid: '',        sport: 'tennis' },
  usopen:   { cid: '',        sport: 'tennis' },
  wimbledon:{ cid: '',        sport: 'tennis' },
  frenchopen:{cid: '',        sport: 'tennis' }
};

/* 代理侧短缓存：减少上游压力，避免刷新被限流（毫秒） */
const CACHE_TTL = 30 * 1000;
const cache = new Map();

async function fetchJson(url, referer) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': UA,
        'Referer': referer || 'https://www.cba.net.cn/',
        'Accept': 'application/json, text/plain, */*'
      }
    });
    if (!res.ok) throw new Error('upstream HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function cached(key, ttl, loader) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = await loader();
  cache.set(key, { at: Date.now(), value });
  return value;
}

/* 协议相对地址补 https；已是全址则原样返回 */
function secureUrl(u) {
  if (!u) return '';
  if (u.startsWith('//')) return 'https:' + u;
  return u;
}

/* 中文队名无官方缩写：缩写留空，前端只展示全名，避免徽章与全名重复 */
function abbr(name) { return ''; }

function pct(win, lose) {
  const total = Number(win) + Number(lose);
  if (!total) return '—';
  return (Number(win) / total).toFixed(3).replace(/0$/, '');
}

/* ----------------------------- CBA ----------------------------- */

function cbaStatus(row) {
  if (row.HomeTeamScore != null && row.VisitingTeamScore != null) return 'done';
  return 'upcoming';
}

function mapCbaGame(row) {
  const status = cbaStatus(row);
  return {
    id: 'cba-' + row.ScheduleID,
    leagueId: 'cba',
    sport: 'basketball',
    source: 'proxy',
    status,
    dateKey: row.dates || '',
    localTime: row.time || '',
    localTz: 'Asia/Shanghai',
    utc8: (row.dates || '') + (row.time ? ' ' + row.time : ''),
    quarter: status === 'done' ? '完场' : (row.Quarter ? '第' + row.Quarter + '节' : ''),
    clock: '',
    eta: '',
    score: { home: row.HomeTeamScore, away: row.VisitingTeamScore },
    home: {
      id: String(row.HomeTeamID || ''),
      name: row.HomeTeamName || '—',
      abbr: abbr(row.HomeTeamName),
      color: '#22D3EE',
      logo: secureUrl(row.HomeTeamSmallLogo)
    },
    away: {
      id: String(row.VisitingTeamID || ''),
      name: row.VisitingTeamName || '—',
      abbr: abbr(row.VisitingTeamName),
      color: '#F472B6',
      logo: secureUrl(row.VisitingTeamSmallLogo)
    },
    plays: [], shots: [], roster: []
  };
}

function cbaScheduleRows(games) {
  return games.map(g => ({
    date: g.dateKey, dateRaw: g.dateRaw || g.dateKey || '', utc8: g.utc8 || '',
    localTime: g.localTime || '', localTz: g.localTz || '',
    home: g.home.name, homeEn: '',
    away: g.away.name, awayEn: '',
    city: g.city || '',
    score: g.status === 'upcoming' ? '—' : `${g.score.home == null ? '—' : g.score.home} : ${g.score.away == null ? '—' : g.score.away}`,
    status: g.status
  }));
}

/* 从赛程聚合每队赛季胜/负（上游每条记录带该队当前累计战绩） */
function cbaStandings(rows) {
  const map = new Map();
  const put = (id, name, logo, win, lose) => {
    if (!id || !name) return;
    const w = Number(win) || 0, l = Number(lose) || 0;
    const prev = map.get(String(id));
    if (!prev) map.set(String(id), { name, logo, win: w, lose: l });
    else {
      prev.win = Math.max(prev.win, w);
      prev.lose = Math.max(prev.lose, l);
    }
  };
  rows.forEach(r => {
    put(r.HomeTeamID, r.HomeTeamName, secureUrl(r.HomeTeamSmallLogo), r.HomeTeamWins, r.HomeTeamLosses);
    put(r.VisitingTeamID, r.VisitingTeamName, secureUrl(r.VisitingTeamSmallLogo), r.VisitingTeamWins, r.VisitingTeamLosses);
  });
  return [...map.values()]
    .sort((a, b) => (b.win - a.win) || (a.lose - b.lose))
    .map((t, i) => ({
      rank: i + 1,
      name: t.name,
      abbr: abbr(t.name),
      color: '#22D3EE',
      win: t.win,
      lose: t.lose,
      pct: pct(t.win, t.lose),
      streak: '—'
    }));
}

async function cbaGames() {
  const data = await cached('cba:games', CACHE_TTL, async () => {
    const j = await fetchJson(UPSTREAM.cbaSchedule, 'https://cbaleague.com/');
    const rows = (j && j.data) || [];
    return rows.map(mapCbaGame).filter(Boolean);
  });
  return data;
}

async function cbaLeague() {
  const j = await cached('cba:raw', CACHE_TTL, async () => {
    const r = await fetchJson(UPSTREAM.cbaSchedule, 'https://cbaleague.com/');
    return (r && r.data) || [];
  });
  const games = j.map(mapCbaGame).filter(Boolean);
  return { standings: cbaStandings(j), schedule: cbaScheduleRows(games) };
}

/* ----------------------------- WCBA ----------------------------- */

function mapWcbaGame(g) {
  const hasScore = g.homeScore != null && g.awayScore != null;
  const status = hasScore ? 'done' : 'upcoming';
  return {
    id: 'wcba-' + g.gameId,
    leagueId: 'wcba',
    sport: 'basketball',
    source: 'proxy',
    status,
    dateKey: g.gameDate || '',
    localTime: g.startTime || '',
    localTz: 'Asia/Shanghai',
    utc8: (g.gameDate || '') + (g.startTime ? ' ' + g.startTime : ''),
    quarter: status === 'done' ? '完场' : '',
    clock: '',
    eta: '',
    score: { home: g.homeScore, away: g.awayScore },
    home: {
      id: String(g.homeId || ''),
      name: g.homeName || '—',
      abbr: abbr(g.homeAbbr || g.homeName),
      color: '#22D3EE',
      logo: secureUrl(g.homeLogo)
    },
    away: {
      id: String(g.awayId || ''),
      name: g.awayName || '—',
      abbr: abbr(g.awayAbbr || g.awayName),
      color: '#F472B6',
      logo: secureUrl(g.awayLogo)
    },
    plays: [], shots: [], roster: []
  };
}

function wcbaScheduleRows(games) {
  return games.map(g => ({
    date: g.dateKey, dateRaw: g.dateRaw || g.dateKey || '', utc8: g.utc8 || '',
    localTime: g.localTime || '', localTz: g.localTz || '',
    home: g.home.name, homeEn: '',
    away: g.away.name, awayEn: '',
    city: g.city || '',
    score: g.status === 'upcoming' ? '—' : `${g.score.home == null ? '—' : g.score.home} : ${g.score.away == null ? '—' : g.score.away}`,
    status: g.status
  }));
}

function wcbaStandings(ranks) {
  return (ranks || []).map((t, i) => ({
    rank: Number(t.rank) || i + 1,
    name: t.teamName || '—',
    abbr: abbr(t.teamName),
    color: '#22D3EE',
    win: Number(t.wins) || 0,
    lose: Number(t.loses) || 0,
    pct: t.winsPct != null && Number(t.winsPct) > 0 ? String(Number(t.winsPct).toFixed(3)) : pct(Number(t.wins) || 0, Number(t.loses) || 0),
    streak: '—'
  }));
}

async function wcbaGames() {
  const j = await cached('wcba:today', CACHE_TTL, async () => {
    const r = await fetchJson(UPSTREAM.wcbaToday, 'https://www.cba.net.cn/');
    return ((r && r.data && r.data.games) || []).map(mapWcbaGame).filter(Boolean);
  });
  return j;
}

async function wcbaLeague() {
  const [today, rank] = await Promise.all([
    cached('wcba:today-raw', CACHE_TTL, async () => {
      const r = await fetchJson(UPSTREAM.wcbaToday, 'https://www.cba.net.cn/');
      return (r && r.data && r.data.games) || [];
    }),
    cached('wcba:rank', CACHE_TTL, async () => {
      const r = await fetchJson(UPSTREAM.wcbaRank, 'https://www.cba.net.cn/');
      return (r && r.data && r.data.ranks) || [];
    })
  ]);
  const games = today.map(mapWcbaGame).filter(Boolean);
  return { standings: wcbaStandings(rank), schedule: wcbaScheduleRows(games) };
}

/* ----------------------------- 腾讯体育适配器 ----------------------------- */

/* 解析可能的 JSONP 包裹（callback({...})），返回 JSON 对象；纯 JSON 直接解析 */
function parseMaybeJsonp(text) {
  let t = String(text || '').trim();
  const m = t.match(/^[A-Za-z_$][\w$]*\(([\s\S]*)\)\s*;?$/);
  if (m) t = m[1];
  try { return JSON.parse(t); } catch (e) { return null; }
}

async function fetchTencent(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Referer': 'https://sports.qq.com/', 'Accept': 'application/json, text/plain, */*' }
  });
  if (!res.ok) throw new Error('tx upstream HTTP ' + res.status);
  const json = parseMaybeJsonp(await res.text());
  if (!json || json.code !== 0) throw new Error('tx upstream code ' + (json && json.code));
  return json.data || {};
}

/* 北京日期（YYYY-MM-DD），offset 天偏移 */
function txBjDate(offset) {
  const d = new Date(Date.now() + 8 * 3600 * 1000 + offset * 86400000);
  return d.toISOString().slice(0, 10);
}

/* matchType: 1 足球 / 2 篮球 / 10 网球；matchPeriod: 0 未开始 / 1 进行 / 2 完场 */
function txSportOfType(type) {
  if (type === '1') return 'football';
  if (type === '2') return 'basketball';
  if (type === '10') return 'tennis';
  return '';
}
function txStatus(mi) {
  const p = String(mi.matchPeriod || '');
  if (p === '1') return 'live';
  if (p === '2') return 'done';
  if (mi.win === 'left' || mi.win === 'right') return 'done';
  const q = String(mi.quarter || '');
  if (q && q !== '未开始' && !/预约/.test(q)) return 'live';
  return 'upcoming';
}
function txNum(s) { const n = parseInt(s, 10); return isNaN(n) ? null : n; }

function mapTencentGame(mi, lid, cfg) {
  if (!mi || !mi.mid) return null;
  const status = txStatus(mi);
  const sport = txSportOfType(mi.matchType) || cfg.sport;
  const startTime = mi.startTime || '';
  const dateKey = startTime.slice(0, 10);
  const localTime = startTime.slice(11, 16);
  const score = status === 'upcoming' ? { home: null, away: null } : { home: txNum(mi.leftGoal), away: txNum(mi.rightGoal) };
  return {
    id: 'tx-' + mi.mid,
    leagueId: lid,
    sport,
    source: 'tencent',
    status,
    dateKey,
    localTime,
    localTz: 'Asia/Shanghai',
    utc8: startTime,
    quarter: status === 'live' ? (mi.quarter || '') : (status === 'done' ? '完场' : ''),
    clock: '',
    eta: '',
    score,
    home: {
      id: String(mi.leftId || ''),
      name: mi.leftName || '—',
      abbr: '',
      color: '#22D3EE',
      logo: secureUrl(mi.leftBadge)
    },
    away: {
      id: String(mi.rightId || ''),
      name: mi.rightName || '—',
      abbr: '',
      color: '#F472B6',
      logo: secureUrl(mi.rightBadge)
    },
    plays: [], shots: [], roster: []
  };
}

/* 篮球球员：playerStats.left/right 为数组，首项 {head:[...]}，其余为球员 {playerId,pos,pic,onCrt,row:[...]} */
function txBasketballRoster(sideName, sideId, sideArr) {
  const rows = [];
  (sideArr || []).forEach(item => {
    if (!item || !Array.isArray(item.row)) return;
    const r = item.row;
    const name = String(r[1] || '—');
    const isTotal = /统计|合计|总分|全队|Total/i.test(name);
    rows.push({
      id: String(item.playerId || ''),
      num: String(r[0] || ''),
      name,
      pos: String(item.pos || ''),
      starter: item.onCrt === '1',
      didNotPlay: item.onCrt !== '1',
      isTotal,
      team: sideName,
      teamId: String(sideId || ''),
      min: String(r[2] || '—'), pts: String(r[3] || '—'), reb: String(r[4] || '—'),
      ast: String(r[5] || '—'), stl: String(r[9] || '—'), blk: String(r[10] || '—'),
      /* 失误列位待完场报文按 head 校准；效率由前端按 PIR 估算，不在此输出 */
      tov: '—',
      logo: secureUrl(item.pic)
    });
  });
  return rows;
}

/* 足球名单：squard[] 首发（left/right），bench.{left,right} 替补 */
function txFootballRoster(squard, bench, leftName, rightName, leftId, rightId) {
  const rows = [];
  const push = (p, side, starter) => {
    if (!p) return;
    rows.push({
      id: String(p.playerId || ''), num: String(p.jerseyNum || ''), name: String(p.playerName || '—'),
      pos: String(p.position || ''), starter,
      team: side === 'left' ? leftName : rightName,
      teamId: String(side === 'left' ? leftId : rightId || ''),
      goals: '—', assists: '—', shots: '—', sot: '—', stl: '—', sv: '—',
      logo: secureUrl(p.playerIcon)
    });
  };
  (squard || []).forEach(it => { push(it.left, 'left', true); push(it.right, 'right', true); });
  ((bench && bench.left) || []).forEach(p => push(p, 'left', false));
  ((bench && bench.right) || []).forEach(p => push(p, 'right', false));
  return rows;
}

/* 足球事件流：进球 / 牌 / 换人 */
function txFootballEvents(evs) {
  return (evs || []).map(e => {
    const period = e.eventPeriod === 'SecondHalf' ? 2 : 1;
    const type = String(e.type || '');
    let result = 'other';
    if (type.includes('进球')) result = 'goal';
    else if (e.cardType){ result = /^r|red/i.test(String(e.cardType)) ? 'redcard' : 'yellowcard'; }
    else if (type.includes('换人')) result = 'sub';
    return {
      period, clock: String(e.time || '') + "'",
      desc: type + (e.playerName ? ' ' + e.playerName : ''),
      type, result, side: e.side || '',
      scoreValue: 0, scoringPlay: type.includes('进球'), shootingPlay: false,
      score: e.score || '',
      actor: e.playerName ? { name: e.playerName, num: '', pos: '' } : null
    };
  });
}

/* 足球球队级双栏统计：teamStats[{leftVal,rightVal,text}] → [{label, home, away}] */
function txFootballTeamStats(teamStats) {
  return (teamStats || []).map(s => ({
    label: String(s.text || ''),
    home: s.leftVal != null ? String(s.leftVal) : '',
    away: s.rightVal != null ? String(s.rightVal) : ''
  })).filter(x => x.label);
}

/* 近况明细行 [日期,赛事,主队,比分,客队] → 对指定队的胜平负与比分 */
function _fbRowResult(row, teamName) {
  const [date, comp, home, score, away] = row || [];
  if (!score || !/^\d+\s*[-:]\s*\d+/.test(String(score))) return null;
  const parts = String(score).split(/[-:]/).map(x => parseInt(x.trim(), 10));
  const h = parts[0], a = parts[1];
  if (isNaN(h) || isNaN(a)) return null;
  const isHome = String(home) === String(teamName);
  const gf = isHome ? h : a, ga = isHome ? a : h;
  return { date: date || '', comp: comp || '', home: home || '', away: away || '',
           score: String(score), wdl: gf > ga ? 'w' : (gf === ga ? 'd' : 'l'), gf, ga };
}

/* finishMatches：主/客各一块 {head:[{badge,teamId,text}], rows:[[...]]} → 双方近 N 场明细 + W/D/L 序列 */
function txFootballRecent(finish, homeName, awayName, homeId, awayId) {
  const out = { home: { form: [], recent: [] }, away: { form: [], recent: [] } };
  (finish || []).forEach(block => {
    const head0 = (block.head && block.head[0]) || {};
    const tName = head0.badge || '';
    const tId = String(head0.teamId || '');
    let side = null;
    if (tId) { side = String(homeId) === tId ? 'home' : (String(awayId) === tId ? 'away' : null); }
    if (!side) { side = tName === homeName ? 'home' : (tName === awayName ? 'away' : null); }
    if (!side) return;
    const rows = (block.rows || []).map(r => _fbRowResult(r, tName)).filter(Boolean);
    out[side].recent = rows;
    out[side].form = rows.map(r => r.wdl);
  });
  return out;
}

/* 历史交锋：historyVs.rows [[日期,赛事,主队,比分,客队]] */
function txFootballH2h(vs) {
  if (!vs || !Array.isArray(vs.rows)) return [];
  return vs.rows.map(r => ({ date: r[0] || '', comp: r[1] || '', home: r[2] || '', score: r[3] || '', away: r[4] || '' }));
}

/* 由近 N 场明细汇总赛季战绩串（胜-平-负），供上游 record 为空时兜底 */
function _fbRecord(recent) {
  if (!recent || !recent.length) return '';
  const w = recent.filter(r => r.wdl === 'w').length;
  const d = recent.filter(r => r.wdl === 'd').length;
  const l = recent.filter(r => r.wdl === 'l').length;
  return `${w}胜${d}平${l}负`;
}

/* 排名：兼容空串与纯文本 */
function _fbRank(v) { const s = String(v == null ? '' : v).trim(); return s || ''; }

/* 排名：兼容 list 为队对象数组、list 为分组对象（值为队数组）、或数组内嵌分组对象三种形态 */
function txRankStandings(data, sport) {
  const flat = [];
  const pushItem = item => {
    if (Array.isArray(item)) flat.push(...item);
    else if (item && typeof item === 'object') {
      const v = Object.values(item).find(x => Array.isArray(x));
      if (v) flat.push(...v); else flat.push(item);
    }
  };
  const raw = data.list;
  if (Array.isArray(raw)) raw.forEach(pushItem);
  else if (raw && typeof raw === 'object') Object.values(raw).forEach(pushItem);
  return flat.map((t, i) => {
    const win = Number(t.winMatchCount) || 0;
    const lose = Number(t.lostMatchCount) || 0;
    const pts = Number(t.score);
    return {
      rank: Number(t.serial) || i + 1,
      name: t.teamName || t.name || '—',
      abbr: '',
      color: '#22D3EE',
      win, lose,
      pct: sport === 'football' ? (isNaN(pts) ? '—' : String(pts)) : pct(win, lose),
      streak: '—'
    };
  });
}

/* 球员榜分组 code → 前端榜单 key（与 SPORT_CFG.rankTabs 对齐） */
const TX_RANK_MAP = {
  basketball: { point:'pts', assist:'ast', rebound:'reb', steal:'stl', block:'blk' },
  football:   { goals:'goals' },
  tennis:     {}
};
/* 解析腾讯 statistic/rankings：返回 { pts:[{name,team,val}], ... }，仅保留有数据的榜 */
function txPlayerRankings(data, sport) {
  const map = TX_RANK_MAP[sport] || {};
  const groups = (data && data.groups) || [];
  const out = {};
  groups.forEach(g => {
    const k = map[g.code]; if (!k) return;
    const rows = ((g.tables || [{}])[0] || {}).rows || [];
    out[k] = rows.map(r => {
      const v = {};
      (r.values || []).forEach(it => { v[it.code] = it.value; });
      const p = v.player || {}, t = v.team || {};
      const name = p.fullCnName || p.cnName || p.enName || '—';
      const en = p.fullEnName || p.enName || '';
      const team = t.cnName || '';
      const val = v.rankValue != null ? String(v.rankValue) : '—';
      return { name, en, team, val };
    }).filter(x => x.name && x.name !== '—');
  });
  return out;
}

async function txGames(lid, offsets) {
  const cfg = TENCENT_LEAGUES[lid];
  if (!cfg || !cfg.cid) return [];
  if (lid === 'nba') return []; /* NBA 赛程走 ESPN，腾讯侧仅用于补球员榜 */
  const off = Array.isArray(offsets) && offsets.length ? offsets : [0, 1, 2];
  const dates = off.map(txBjDate);
  const settled = await Promise.allSettled(dates.map(async date => {
    const data = await cached('tx:feeds:' + cfg.cid + ':' + date, CACHE_TTL, async () => {
      return fetchTencent(UPSTREAM.txFeeds + '?indexID=' + date + '&type=1500&indexKey=' + cfg.cid);
    });
    return ((data && data.info && data.info.type1500) || {}).list || [];
  }));
  const all = [];
  settled.forEach(r => { (r.value || []).forEach(g => all.push(mapTencentGame(g.matchInfo, lid, cfg))); });
  const seen = new Set();
  return all.filter(g => { if (!g || seen.has(g.id)) return false; seen.add(g.id); return true; });
}

async function txLeague(lid) {
  const cfg = TENCENT_LEAGUES[lid];
  if (!cfg) return { standings: [], schedule: [], rankings: {} };
  let standings = [], rankings = {};
  if (cfg.cid) {
    try {
      const data = await cached('tx:rank:' + cfg.cid, CACHE_TTL, async () =>
        fetchTencent(UPSTREAM.txRank + '?competitionId=' + cfg.cid));
      standings = txRankStandings(data || {}, cfg.sport);
    } catch (e) { standings = []; }
    try {
      const rk = await cached('tx:rankings:' + cfg.cid, CACHE_TTL, async () =>
        fetchTencent(UPSTREAM.txRankings + '?competition_id=' + cfg.cid + '&season_id=&season_type=&type=2&scene=pc'));
      rankings = txPlayerRankings(rk || {}, cfg.sport);
    } catch (e) { rankings = {}; }
  }
  /* 日程页扩窗：过去 7 天 + 未来 7 天；首页聚合仍走 txGames 默认窄窗 [0,1,2] */
  let games = await txGames(lid, [...Array(15).keys()].map(i => i - 7));
  /* 非赛季兜底：宽窗无赛时，向前抽样最近已完场比赛日（-10/-14/-21/-30），命中即停；完全无数据则留空态 */
  if (!games.length) {
    for (const o of [-10, -14, -21, -30]) {
      games = await txGames(lid, [o]);
      if (games.length) break;
    }
  }
  const schedule = games.map(g => ({
    date: g.dateKey, dateRaw: g.dateRaw || g.dateKey || '', utc8: g.utc8 || '',
    localTime: g.localTime || '', localTz: g.localTz || '',
    home: g.home.name, homeEn: '', away: g.away.name, awayEn: '', city: g.city || '',
    score: g.status === 'upcoming' ? '—' : `${g.score.home == null ? '—' : g.score.home} : ${g.score.away == null ? '—' : g.score.away}`,
    status: g.status
  }));
  return { standings, schedule, rankings };
}

/* ----------------------------- 中超 CFL 官网（代理转发，无跨域头） ----------------------------- */
const CFL_BASE = 'https://api.cfl-china.cn/frontweb/api';
const CFL_REFERER = 'https://www.cfl-china.cn/';
/* 取当前赛季编号 tournament_calendar_id：teams/latest 首条即带赛季信息 */
async function cflCalendarId() {
  const data = await cached('cfl:calendar', CACHE_TTL, async () =>
    fetchJson(CFL_BASE + '/teams/latest?competition_code=CSL', CFL_REFERER));
  const arr = Array.isArray(data && data.data) ? data.data : [];
  return (arr[0] && arr[0].tournament_calendar_id) || '';
}
function cflStatus(row) {
  if (row.match_status === 'Played') return 'done';
  /* 进行中状态值官网未枚举全：开赛时间已过且未完场 → live，否则 upcoming */
  const t = new Date(String(row.local_date_time || '').replace(' ', 'T') + '+08:00');
  if (!isNaN(t.getTime()) && t.getTime() < Date.now()) return 'live';
  return 'upcoming';
}
function mapCflGame(row) {
  if (!row || !row.id) return null;
  const status = cflStatus(row);
  const dateKey = row.local_date || '';
  const localTime = String(row.local_time || '').slice(0, 5);
  const score = status === 'upcoming'
    ? { home: null, away: null }
    : { home: row.ft_home_score != null ? Number(row.ft_home_score) : null,
        away: row.ft_away_score != null ? Number(row.ft_away_score) : null };
  return {
    id: 'cfl-' + row.id,
    leagueId: 'csl',
    sport: 'football',
    source: 'cfl',
    status,
    dateKey,
    localTime,
    localTz: 'Asia/Shanghai',
    utc8: row.local_date_time || '',
    quarter: status === 'done' ? '完场' : '',
    clock: '',
    eta: '',
    venueCity: row.venue_long_name || '',
    score,
    home: {
      id: String(row.home_contestant_id || ''),
      name: row.home_contestant_name || '—',
      abbr: '',
      color: '#22D3EE',
      logo: secureUrl(row.home_contestant_icon)
    },
    away: {
      id: String(row.away_contestant_id || ''),
      name: row.away_contestant_name || '—',
      abbr: '',
      color: '#F472B6',
      logo: secureUrl(row.away_contestant_icon)
    },
    plays: [], shots: [], roster: []
  };
}
async function cflGames() {
  const cid = await cflCalendarId();
  if (!cid) return [];
  const data = await cached('cfl:matches:' + cid, CACHE_TTL, async () =>
    fetchJson(CFL_BASE + '/matches/page?competition_code=CSL&tournament_calendar_id=' + cid + '&curPage=0&pageSize=40', CFL_REFERER));
  const list = (data && data.data && data.data.dataList) || [];
  return list.map(mapCflGame).filter(Boolean);
}
async function cflLeague() {
  const games = await cflGames();
  /* 官网积分榜/名单端点本轮未开放：standings/roster 留空，由腾讯/懂球帝兜底回填 */
  const schedule = games.map(g => ({
    date: g.dateKey, dateRaw: g.dateKey, utc8: g.utc8 || '',
    localTime: g.localTime || '', localTz: g.localTz || '',
    home: g.home.name, homeEn: '', away: g.away.name, awayEn: '', city: g.venueCity || '',
    score: g.status === 'upcoming' ? '—' : `${g.score.home == null ? '—' : g.score.home} : ${g.score.away == null ? '—' : g.score.away}`,
    status: g.status
  }));
  return { standings: [], schedule, rankings: {} };
}

/* ----------------------------- 懂球帝（SSR HTML 解析） ----------------------------- */
async function fetchHtml(url, referer) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Referer': referer || 'https://www.dongqiudi.com/', 'Accept': 'text/html,*/*' }
  });
  if (!res.ok) throw new Error('upstream HTTP ' + res.status);
  return res.text();
}
function htmlText(s) {
  return String(s || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim();
}
/* 足球积分榜行：排名 / 球队 / 赛 / 胜 / 平 / 负 / 进失 / 净胜 / 积分 */
function dqStandings(html) {
  const rows = html.match(/<tr[^>]*dp-row[\s\S]*?<\/tr>/g) || [];
  return rows.map((row, i) => {
    const rank = (row.match(/dp-td--rank[^>]*>([^<]*)</) || [])[1];
    const name = (row.match(/dp-td--team[\s\S]*?dp-team-link[^>]*>([^<]*)</) || [])[1];
    const tds = [...row.matchAll(/dp-td(?:--[\w-]+)?[^>]*>([\s\S]*?)<\/td>/g)].map(m => htmlText(m[1]));
    const win = tds[3], draw = tds[4], lose = tds[5], pts = tds[8];
    return {
      rank: Number(rank) || i + 1,
      name: htmlText(name) || '—', abbr: '', color: '#22D3EE',
      win: Number(win) || 0, draw: Number(draw) || 0, lose: Number(lose) || 0,
      pct: pts || '—', streak: '—'
    };
  }).filter(r => r.name && r.name !== '—');
}
/* 球员榜行：排名 / 球员 / 球队 / 数值 */
function dqRankings(html) {
  const rows = html.match(/<tr[^>]*dp-row[\s\S]*?<\/tr>/g) || [];
  return rows.map(row => {
    const name = (row.match(/dp-td--player[\s\S]*?dp-team-link[^>]*>([^<]*)</) || [])[1];
    const team = (row.match(/dp-td--team[\s\S]*?dp-team-link[^>]*>([^<]*)</) || [])[1];
    const val = (row.match(/dp-td--count[^>]*>([^<]*)</) || [])[1];
    return { name: htmlText(name) || '—', en: '', team: htmlText(team) || '', val: htmlText(val) || '—' };
  }).filter(r => r.name && r.name !== '—');
}
async function dqLeague(lid) {
  const cid = DQ_CID[lid];
  if (!cid) return { standings: [], schedule: [], rankings: {} };
  let standings = [];
  try {
    const html = await cached('dq:st:' + cid, CACHE_TTL, async () =>
      fetchHtml(`${UPSTREAM.dqData}?cid=${cid}&tab=standings`));
    standings = dqStandings(html);
  } catch (e) { standings = []; }
  const rankings = {};
  for (const [k, type] of Object.entries(DQ_PERSON_TYPE)) {
    try {
      const html = await cached('dq:rk:' + cid + ':' + type, CACHE_TTL, async () =>
        fetchHtml(`${UPSTREAM.dqData}?cid=${cid}&tab=person&type=${type}`));
      const rows = dqRankings(html);
      if (rows.length) rankings[k] = rows;
    } catch (e) { /* 该榜暂缺：跳过 */ }
  }
  return { standings, schedule: [], rankings };
}

/* ----------------------------- 直播吧（JSON + SSR 内嵌赛程 + 文字直播缓存） ----------------------------- */
/* CBA 常见别名归一：腾讯全称 ↔ 直播吧简称 */
const ZB_ALIAS = {
  '北京控股': ['北控', '北京紫禁勇士', '北京控股'],
  '北控': ['北控', '北京紫禁勇士', '北京控股'],
  '北京紫禁勇士': ['北控', '北京紫禁勇士', '北京控股']
};
function zbAliases(name) {
  const k = cbaNormName(name);
  const head = k ? k.slice(0, 2) : '';
  const base = ZB_ALIAS[name] || ZB_ALIAS[k] || [name, k, head].filter(Boolean);
  return [...new Set(base)];
}
function zbNameHit(text, name) {
  if (!text || !name) return false;
  const aliases = zbAliases(name);
  return aliases.some(a => a && String(text).includes(a));
}

/* 桌面首页 SSR 内嵌 recordData：近 2-3 天赛程（saishi_id + 主客队 + 标签） */
async function zbMatchList() {
  return cached('zb:matchlist', CACHE_TTL, async () => {
    const html = await fetchHtml(UPSTREAM.zbHome, 'https://www.zhibo8.cc/');
    const m = html.match(/var recordData = (\[[\s\S]*?\]);/);
    if (!m) return [];
    let arr;
    try { arr = JSON.parse(m[1]); } catch (e) { return []; }
    return (arr || []).map(x => ({
      sid: String(x.saishi_id || ''),
      home: (x.left_team && x.left_team.name) || '',
      away: (x.right_team && x.right_team.name) || '',
      labels: Array.isArray(x.labels) ? x.labels : []
    })).filter(x => x.sid);
  });
}

/* 按主客队名在直播吧赛程中定位 saishi_id（宽松包含 + 别名 + 标签兜底） */
async function zbFindGame(homeName, awayName) {
  const list = await zbMatchList();
  const hit = list.find(x =>
    ((zbNameHit(x.home, homeName) || zbNameHit(x.labels.join(' '), homeName)) &&
     (zbNameHit(x.away, awayName) || zbNameHit(x.labels.join(' '), awayName)))) ||
    list.find(x =>
      ((zbNameHit(x.home, awayName) || zbNameHit(x.labels.join(' '), awayName)) &&
       (zbNameHit(x.away, homeName) || zbNameHit(x.labels.join(' '), homeName))));
  return hit ? hit.sid : null;
}

function zbPeriod(pidText) {
  const m = String(pidText || '').match(/第\s*(\d)\s*节/);
  if (m) return Number(m[1]);
  if (/比赛结束|完赛/.test(pidText || '')) return 4;
  return 1;
}
function zbIsCommentary(text) {
  /* 球迷引用弹幕：@昵称：提问 —— 主播回复，混入回合流噪声大，剔除 */
  return /@\S{1,12}：[\s\S]*——/.test(String(text || ''));
}
function zbIsSummary(text) {
  /* 赛后双方球员数据汇总长串（多人 分/板/助），不属于回合事件 */
  const t = String(text || '');
  const stat = (t.match(/\d+分/g) || []).length;
  return t.length > 40 && stat >= 2;
}
function mapZbPlay(x, homeName, awayName) {
  const text = String(x.live_text || '').trim();
  const hs = x.home_score != null ? x.home_score : (x.left && x.left.score) || '';
  const vs = x.visit_score != null ? x.visit_score : (x.right && x.right.score) || '';
  const side = zbNameHit(text, homeName) ? 'home' : zbNameHit(text, awayName) ? 'away' : '';
  return {
    period: zbPeriod(x.pid_text),
    clock: String(x.live_ptime || ''),
    desc: text, descZh: text,
    type: 'zb', result: cbaPlayResult(text), side,
    scoreValue: 0,
    scoringPlay: /命中|得分|罚中|入网|勾手得分|抛投得分|上篮得分|扣篮|三分命中/.test(text),
    shootingPlay: /跳投|上篮|扣篮|三分|两分|罚球|投篮|抛投|勾手/.test(text),
    score: (hs !== '' && vs !== '') ? hs + ':' + vs : '',
    actor: null
  };
}

/* 文字直播缓存：lit_page_2/{页码}.htm，每页 2 条，页码 2,4,...,max_sid */
async function zbEvents(sid) {
  return cached('zb:ev:' + sid, CACHE_TTL, async () => {
    const meta = await fetchJson(UPSTREAM.zbLive + '/livetext/data/cache/livetext/' + sid + '/0/max_sid.json', 'https://m.zhibo8.com/').catch(() => null);
    const maxSid = Number(meta && meta.max_sid) || 0;
    if (!maxSid) return [];
    const pages = [];
    for (let p = 2; p <= maxSid; p += 2) pages.push(p);
    const plays = [];
    const conc = 8;
    for (let i = 0; i < pages.length; i += conc) {
      const batch = pages.slice(i, i + conc);
      const rows = await Promise.all(batch.map(async p => {
        try {
          const j = await fetchJson(UPSTREAM.zbLive + '/livetext/data/cache/livetext/' + sid + '/0/lit_page_2/' + p + '.htm', 'https://m.zhibo8.com/');
          return Array.isArray(j) ? j : [];
        } catch (e) { return []; }
      }));
      rows.forEach(arr => arr.forEach(x => { if (!zbIsCommentary(x.live_text) && !zbIsSummary(x.live_text)) plays.push(x); }));
    }
    return plays;
  });
}

const ZB_RANK_MAP = { '得分': 'pts', '篮板': 'reb', '助攻': 'ast', '抢断': 'stl', '盖帽': 'blk' };
function zbStandings(j) {
  const groups = (j.data && j.data.paihang && j.data.paihang.list) || [];
  const out = [];
  groups.forEach(g => {
    (g.teams || []).forEach(t => {
      out.push({
        rank: Number(t['排名']) || 0,
        name: t['球队'] || '—', abbr: '', color: '#22D3EE',
        win: Number(t['胜']) || 0, lose: Number(t['负']) || 0,
        pct: (t['胜率'] != null ? t['胜率'] + '%' : '—'),
        streak: t['连续成绩'] || '—',
        group: g.displayConference || ''
      });
    });
  });
  return out;
}
function zbRankings(j) {
  const leader = (j.data && j.data.dailyplayerleader) || {};
  const data = leader.data || {};
  const out = {};
  Object.keys(data).forEach(zh => {
    const k = ZB_RANK_MAP[zh]; if (!k) return;
    out[k] = (data[zh] || []).map(p => ({
      name: p.playerName || '—', en: '', team: p.teamName || '',
      val: String(p.value == null ? '—' : p.value).replace(/[^\d.\-]/g, '') || '—'
    })).filter(r => r.name && r.name !== '—');
  });
  return out;
}
async function zbLeague(lid) {
  if (!ZB_BASKET[lid]) return { standings: [], schedule: [], rankings: {} };
  let standings = [], rankings = {};
  try {
    const j = await cached('zb:rank', CACHE_TTL, async () =>
      fetchJson(UPSTREAM.zbRank, 'https://www.zhibo8.cc/'));
    standings = zbStandings(j);
  } catch (e) { standings = []; }
  try {
    const j = await cached('zb:top', CACHE_TTL, async () =>
      fetchJson(UPSTREAM.zbTop, 'https://www.zhibo8.cc/'));
    rankings = zbRankings(j);
  } catch (e) { rankings = {}; }
  return { standings, schedule: [], rankings };
}

/* ----------------------------- 斯诺克（WST 官方源） ----------------------------- */
function wstName(p){ p=p||{}; const fn=p.customFirstName||p.firstName||''; const sn=p.customSurname||p.surname||''; return [fn,sn].filter(Boolean).join(' '); }
function wstLogo(p){ const prof=(p&&p.media&&p.media.profile)||''; if(!prof) return ''; const base=/\.(png|jpg|jpeg|webp)$/i.test(prof)?prof:prof+'.png'; return UPSTREAM.wstImg+base; }
function wstAbbr(p){ const sn=String((p&&p.surname)||'').replace(/[^A-Za-z]/g,''); return sn.slice(0,3).toUpperCase(); }
/* 英国本地时间(Europe/London) → 北京时间 ISO；简化 DST：4–10 月 BST(UTC+1)，其余 GMT(UTC+0) */
function wstLondonToBjIso(dt){
  const m=String(dt||'').match(/(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
  if(!m) return '';
  const [,y,mo,da,h,mi,s]=m.map(Number);
  const dst = mo>=4 && mo<=10;
  const utcMs = Date.UTC(y,mo-1,da,h,mi,s) - (dst?3600e3:0);
  return new Date(utcMs + 8*3600e3).toISOString();
}
function wstStatus(a){
  const st=String((a&&a.status)||'').toLowerCase();
  if(/progress|live|playing|ongoing/.test(st)) return 'live';
  if(/complete|finish|done|won|played/.test(st)) return 'done';
  return 'upcoming';
}
function mapWstMatch(a){
  if(!a) return null;
  const at = a.attributes || a;
  const home=at.homePlayer||{}, away=at.awayPlayer||{};
  const tny=at.tournament||{};
  const iso=wstLondonToBjIso(at.startDateTime);
  const bj=iso?new Date(iso):null;
  const dateRaw=bj?bj.toISOString().slice(0,10):'';
  const localTime=bj?String(bj.getUTCHours()).padStart(2,'0')+':'+String(bj.getUTCMinutes()).padStart(2,'0'):'';
  const status=wstStatus(at);
  const hs=at.homePlayerScore==null?null:Number(at.homePlayerScore);
  const as=at.awayPlayerScore==null?null:Number(at.awayPlayerScore);
  return {
    id:'snooker-'+a.id, leagueId:'snooker', sport:'billiards', source:'wst',
    status, dateKey:dateRaw, localTime, localTz:'Asia/Shanghai', utc8:iso,
    quarter:'', clock:'', eta:'',
    tourney: tny.name||'', venueCity: tny.city||'',
    score: status==='upcoming'?{home:null,away:null}:{home:hs,away:as},
    home:{id:String(home.playerID||''), name:wstName(home), abbr:wstAbbr(home), color:'#22D3EE', logo:wstLogo(home)},
    away:{id:String(away.playerID||''), name:wstName(away), abbr:wstAbbr(away), color:'#F472B6', logo:wstLogo(away)},
    plays:[], shots:[], roster:[]
  };
}
async function wstGames(){
  const j=await cached('wst:matches', 3600*1000, async ()=> fetchJson(UPSTREAM.wstMatches, 'https://www.wst.tv/'));
  return ((j&&j.data)||[]).map(mapWstMatch).filter(Boolean);
}
function wstStandings(rank){
  const pos=(rank&&rank.attributes&&rank.attributes.positions)||[];
  return pos.map(p=>{ const pl=p.player||{}; return {
    rank:Number(p.position)||0, name:wstName(pl), abbr:wstAbbr(pl), color:'#22D3EE', logo:wstLogo(pl),
    win:null, lose:null, pct: p.prizeMoney!=null?('£'+Number(p.prizeMoney).toLocaleString('en-GB')):'—', streak:'—'
  };});
}
async function wstLeague(){
  /* 单源 3s 超时降级：慢上游不拖住整份联赛，超时按空处理 */
  const withTO = (p, ms) => Promise.race([Promise.resolve(p), new Promise(res => setTimeout(() => res(null), ms))]);
  const settled = await Promise.allSettled([
    withTO(cached('wst:rankings', 12*3600*1000, async ()=> fetchJson(UPSTREAM.wstRankings, 'https://www.wst.tv/')), 3000),
    withTO(wstGames(), 3000),
    withTO(greenRankings(), 3000)
  ]);
  const rkRaw = settled[0].status==='fulfilled' ? settled[0].value : null;
  const games = settled[1].status==='fulfilled' ? (settled[1].value||[]) : [];
  const green = settled[2].status==='fulfilled' ? (settled[2].value||[]) : [];
  const ranks=(rkRaw&&rkRaw.data)||[];
  const world=ranks.find(r=>/world/i.test(r.attributes&&r.attributes.name))||ranks[0];
  const wstRows=world?wstStandings(world):[];
  /* 榜单合并：绿台记中文/积分优先，WST 行补缺失球员；按名次排序去重 */
  const seen=new Set(); const standings=[];
  [...green, ...wstRows].forEach(r=>{ const k=(r.name||'').trim(); if(k&&!seen.has(k)){ seen.add(k); standings.push(r); } });
  standings.sort((a,b)=> (a.rank||9999)-(b.rank||9999));
  const schedule=games.map(g=>({date:g.dateKey,dateRaw:g.dateKey,utc8:g.utc8,localTime:g.localTime||'',localTz:g.localTz||'',home:g.home.name,away:g.away.name,tourney:g.tourney||'',city:g.venueCity||'',score:g.status==='upcoming'?'—':`${g.score.home} : ${g.score.away}`,status:g.status}));
  return { standings, schedule, rankings:{} };
}

/* ----------------------------- 绿台记 SnookerGreen（中文斯诺克互补源，SSR HTML 解析） -----------------------------
 * 站点为 Next.js SSR，无公开业务 JSON，数据嵌在 self.__next_f 的 RSC 序列化串里；
 * 代理抓页面 HTML 后合并 RSC 串，按已知键做容错抽取。仅取公开免费数据，不带登录态。
 * 接入范围：⑨球员榜（世界积分/排名/中文/国籍/头像）、⑥局级比分与单杆、⑤本场统计、⑩交手与赛季/生涯统计。
 * 不接：球员名单阵容、投篮点位。 */

const GREEN_BASE = UPSTREAM.greenBase;

/* 合并页面 RSC push 串为可检索文本 */
function greenRscBlob(html) {
  const pushes = [...String(html).matchAll(/self\.__next_f\.push\(\[\d+,("(?:[^"\\]|\\.)*"|null)\]\)/g)];
  return pushes.map(m => {
    if (!m[1] || m[1] === 'null') return '';
    try { return JSON.parse(m[1]); } catch (e) { return m[1].slice(1, -1); }
  }).join('');
}
/* 从 arr 的 openIdx '[' 做括号配平，返回含括号的子串 */
function greenBalanced(arr, openIdx) {
  let depth = 0, inStr = false, esc = false;
  for (let i = openIdx; i < arr.length; i++) {
    const c = arr[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '[') depth++;
    else if (c === ']') { depth--; if (depth === 0) return arr.slice(openIdx, i + 1); }
  }
  return null;
}
/* 抽取 blob 中 "key":[ ... ] 数组并 JSON.parse */
function greenExtractArray(blob, key) {
  const k = '"' + key + '":[';
  const i = blob.indexOf(k);
  if (i < 0) return null;
  const open = blob.indexOf('[', i + k.length - 1);
  const sub = greenBalanced(blob, open);
  if (!sub) return null;
  try { return JSON.parse(sub); } catch (e) { return null; }
}
/* 抽取 blob 中 "key":{ ... } 对象并 JSON.parse */
function greenExtractObject(blob, key) {
  const k = '"' + key + '":{';
  const i = blob.indexOf(k);
  if (i < 0) return null;
  const open = blob.indexOf('{', i + k.length - 1);
  let depth = 0, inStr = false, esc = false;
  for (let j = open; j < blob.length; j++) {
    const c = blob[j];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { const sub = blob.slice(open, j + 1); try { return JSON.parse(sub); } catch (e) { return null; } } }
  }
  return null;
}
async function greenFetch(path) {
  return cached('green:html:' + path, CACHE_TTL, async () => fetchHtml(GREEN_BASE + path, GREEN_BASE + '/'));
}
function greenStatus(s) {
  if (s === 'live') return 'live';
  if (s === 'finished' || s === 'done') return 'done';
  return 'upcoming';
}
function greenSplitTime(iso) {
  if (!iso) return { dateRaw: '', localTime: '', utc8: '' };
  const d = new Date(iso);
  if (isNaN(d.getTime())) return { dateRaw: '', localTime: '', utc8: iso };
  const p = n => String(n).padStart(2, '0');
  return { dateRaw: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, localTime: `${p(d.getHours())}:${p(d.getMinutes())}`, utc8: iso };
}
/* ⑨ 世界积分榜：rows → 前端 standings 行 */
async function greenRankings() {
  const html = await greenFetch('/rankings');
  const rows = greenExtractArray(greenRscBlob(html), 'rows') || [];
  return rows.map(r => ({
    rank: Number(r.position) || 0,
    name: String(r.player_name || '—'), abbr: '', color: '#22D3EE',
    logo: r.photo_src ? secureUrl(GREEN_BASE + r.photo_src) : '',
    nationality: String(r.nationality || ''),
    externalId: String(r.player_external_id || ''),
    win: null, lose: null,
    pct: r.points != null ? ('£' + Number(r.points).toLocaleString('en-GB')) : '—',
    streak: '—'
  })).filter(r => r.name && r.name !== '—');
}
/* 首页近期场次（进行中 + 完场 + 临近未开赛），映射为统一 game 结构 */
async function greenMatches() {
  const html = await greenFetch('/');
  const blob = greenRscBlob(html);
  const out = [];
  const re = /\{[^{}]*"sport":"snooker"[^{}]*\}/g;
  let m;
  while ((m = re.exec(blob))) {
    let row;
    try { row = JSON.parse(m[0]); } catch (e) { continue; }
    if (!row.id || !row.home_name || !row.away_name) continue;
    const t = greenSplitTime(row.start_at);
    const status = greenStatus(row.status);
    out.push({
      id: 'green-' + row.id, leagueId: 'snooker', sport: 'billiards', source: 'green',
      status, dateKey: t.dateRaw, dateRaw: t.dateRaw, localTime: t.localTime, localTz: 'Asia/Shanghai', utc8: t.utc8,
      quarter: '', clock: '', eta: '', tourney: row.event_name || '', venueCity: '',
      score: status === 'upcoming' ? { home: null, away: null } : { home: row.home_score, away: row.away_score },
      home: { id: String(row.home_player_external_id || ''), name: String(row.home_name), abbr: '', color: '#22D3EE', logo: '' },
      away: { id: String(row.away_player_external_id || ''), name: String(row.away_name), abbr: '', color: '#F472B6', logo: '' },
      plays: [], shots: [], roster: []
    });
  }
  return out;
}
/* 解析局比分 raw：`48-65 (A51); 59-30; ...`；H=home, A=away，括号内为单杆分值 */
function greenFrames(raw) {
  return String(raw || '').split(';').map(seg => {
    seg = seg.trim(); if (!seg) return null;
    const bm = seg.match(/\(([AH])(\d+)\)/);
    const core = seg.replace(/\s*\([^)]*\)/, '').trim();
    const sm = core.match(/^(\d+)\s*-\s*(\d+)/);
    if (!sm) return null;
    return {
      n: 0, home: Number(sm[1]), away: Number(sm[2]),
      break: bm ? Number(bm[2]) : null, breakSide: bm ? (bm[1] === 'H' ? 'home' : 'away') : null
    };
  }).filter(Boolean).map((f, i) => ({ ...f, n: i + 1 }));
}
/* ⑩ 交手记录 → 统一 h2h 行 */
function greenH2h(list) {
  return (list || []).map(h => ({
    date: (h.start_at || '').slice(0, 10),
    home: h.home_name || '', away: h.away_name || '',
    score: `${h.home_score} : ${h.away_score}`, event: h.event_name || ''
  }));
}
/* 单场详情：局级比分 + 本场/赛季统计 + 生涯 + 交手 */
async function greenMatch(uuid) {
  if (!/^[0-9a-f-]{36}$/i.test(uuid)) return null;
  const html = await greenFetch('/matches/' + uuid);
  const blob = greenRscBlob(html);
  const raw = (blob.match(/"raw":"([^"]*)"/) || [])[1] || '';
  const snapshot = greenExtractObject(blob, 'snapshot') || {};
  const homeStats = greenExtractArray(blob, 'homeStats') || [];
  const awayStats = greenExtractArray(blob, 'awayStats') || [];
  const h2h = greenH2h(greenExtractArray(blob, 'h2h') || []);
  /* 主客名/球员 id/赛事名（$L30 / $L32 props 内平铺键） */
  const pickStr = k => (blob.match(new RegExp('"' + k + '":"([^"]*)"')) || [])[1] || '';
  const homeName = pickStr('homeName'), awayName = pickStr('awayName');
  const homeId = pickStr('homePlayerId'), awayId = pickStr('awayPlayerId');
  const event = pickStr('eventName');
  /* 本场 WST 统计（potRate/shotsTaken/totalPoints/averageBreak/highestBreak/...） */
  const ws = snapshot.wst_match_stats || {};
  const statOf = side => ws[side] || {};
  return {
    id: 'green-' + uuid,
    status: greenStatus(snapshot.status),
    startAt: snapshot.start_at || '',
    bestOf: snapshot.best_of || null,
    homeName, awayName, homeId, awayId, event,
    score: snapshot.home_score != null ? { home: snapshot.home_score, away: snapshot.away_score } : null,
    frames: greenFrames(raw),
    matchStats: { home: statOf('home'), away: statOf('away') },
    seasons: { home: homeStats, away: awayStats },
    h2h
  };
}

/* ----------------------------- CBA 官网数据站（data-server，AES-128-ECB 响应解密） ----------------------------- */
/* 密钥为前端 JS 公开硬编码；仅取公开免费数据，不带登录态、不触付费内容 */
const CBA_DATA_KEY = Buffer.from('uVayqL4ONKjFbVzQ', 'utf8');
const CBA_REFERER = 'https://www.cbaleague.com/';

function cbaDecrypt(raw) {
  if (raw == null) return null;
  const text = String(typeof raw === 'string' ? raw : JSON.stringify(raw)).trim();
  if (!text) return null;
  try {
    const d = crypto.createDecipheriv('aes-128-ecb', CBA_DATA_KEY, null);
    d.setAutoPadding(true);
    const out = Buffer.concat([d.update(Buffer.from(text, 'base64')), d.final()]).toString('utf8');
    return JSON.parse(out);
  } catch (e) {
    try { return JSON.parse(text); } catch (_) { return null; }
  }
}

async function cbaRequest(method, path, body) {
  const res = await fetch(UPSTREAM.cbaData + path, {
    method,
    headers: {
      'User-Agent': UA,
      'Referer': CBA_REFERER,
      'Accept': 'application/json, */*',
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error('cba upstream HTTP ' + res.status);
  return cbaDecrypt(await res.text());
}

function cbaNormName(n) {
  return String(n || '').replace(/\s+/g, '').replace(/(俱乐部|篮球队|男篮|队)$/g, '');
}
function cbaNameMatch(a, b) {
  const x = cbaNormName(a), y = cbaNormName(b);
  if (!x || !y) return false;
  return x === y || x.includes(y) || y.includes(x);
}

async function cbaDay(day) {
  const j = await cached('cba:day:' + day, CACHE_TTL, async () =>
    cbaRequest('GET', '/api/schedules/day?day=' + day + '&auto=0'));
  return Array.isArray(j) ? j : ((j && j.records) || []);
}

/* 按日期 + 主客队名在官网当天赛程中定位 scheduleId（队名跨源为赞助名/简称，做宽松包含匹配） */
async function cbaFindSchedule(dateKey, homeName, awayName) {
  if (!dateKey) return null;
  const rows = await cbaDay(dateKey);
  return rows.find(r => cbaNameMatch(homeName, r.homeTeamName) && cbaNameMatch(awayName, r.visitingTeamName)) ||
         rows.find(r => cbaNameMatch(homeName, r.visitingTeamName) && cbaNameMatch(awayName, r.homeTeamName)) || null;
}

function cbaPlayResult(text) {
  if (/暂停/.test(text)) return 'timeout';
  if (/换人|换下|换上/.test(text)) return 'sub';
  if (/犯规/.test(text)) return 'foul';
  if (/失误/.test(text)) return 'turnover';
  if (/断下|抢断/.test(text)) return 'steal';
  if (/走步|三秒|24秒|8秒|5秒|出界|违例/.test(text)) return 'violation';
  if (/助攻/.test(text)) return 'assist';
  if (/篮板/.test(text)) return 'rebound';
  if (/不中|未进|打铁/.test(text)) return 'miss';
  if (/命中|得分|罚中|进球|入网/.test(text)) return 'made';
  return 'other';
}
function cbaClock(rec) {
  const m = String(rec.minutes == null ? '' : rec.minutes).padStart(2, '0');
  const s = String(rec.seconds == null ? '' : rec.seconds).padStart(2, '0');
  return (m && s !== 'NaN') ? m + ':' + s : '';
}
function mapCbaPlay(rec, homeColor, awayColor) {
  const names = Array.isArray(rec.playerCNNames) ? rec.playerCNNames.filter(Boolean) : [];
  const text = rec.textualFormat || rec.btTextualFormat || '';
  const side = rec.color === homeColor ? 'home' : rec.color === awayColor ? 'away' : '';
  return {
    period: Number(rec.quarterNum) || 1,
    clock: cbaClock(rec),
    desc: text, descZh: text,
    type: 'cba', result: cbaPlayResult(text), side,
    scoreValue: 0,
    scoringPlay: /命中|得分|罚中|入网/.test(text),
    shootingPlay: /跳投|上篮|扣篮|三分|两分|罚球|投篮/.test(text),
    score: (rec.homeScore != null && rec.visitorScore != null) ? rec.homeScore + ':' + rec.visitorScore : '',
    actor: names[0] ? { name: names[0], num: '', pos: '' } : null
  };
}

async function cbaEvents(sid) {
  const plays = [];
  for (let q = 1; q <= 4; q++) {
    let j;
    try {
      j = await cached('cba:ev:' + sid + ':' + q, CACHE_TTL, async () =>
        cbaRequest('POST', '/api/schedule-eventses/filterPage?startNum=0', { scheduleId: sid, quarterNum: q }));
    } catch (e) { continue; }
    const records = (j && j.records) || (Array.isArray(j) ? j : []);
    (records || []).forEach(r => plays.push(r));
  }
  return plays;
}

function mapCbaPlayer(p, teamName, teamId) {
  return {
    id: String(p.playerId || p.id || ''),
    num: String(p.number || ''),
    name: p.cnAlias || p.cnName || '—',
    pos: p.positionDescription || p.position || '',
    starter: null, didNotPlay: false,
    team: teamName, teamId: String(teamId || ''),
    min: '—', pts: '—', reb: '—', ast: '—', stl: '—', blk: '—', tov: '—',
    logo: secureUrl(p.playerPic)
  };
}

async function cbaRoster(sid, homeName, awayName) {
  const j = await cached('cba:roster:' + sid, CACHE_TTL, async () =>
    cbaRequest('GET', '/api/schedules/getPlayersByScheduleId/' + sid));
  const rows = [];
  (j.hostPlayers || []).forEach(p => rows.push(mapCbaPlayer(p, homeName, p.teamCbaId)));
  (j.guestPlayers || []).forEach(p => rows.push(mapCbaPlayer(p, awayName, p.teamCbaId)));
  return rows;
}

/* 聚合官网单场：动作流 + 兜底名单 + 基本信息校准；无投篮坐标 */
async function cbaDetail(base) {
  const sched = await cbaFindSchedule(base.dateKey, base.home.name, base.away.name);
  if (!sched) return null;
  const sid = sched.scheduleId;
  const baseInfo = await cbaRequest('GET', '/api/team-match-datas/getMatchDataReport/baseInfo/' + sid).catch(() => null);
  const rawEvents = await cbaEvents(sid);
  const homeColor = (baseInfo && baseInfo.hostColor) || sched.homeColor || base.home.color;
  const awayColor = (baseInfo && baseInfo.guestColor) || sched.visitingColor || base.away.color;
  const plays = rawEvents.map(r => mapCbaPlay(r, homeColor, awayColor));
  let roster = [];
  try { roster = await cbaRoster(sid, base.home.name, base.away.name); } catch (e) { roster = []; }
  return { scheduleId: sid, baseInfo, plays, roster, homeColor, awayColor };
}

/* mid 前缀（腾讯 competitionId）→ 前端 leagueId 反查表，供仅传 mid 的单场详情兜底 */
const CID_TO_LID = {};
Object.entries(TENCENT_LEAGUES).forEach(([lid, cfg]) => { if (cfg.cid) CID_TO_LID[cfg.cid] = lid; });

async function txGame(lid, mid) {
  if (!lid && mid) lid = CID_TO_LID[String(mid).split(':')[0]];
  const cfg = TENCENT_LEAGUES[lid];
  if (!cfg || !mid) return null;
  const games = await txGames(lid);
  let base = games.find(g => g.id === 'tx-' + mid) || null;

  let roster = [], plays = [], shots = [];
  let teamStats = [], h2h = [];
  let recent = { home: { form: [], recent: [] }, away: { form: [], recent: [] } };
  let stat = {};
  try {
    stat = await cached('tx:stat:' + mid, CACHE_TTL, async () =>
      fetchTencent(UPSTREAM.txStat + '?mid=' + mid));
  } catch (e) { stat = {}; }

  const ti = stat.teamInfo || {};
  if (!base && ti.leftName) {
    /* 完场标志以 matchPeriod 为准（2=完场，1=进行中，0=未开始）；liveType 仅作兜底 */
    const mi = {
      mid, startTime: ti.startTime || '', quarter: ti.quarterDesc || '',
      matchPeriod: ti.matchPeriod || (ti.liveType === '4' ? '2' : '0'),
      leftId: ti.leftId, leftName: ti.leftName, leftBadge: ti.leftBadge, leftGoal: ti.leftGoal,
      rightId: ti.rightId, rightName: ti.rightName, rightBadge: ti.rightBadge, rightGoal: ti.rightGoal
    };
    base = mapTencentGame(mi, lid, cfg);
  }
  if (!base) return null;

  /* 用详情报文 teamInfo 的最新比分/状态/节次回填赛程缓存 base，避免动作流已更新而比分停留在旧缓存 */
  if (ti && (ti.leftGoal != null || ti.rightGoal != null || ti.matchPeriod)) {
    const liveStatus = txStatus({ matchPeriod: ti.matchPeriod, quarter: ti.quarterDesc, win: base.win });
    base.status = liveStatus;
    base.score = liveStatus === 'upcoming' ? { home: null, away: null } : { home: txNum(ti.leftGoal), away: txNum(ti.rightGoal) };
    base.quarter = liveStatus === 'live' ? (ti.quarterDesc || '') : (liveStatus === 'done' ? '完场' : '');
  }

  if (cfg.sport === 'basketball' && stat.playerStats) {
    roster = [
      ...txBasketballRoster(base.home.name, base.home.id, stat.playerStats.left),
      ...txBasketballRoster(base.away.name, base.away.id, stat.playerStats.right)
    ];
  } else if (cfg.sport === 'football') {
    roster = txFootballRoster(stat.squard, stat.bench, base.home.name, base.away.name, base.home.id, base.away.id);
    plays = txFootballEvents(stat.footballEvents);
    teamStats = txFootballTeamStats(stat.teamStats);
    recent = txFootballRecent(stat.finishMatches, base.home.name, base.away.name, base.home.id, base.away.id);
    h2h = txFootballH2h(stat.historyVs);
  }

  /* CBA：腾讯无动作流，回退官网数据站（AES 解密）补中文动作流；名单/队标/队色仅在腾讯缺失时兜底 */
  if (lid === 'cba') {
    try {
      const cd = await cbaDetail(base);
      if (cd) {
        if (!plays.length && cd.plays.length) plays = cd.plays;
        if (!roster.length && cd.roster.length) roster = cd.roster;
        if (cd.baseInfo) {
          if (!base.home.logo && cd.baseInfo.hostTeamLogo) base.home.logo = secureUrl(cd.baseInfo.hostTeamLogo);
          if (!base.away.logo && cd.baseInfo.guestTeamLogo) base.away.logo = secureUrl(cd.baseInfo.guestTeamLogo);
          if (!base.home.color && cd.baseInfo.hostColor) base.home.color = cd.baseInfo.hostColor;
          if (!base.away.color && cd.baseInfo.guestColor) base.away.color = cd.baseInfo.guestColor;
        }
      }
    } catch (e) { /* 官网不可用：保留腾讯现状，不阻断 */ }
    /* CBA 杯赛/官网缺事件流时：直播吧文字直播缓存兜底回合动作流（不覆盖官网已有事件） */
    if (!plays.length) {
      try {
        const zsid = await zbFindGame(base.home.name, base.away.name);
        if (zsid) {
          const zraw = await zbEvents(zsid);
          if (zraw.length) plays = zraw.map(x => mapZbPlay(x, base.home.name, base.away.name));
        }
      } catch (e) { /* 直播吧不可用：不阻断 */ }
    }
  }

  const homeR = roster.filter(r => r.team === base.home.name);
  const awayR = roster.filter(r => r.team === base.away.name);
  const homeRecord = ti.leftRecord || _fbRecord(recent.home.recent);
  const awayRecord = ti.rightRecord || _fbRecord(recent.away.recent);
  return Object.assign({}, base, {
    roster, plays, shots, teamStats, h2h,
    home: Object.assign({}, base.home, {
      roster: homeR, rank: _fbRank(ti.leftRank), record: homeRecord,
      form: recent.home.form, recent: recent.home.recent
    }),
    away: Object.assign({}, base.away, {
      roster: awayR, rank: _fbRank(ti.rightRank), record: awayRecord,
      form: recent.away.form, recent: recent.away.recent
    })
  });
}

/* ----------------------------- HTTP 服务 ----------------------------- */

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'X-Content-Type-Options': 'nosniff'
  };
  if (USE_TLS) headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  res.writeHead(code, headers);
  res.end(body);
}

async function handleRaw(req, res, parsed) {
  const target = parsed.searchParams.get('url');
  if (!target) return sendJson(res, 400, { error: 'missing url' });
  try {
    const upstream = await fetch(target, { headers: { 'User-Agent': UA, 'Accept': '*/*' } });
    const text = await upstream.text();
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'text/plain; charset=utf-8',
      'Access-Control-Allow-Origin': '*'
    });
    res.end(text);
  } catch (e) {
    sendJson(res, 502, { error: String(e && e.message || e) });
  }
}

/* ESPN 公开 API 白名单透传：浏览器直连 ESPN 存在 SSL/CORS 受限，统一经本地代理出口
   site.api（赛程/积分/详情）、site.web.api（球员统计榜） */
const ESPN_HOST = 'site.api.espn.com';
const ESPN_HOSTS = ['site.api.espn.com', 'site.web.api.espn.com'];
async function handleEspn(req, res, parsed) {
  const target = parsed.searchParams.get('url');
  if (!target) return sendJson(res, 400, { error: 'missing url' });
  let u;
  try { u = new URL(target); } catch (e) { return sendJson(res, 400, { error: 'bad url' }); }
  if (ESPN_HOSTS.indexOf(u.hostname) < 0) return sendJson(res, 403, { error: 'espn host only: ' + u.hostname });
  /* C：按 URL 内存短缓存。summary（比分/动作流）15s，scoreboard/schedule/standings 30s；仅缓存 2xx */
  const ttl = /summary\?event=/.test(target) ? 15000 : 30000;
  const cKey = 'espn:' + target;
  try {
    let payload = cache.get(cKey);
    if (payload && Date.now() - payload.at < ttl) {
      res.writeHead(payload.value.status, { 'Content-Type': payload.value.contentType, 'Access-Control-Allow-Origin': '*' });
      return res.end(payload.value.text);
    }
    const upstream = await fetch(target, {
      headers: { 'User-Agent': UA, 'Referer': 'https://www.espn.com/', 'Accept': 'application/json, */*' },
      signal: AbortSignal.timeout(12000)
    });
    const text = await upstream.text();
    const value = { status: upstream.status, contentType: upstream.headers.get('content-type') || 'application/json; charset=utf-8', text };
    if (upstream.status >= 200 && upstream.status < 300) cache.set(cKey, { at: Date.now(), value });
    res.writeHead(value.status, {
      'Content-Type': value.contentType,
      'Access-Control-Allow-Origin': '*'
    });
    res.end(text);
  } catch (e) {
    sendJson(res, 502, { error: String(e && e.message || e) });
  }
}

/* MLB 官方 statsapi 白名单透传：手机 WebView 跨域/网络可达性不确定，统一经本地代理出口；30s 短缓存 */
const MLB_HOST = 'statsapi.mlb.com';
async function handleMlb(req, res, parsed) {
  const target = parsed.searchParams.get('url');
  if (!target) return sendJson(res, 400, { error: 'missing url' });
  let u;
  try { u = new URL(target); } catch (e) { return sendJson(res, 400, { error: 'bad url' }); }
  if (u.hostname !== MLB_HOST) return sendJson(res, 403, { error: 'mlb host only: ' + u.hostname });
  const ttl = 30000;
  const cKey = 'mlb:' + target;
  try {
    let payload = cache.get(cKey);
    if (payload && Date.now() - payload.at < ttl) {
      res.writeHead(payload.value.status, { 'Content-Type': payload.value.contentType, 'Access-Control-Allow-Origin': '*' });
      return res.end(payload.value.text);
    }
    const upstream = await fetch(target, {
      headers: { 'User-Agent': UA, 'Referer': 'https://www.mlb.com/', 'Accept': 'application/json, */*' },
      signal: AbortSignal.timeout(12000)
    });
    const text = await upstream.text();
    const value = { status: upstream.status, contentType: upstream.headers.get('content-type') || 'application/json; charset=utf-8', text };
    if (upstream.status >= 200 && upstream.status < 300) cache.set(cKey, { at: Date.now(), value });
    res.writeHead(value.status, { 'Content-Type': value.contentType, 'Access-Control-Allow-Origin': '*' });
    res.end(text);
  } catch (e) {
    sendJson(res, 502, { error: String(e && e.message || e) });
  }
}

/* 聚合全量赛程：代理内部并发拉取腾讯各联赛 + CBA/WCBA/斯诺克，一次返回按 id 去重后的 game[]；
   前端冷启动只发一条请求，避免浏览器对本地代理的多连接并发排队。 */
async function allGames() {
  /* nba 赛程走 ESPN；csl 赛程走中超官网 CFL；腾讯这两项仅在联赛详情/排名兜底 */
  const txLids = Object.keys(TENCENT_LEAGUES).filter(l => l !== 'nba' && l !== 'csl');
  /* 单源 3s 超时降级：慢联赛/上游不拖住整份聚合，超时按空列表处理 */
  const withTO = (p, ms) => Promise.race([Promise.resolve(p), new Promise(res => setTimeout(() => res([]), ms))]);
  const settled = await Promise.allSettled([
    ...txLids.map(lid => withTO(txGames(lid), 3000)),
    withTO(wcbaGames(), 3000), withTO(wstGames(), 3000), withTO(cflGames(), 3000),
    withTO(greenMatches(), 3000)
  ]);
  const out = []; const seen = new Set();
  settled.forEach(r => {
    (r.value || []).forEach(g => { if (g && g.id && !seen.has(g.id)) { seen.add(g.id); out.push(g); } });
  });
  return out;
}

const routes = {
  '/proxy/cba/games': () => cbaGames(),
  '/proxy/cba/league': () => cbaLeague(),
  '/proxy/wcba/games': () => wcbaGames(),
  '/proxy/wcba/league': () => wcbaLeague(),
  '/proxy/snooker/games': () => wstGames(),
  '/proxy/snooker/league': () => wstLeague(),
  '/proxy/green/rankings': () => greenRankings(),
  '/proxy/green/matches': () => greenMatches()
};

async function handleRequest(req, res) {
  const parsed = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }
  if (parsed.pathname === '/') return sendJson(res, 200, { ok: true, service: 'sports-hub-proxy', time: new Date().toISOString() });

  /* 访问限流：按档位 + 客户端 IP 固定窗口；OPTIONS 与健康检查不纳入 */
  let bucket = null;
  if (parsed.pathname === '/proxy/account/register' || parsed.pathname === '/proxy/account/login') bucket = 'auth';
  else if (parsed.pathname === '/proxy/account/sync') bucket = 'sync';
  else if (parsed.pathname.startsWith('/proxy/')) bucket = 'public';
  if (bucket) {
    const rl = rateCheck(bucket, req);
    if (!rl.ok) {
      res.writeHead(429, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Retry-After': String(rl.retryAfter)
      });
      return res.end(JSON.stringify({ ok: false, error: 'too many requests', retryAfter: rl.retryAfter }));
    }
  }

  /* 账号注册：昵称 + 密码，密码加盐 sha256，快照初始为空 */
  if (parsed.pathname === '/proxy/account/register' && req.method === 'POST') {
    try {
      const b = await readBody(req);
      const name = String(b.name || '').trim(); const pass = String(b.pass || '');
      if (!name || !pass) return sendJson(res, 400, { ok: false, error: 'name and password required' });
      if (accounts[name]) return sendJson(res, 409, { ok: false, error: 'name already exists' });
      const salt = crypto.randomBytes(8).toString('hex');
      accounts[name] = { salt, passHash: hashPass(salt, pass), snapshot: emptySnapshot() };
      saveAccounts();
      return sendJson(res, 200, { ok: true, data: { name, token: makeToken(name) } });
    } catch (e) { return sendJson(res, 502, { ok: false, error: String(e && e.message || e) }); }
  }
  /* 账号登录：校验密码后返回会话 token */
  if (parsed.pathname === '/proxy/account/login' && req.method === 'POST') {
    try {
      const b = await readBody(req);
      const name = String(b.name || '').trim(); const pass = String(b.pass || '');
      const a = accounts[name];
      if (!a || hashPass(a.salt, pass) !== a.passHash) return sendJson(res, 401, { ok: false, error: 'invalid name or password' });
      return sendJson(res, 200, { ok: true, data: { name, token: makeToken(name) } });
    } catch (e) { return sendJson(res, 502, { ok: false, error: String(e && e.message || e) }); }
  }
  /* 云端快照：GET 拉取；POST 按时间戳最新优先+并集合并到云端（多设备互不覆盖）。token 走 query 或 body */
  if (parsed.pathname === '/proxy/account/sync') {
    let body = {};
    if (req.method === 'POST') { try { body = await readBody(req); } catch (e) { body = {}; } }
    const token = parsed.searchParams.get('token') || body.token || '';
    const name = tokenName(token);
    if (!name) return sendJson(res, 401, { ok: false, error: 'invalid token' });
    if (req.method === 'GET') return sendJson(res, 200, { ok: true, data: accounts[name].snapshot || emptySnapshot() });
    if (req.method === 'POST') {
      const data = body.data || {};
      accounts[name].snapshot = mergeSnapshot(accounts[name].snapshot || emptySnapshot(), data);
      saveAccounts();
      return sendJson(res, 200, { ok: true, data: accounts[name].snapshot });
    }
  }

  if (parsed.pathname === '/proxy/raw') return handleRaw(req, res, parsed);
  if (parsed.pathname === '/proxy/espn') return handleEspn(req, res, parsed);
  if (parsed.pathname === '/proxy/mlb') return handleMlb(req, res, parsed);

  /* 聚合全量赛程：一条请求返回代理侧全部联赛合并去重后的 game[] */
  if (parsed.pathname === '/proxy/games/all') {
    try { return sendJson(res, 200, { ok: true, data: await allGames() }); }
    catch (e) { return sendJson(res, 502, { ok: false, error: String(e && e.message || e) }); }
  }

  /* 腾讯体育转发适配器：league=前端联赛ID；game 另需 mid=<联赛ID:比赛ID> */
  if (parsed.pathname === '/proxy/tencent/games') {
    try { return sendJson(res, 200, { ok: true, data: await txGames(parsed.searchParams.get('league') || '') }); }
    catch (e) { return sendJson(res, 502, { ok: false, error: String(e && e.message || e) }); }
  }
  if (parsed.pathname === '/proxy/tencent/league') {
    try { return sendJson(res, 200, { ok: true, data: await txLeague(parsed.searchParams.get('league') || '') }); }
    catch (e) { return sendJson(res, 502, { ok: false, error: String(e && e.message || e) }); }
  }
  if (parsed.pathname === '/proxy/tencent/game') {
    try {
      const g = await txGame(parsed.searchParams.get('league') || '', parsed.searchParams.get('mid') || '');
      return g ? sendJson(res, 200, { ok: true, data: g }) : sendJson(res, 404, { ok: false, error: 'game not found' });
    } catch (e) { return sendJson(res, 502, { ok: false, error: String(e && e.message || e) }); }
  }

  /* 懂球帝：足球积分榜 + 射手/助攻/射门榜（SSR HTML 解析） */
  if (parsed.pathname === '/proxy/dongqiudi/league') {
    try { return sendJson(res, 200, { ok: true, data: await dqLeague(parsed.searchParams.get('league') || '') }); }
    catch (e) { return sendJson(res, 502, { ok: false, error: String(e && e.message || e) }); }
  }
  /* 直播吧：NBA 东西部排行 + 得分/篮板/助攻/抢断/盖帽榜（JSON） */
  if (parsed.pathname === '/proxy/zhibo8/league') {
    try { return sendJson(res, 200, { ok: true, data: await zbLeague(parsed.searchParams.get('league') || '') }); }
    catch (e) { return sendJson(res, 502, { ok: false, error: String(e && e.message || e) }); }
  }

  /* 中超 CFL 官网：赛程/比分（无跨域头，经本地代理转发；积分榜/名单走兜底） */
  if (parsed.pathname === '/proxy/cfl/games') {
    try { return sendJson(res, 200, { ok: true, data: await cflGames() }); }
    catch (e) { return sendJson(res, 502, { ok: false, error: String(e && e.message || e) }); }
  }
  if (parsed.pathname === '/proxy/cfl/league') {
    try { return sendJson(res, 200, { ok: true, data: await cflLeague() }); }
    catch (e) { return sendJson(res, 502, { ok: false, error: String(e && e.message || e) }); }
  }

  /* 绿台记：单场详情（局级比分/本场统计/赛季生涯/交手） */
  if (parsed.pathname === '/proxy/green/match') {
    try {
      const g = await greenMatch(parsed.searchParams.get('uuid') || '');
      return g ? sendJson(res, 200, { ok: true, data: g }) : sendJson(res, 404, { ok: false, error: 'match not found' });
    } catch (e) { return sendJson(res, 502, { ok: false, error: String(e && e.message || e) }); }
  }

  const handler = routes[parsed.pathname];
  if (!handler) return sendJson(res, 404, { error: 'not found: ' + parsed.pathname });

  try {
    const data = await handler();
    sendJson(res, 200, { ok: true, data });
  } catch (e) {
    sendJson(res, 502, { ok: false, error: String(e && e.message || e) });
  }
}

/* 配了 TLS 证书/私钥则起 https，否则 http（回环或反代终结 TLS） */
const server = USE_TLS
  ? https.createServer({ cert: TLS_CERT, key: TLS_KEY }, handleRequest)
  : http.createServer(handleRequest);

function startProxy(port) {
  const p = Number(port || PORT);
  const host = process.env.PROXY_HOST || '127.0.0.1';
  const proto = USE_TLS ? 'https' : 'http';
  return server.listen(p, host, () => {
    console.log(`[sports-hub-proxy] listening on ${proto}://${host}:${p}`);
  });
}

/* 直接 `node server.js` 时自行启动；被 Electron 主进程 require 时由调用方 startProxy */
if (require.main === module) startProxy(PORT);

module.exports = { startProxy, server };
