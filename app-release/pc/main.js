const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const http = require('http');
let proxyServer = null;
let proxyPort = 8787;

/* 观看页「在软件内新窗口打开」：白名单校验后由主进程开应用内窗口，不交给系统浏览器 */
const WATCH_HOSTS = [
  'sports.qq.com', 'miguvideo.com', 'tv.cctv.com', 'douyin.com', 'youtube.com',
  'bilibili.com', 'twitch.tv', 'nba.com', 'mlb.com', 'fifa.com', 'wst.tv',
  'espn.com', 'huajiaedu.com', 'huajiasd.com'
];
ipcMain.on('sports-hub:watch-open', (event, rawUrl) => {
  let u = null;
  try { u = new URL(String(rawUrl || '')); } catch (e) { return; }
  if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:')) return;
  const host = u.hostname.toLowerCase();
 if (!WATCH_HOSTS.some(h => host === h || host.endsWith('.' + h))) return;
  const win = new BrowserWindow({
    width: 1100,
    height: 820,
    backgroundColor: '#0B0818',
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  win.webContents.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.234 Safari/537.36');
  win.loadURL(u.href);
});

/* 探测某个回环端口上是否已有可用的赛事代理（200 即视为在线） */
function pingProxy(port, timeout = 1200) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', timeout }, (res) => {
      res.resume();
      resolve(!!(res.statusCode && res.statusCode >= 200 && res.statusCode < 500));
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

/* 启动内嵌代理并等待 listening/error，避免"启动了但没起来"也当成功 */
function launchProxy(port) {
  return new Promise((resolve) => {
    try {
      const proxy = require('./proxy');
      const srv = proxy.startProxy(port);
      let settled = false;
      const ok = () => { if (!settled) { settled = true; proxyServer = srv; proxyPort = port; resolve(true); } };
      const fail = () => { if (!settled) { settled = true; resolve(false); } };
      srv.once('listening', ok);
      srv.once('error', (err) => {
        if (err && err.code === 'EADDRINUSE') {
          console.log('[sports-hub] 端口 ' + port + ' 已被占用，尝试复用现有服务');
        } else {
          console.error('[sports-hub] 代理启动异常:', (err && err.message) || err);
        }
        fail();
      });
      /* 兜底：3 秒还没有结论就按端口探测结果判断 */
      setTimeout(async () => { if (!settled) { settled = true; resolve(await pingProxy(port)); } }, 3000);
    } catch (e) {
      console.error('[sports-hub] 内嵌代理不可用:', (e && e.message) || e);
      resolve(false);
    }
  });
}

/* 幂等确保代理在线：已在跑就直接复用；没跑就起 8787；8787 被占且不是代理则换 8788 */
async function ensureProxy() {
  if (await pingProxy(8787)) { proxyPort = 8787; return { ok: true, base: 'http://127.0.0.1:8787' }; }
  if (await launchProxy(8787)) return { ok: true, base: 'http://127.0.0.1:8787' };
  if (await pingProxy(8787)) return { ok: true, base: 'http://127.0.0.1:8787' };
  if (await launchProxy(8788)) return { ok: true, base: 'http://127.0.0.1:8788' };
  if (await pingProxy(8788)) return { ok: true, base: 'http://127.0.0.1:8788' };
  return { ok: false, base: null };
}

ipcMain.handle('sports-hub:proxy-ensure', async () => {
  try { return await ensureProxy(); } catch (e) { return { ok: false, base: null }; }
});

function createWindow () {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#1A1440',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  /* 公开数据源边缘会拦截带 Electron 标识的 UA，改为普通 Chrome UA */
  win.webContents.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.234 Safari/537.36');
  win.loadFile(path.join(__dirname, 'resources', '赛事中心.html'));
}

app.whenReady().then(async () => {
  /* 启动即拉起内嵌代理，无需用户手动跑 start-proxy.bat */
  await ensureProxy();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (proxyServer) { try { proxyServer.close(); } catch (e) {} }
  if (process.platform !== 'darwin') app.quit();
});
