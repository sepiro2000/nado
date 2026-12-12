// 화면(renderer)에 노출하는 최소한의 API. 파일 경로와 Claude Code는 메인 프로세스만 다룬다.
const { contextBridge, ipcRenderer } = require('electron');

async function call(channel, arg) {
  const r = await ipcRenderer.invoke(channel, arg);
  if (!r || !r.ok) {
    const err = new Error((r && r.error) || '알 수 없는 오류');
    err.code = r && r.code;
    throw err;
  }
  return r.value;
}

function subscribe(channel, cb) {
  const fn = (_e, data) => cb(data);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
}

contextBridge.exposeInMainWorld('novel', {
  platform: process.platform,
  settings: {
    get: () => call('settings:get'),
    set: (patch) => call('settings:set', patch),
    chooseLibrary: () => call('settings:chooseLibrary'),
  },
  library: {
    list: () => call('library:list'),
    create: (init) => call('library:create', init),
    createFromOutline: (outline, params) => call('library:createFromOutline', { outline, params }),
    openFolder: () => call('library:openFolder'),
  },
  work: {
    open: (dir) => call('work:open', { dir }),
    readChapter: (dir, id) => call('work:readChapter', { dir, id }),
    saveChapter: (dir, id, text) => call('work:saveChapter', { dir, id, text }),
    saveBible: (dir, text) => call('work:saveBible', { dir, text }),
    update: (dir, patch) => call('work:update', { dir, patch }),
    addChapter: (dir, opts) => call('work:addChapter', { dir, ...opts }),
    updateChapter: (dir, id, patch) => call('work:updateChapter', { dir, id, patch }),
    moveChapter: (dir, id, toIndex) => call('work:moveChapter', { dir, id, toIndex }),
    deleteChapter: (dir, id) => call('work:deleteChapter', { dir, id }),
    reveal: (dir) => call('work:reveal', { dir }),
    export: (dir, format, options) => call('work:export', { dir, format, options }),
  },
  ai: {
    status: (refresh) => call('ai:status', { refresh }),
    start: (task, params, dir, chapterId) => call('ai:start', { task, params, dir, chapterId }),
    cancel: (jobId) => call('ai:cancel', { jobId }),
    onEvent: (cb) => subscribe('ai:event', cb),
  },
  openExternal: (url) => call('app:openExternal', { url }),
  onMenu: (cb) => subscribe('menu', cb),
  onFlushRequest: (cb) => subscribe('app:flush', async () => {
    let ok = false;
    try { ok = (await cb()) !== false; } finally { ipcRenderer.send('app:flushed', ok); }
  }),
});
