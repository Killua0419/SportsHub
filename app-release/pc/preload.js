/* 桥接：软件内新窗口打开视频网站 + 一键确保本地代理在线；不开放 Node */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('__sportsHubShell', {
  isElectron: true,
  openWatch: (url) => {
    try { ipcRenderer.send('sports-hub:watch-open', String(url || '')); } catch (e) {}
  },
  /* 请求主进程启动/复用内嵌本地代理，返回 { ok, base }；前端据此无感切到实际端口 */
  ensureProxy: async () => {
    try { return await ipcRenderer.invoke('sports-hub:proxy-ensure'); }
    catch (e) { return { ok: false, base: null }; }
  }
});
