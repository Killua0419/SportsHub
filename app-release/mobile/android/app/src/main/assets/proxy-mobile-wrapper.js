/* =====================================================================
 * 手机端本地代理（前端侧）
 * PC 版 proxy.js 的解析逻辑整段搬到这里，唯一的改动是网络出口：
 * 不再由 Node 直连上游，而是交给壳里的 /proxy/raw 转发（Java 实现）。
 * 这样手机端返回结构与 PC 版完全一致，前端适配器零改动。
 * ===================================================================== */

var SP_RAW_ENDPOINT = 'http://127.0.0.1:8787/proxy/raw';

function rawText(url, opts) {
  opts = opts || {};
  return new Promise(function (resolve, reject) {
    if (!url) return reject(new Error('raw missing url'));
    var x = new XMLHttpRequest();
    var q = SP_RAW_ENDPOINT + '?url=' + encodeURIComponent(url);
    if (opts.referer) q += '&referer=' + encodeURIComponent(opts.referer);
    if (opts.decrypt) q += '&decrypt=' + encodeURIComponent(opts.decrypt);
    x.open(opts.method || 'GET', q, true);
    x.timeout = opts.timeout || 20000;
    if (opts.method === 'POST') x.setRequestHeader('Content-Type', 'application/json');
    x.onload = function () {
      if (x.status >= 200 && x.status < 300) resolve(x.responseText);
      else reject(new Error('raw HTTP ' + x.status));
    };
    x.onerror = function () { reject(new Error('raw network error')); };
    x.ontimeout = function () { reject(new Error('raw timeout')); };
    x.send(opts.body || null);
  });
}

/* 覆盖逻辑段里的三个网络出口（原名已改为 __xxxOrig，这里才是真正生效的版本） */
async function fetchJson(url, referer) {
  const t = await rawText(url, { referer: referer || 'https://www.cba.net.cn/' });
  return JSON.parse(t);
}
async function fetchHtml(url, referer) {
  return await rawText(url, { referer: referer || '' });
}
async function fetchTencent(url) {
  const t = await rawText(url, { referer: 'https://sports.qq.com/' });
  const json = parseMaybeJsonp(t);
  if (!json || json.code !== 0) throw new Error('tx upstream code ' + (json && json.code));
  return json.data || {};
}
/* CBA 官网报文是 AES-128-ECB 加密的，解密交给壳（JCE），这里只负责把明文 JSON 解析出来 */
async function cbaRequest(method, path, body) {
  const t = await rawText(UPSTREAM.cbaData + path, {
    referer: 'https://www.cbaleague.com/',
    decrypt: 'cba',
    method: method || 'GET',
    body: body ? JSON.stringify(body) : null,
    timeout: 20000
  });
  return JSON.parse(t);
}

/* 聚合端点：一条请求返回腾讯各联赛 + CBA/WCBA/斯诺克/中超/绿台记合并去重后的 game[] */
async function allGames() {
  const txLids = Object.keys(TENCENT_LEAGUES).filter(function (l) { return l !== 'nba' && l !== 'csl'; });
  const withTO = function (p, ms) {
    return Promise.race([Promise.resolve(p), new Promise(function (res) { setTimeout(function () { res([]); }, ms); })]);
  };
  const settled = await Promise.allSettled(
    txLids.map(function (lid) { return withTO(txGames(lid), 3000); }).concat([
      withTO(wcbaGames(), 3000),
      withTO(wstGames(), 3000),
      withTO(cflGames(), 3000),
      withTO(greenMatches(), 3000)
    ])
  );
  const out = []; const seen = {};
  settled.forEach(function (r) {
    (r.value || []).forEach(function (g) {
      if (g && g.id && !seen[g.id]) { seen[g.id] = 1; out.push(g); }
    });
  });
  return out;
}

async function spHandle(path) {
  const u = new URL(path, 'http://127.0.0.1');
  const p = u.pathname;
  const q = u.searchParams;
  const lid = q.get('league') || '';

  if (p === '/') return { ok: true, service: 'sports-hub-proxy', time: new Date().toISOString() };
  if (p === '/proxy/games/all') return await allGames();
  if (p === '/proxy/tencent/games') return await txGames(lid);
  if (p === '/proxy/tencent/league') return await txLeague(lid);
  if (p === '/proxy/tencent/game') return await txGame(lid, q.get('mid') || '');
  if (p === '/proxy/dongqiudi/league') return await dqLeague(lid);
  if (p === '/proxy/zhibo8/league') return await zbLeague(lid);
  if (p === '/proxy/cfl/games') return await cflGames();
  if (p === '/proxy/cfl/league') return await cflLeague();
  if (p === '/proxy/cba/games') return await cbaGames();
  if (p === '/proxy/cba/league') return await cbaLeague();
  if (p === '/proxy/wcba/games') return await wcbaGames();
  if (p === '/proxy/wcba/league') return await wcbaLeague();
  if (p === '/proxy/snooker/games') return await wstGames();
  if (p === '/proxy/snooker/league') return await wstLeague();
  if (p === '/proxy/green/rankings') return await greenRankings();
  if (p === '/proxy/green/matches') return await greenMatches();
  if (p === '/proxy/green/match') return await greenMatch(q.get('uuid') || '');
  if (p === '/proxy/espn') {
    const t = await rawText(q.get('url') || '', { referer: 'https://www.espn.com/' });
    return JSON.parse(t);
  }
  if (p === '/proxy/mlb') {
    const t = await rawText(q.get('url') || '', { referer: 'https://www.mlb.com/' });
    return JSON.parse(t);
  }
  return null;
}

window.MobileProxy = {
  enabled: true,
  handle: spHandle,
  raw: rawText
};

/* 壳起在非默认端口时，把地址同步给前端设置 */
try {
  var pm = /proxyPort=(\d+)/.exec(location.search || '');
  if (pm && typeof Store !== 'undefined' && Store.settings && !Store.settings.proxyBase) {
    Store.settings.proxyBase = 'http://127.0.0.1:' + pm[1];
  }
} catch (e) {}
