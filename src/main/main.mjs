// NADO — Electron 메인 프로세스.
// 화면(renderer)은 샌드박스 안에서만 돌고, 파일과 Claude Code는 이 프로세스가 대신 다룬다.
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, session, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkClaude, ClaudeError } from './claude-runner.mjs';
import { AiError, runTask, TASKS, workFromOutline } from './ai.mjs';
import * as lib from './library.mjs';
import { buildDocx } from './docx.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RENDERER = join(HERE, '..', 'renderer', 'index.html');
const isMac = process.platform === 'darwin';

// 테스트용: 사용자 데이터 폴더를 바꿀 수 있게 (ready 전에 해야 함)
if (process.env.NADO_USER_DATA) app.setPath('userData', process.env.NADO_USER_DATA);

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
let quitting = false;
app.on('before-quit', () => { quitting = true; });

// ---------------- 설정 ----------------
const MODELS = ['default', 'opus', 'sonnet', 'haiku'];
let settings = { libraryDir: '', model: 'default', externalWorks: [] };
const settingsFile = () => join(app.getPath('userData'), 'settings.json');

async function loadSettings() {
  try { settings = { ...settings, ...JSON.parse(await readFile(settingsFile(), 'utf8')) }; } catch { /* 처음 실행 */ }
  if (!settings.libraryDir) settings.libraryDir = process.env.NADO_LIBRARY_DIR || join(app.getPath('documents'), 'NADO');
  if (!MODELS.includes(settings.model)) settings.model = 'default';
  // 「열기…」로 연 작품 폴더(작품 폴더 밖)는 기억해 두고, 다시 켜도 열 수 있게 한다.
  settings.externalWorks = (Array.isArray(settings.externalWorks) ? settings.externalWorks : []).filter((d) => typeof d === 'string' && d).slice(0, 30);
  for (const d of settings.externalWorks) allowed.add(resolve(d));
}
async function saveSettings() {
  await mkdir(app.getPath('userData'), { recursive: true });
  await writeFile(settingsFile(), `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
}

// ---------------- 접근 허용한 작품 폴더 ----------------
// (작품 폴더 안의 작품 + 사용자가 대화상자로 직접 고른 작품)
// 화면이 보낸 경로를 그대로 믿지 않는다: 서재 안의 작품이거나, 사용자가 대화상자로 직접 고른 작품만 다룬다.
const allowed = new Set();
async function assertWork(dir) {
  if (typeof dir !== 'string' || !dir) throw new lib.LibraryError('작품이 지정되지 않았습니다.');
  const d = resolve(dir);
  const inLibrary = lib.isInside(settings.libraryDir, d) && resolve(dirname(d)) === resolve(settings.libraryDir);
  if (!(allowed.has(d) || inLibrary) || !(await lib.isWorkDir(d))) throw new lib.LibraryError('열 수 없는 작품 폴더입니다.');
  allowed.add(d);
  return d;
}

// ---------------- Claude Code 점검 (문제가 있으면 매번 다시 확인) ----------------
let pre = null;
let preAt = 0;
let preRunning = null;
function preflight(force = false) {
  if (!force && pre?.ok && Date.now() - preAt < 5 * 60_000) return Promise.resolve(pre);
  preRunning ??= checkClaude().then((r) => { pre = r; preAt = Date.now(); return r; }).finally(() => { preRunning = null; });
  return preRunning;
}

// ---------------- IPC ----------------
// 결과를 {ok, value | error}로 감싸 화면에 깔끔한 오류 문구만 전달한다.
// 요청이 우리 화면(index.html)에서 왔는지: URL 인코딩 차이를 피하려고 파일 경로로 비교한다.
// (화면은 pathToFileURL로 연다. loadFile은 경로의 '%'를 이스케이프하지 않아 되돌릴 수 없는 URL이 된다.)
function fromRenderer(event) {
  try {
    const url = event.senderFrame?.url || '';
    return url.startsWith('file:') && resolve(fileURLToPath(url.split(/[?#]/)[0])) === resolve(RENDERER);
  } catch { return false; }
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, arg = {}) => {
    if (!fromRenderer(event)) return { ok: false, error: '허용되지 않은 요청입니다.' };
    try {
      return { ok: true, value: await fn(arg ?? {}, event) };
    } catch (e) {
      const known = e instanceof lib.LibraryError || e instanceof AiError || e instanceof ClaudeError;
      if (!known) console.error(`[${channel}]`, e);
      return { ok: false, error: known ? e.message : `처리하지 못했습니다: ${e.message}`, code: e.code || null };
    }
  });
}

const jobs = new Map(); // jobId → { ac, wcId }

function registerIpc() {
  handle('settings:get', () => ({ libraryDir: settings.libraryDir, model: settings.model }));
  handle('settings:set', async ({ model }) => {
    if (model !== undefined) {
      if (!MODELS.includes(model)) throw new lib.LibraryError('알 수 없는 모델입니다.');
      settings.model = model;
    }
    await saveSettings();
    return { libraryDir: settings.libraryDir, model: settings.model };
  });
  handle('settings:chooseLibrary', async (_a, event) => {
    const r = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
      title: '작품을 저장할 폴더 선택', defaultPath: settings.libraryDir, properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    settings.libraryDir = r.filePaths[0];
    await saveSettings();
    return settings.libraryDir;
  });

  handle('library:list', async () => {
    const works = await lib.listWorks(settings.libraryDir, settings.externalWorks);
    for (const w of works) allowed.add(resolve(w.dir));
    return { libraryDir: settings.libraryDir, works };
  });
  handle('library:create', async (init) => {
    const r = await lib.createWork(settings.libraryDir, { title: init.title, logline: init.logline, genre: init.genre, tone: init.tone });
    allowed.add(resolve(r.dir));
    return r.dir;
  });
  handle('library:createFromOutline', async ({ outline, params }) => {
    if (!outline || typeof outline !== 'object' || !Array.isArray(outline.chapters)) throw new lib.LibraryError('설계도가 올바르지 않습니다.');
    const r = await lib.createWork(settings.libraryDir, workFromOutline(outline, params || {}));
    allowed.add(resolve(r.dir));
    return r.dir;
  });
  handle('library:openFolder', async (_a, event) => {
    const r = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
      title: '작품 폴더 열기', defaultPath: settings.libraryDir, properties: ['openDirectory'],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const d = resolve(r.filePaths[0]);
    if (!(await lib.isWorkDir(d))) throw new lib.LibraryError('NADO 작품 폴더가 아닙니다 (work.json이 없습니다).');
    allowed.add(d);
    const inLibrary = resolve(dirname(d)) === resolve(settings.libraryDir);
    if (!inLibrary) {
      settings.externalWorks = [d, ...settings.externalWorks.filter((x) => resolve(x) !== d)].slice(0, 30);
      await saveSettings().catch(() => {});
    }
    return d;
  });

  handle('work:open', async ({ dir }) => lib.openWork(await assertWork(dir)));
  handle('work:readChapter', async ({ dir, id }) => lib.readChapter(await assertWork(dir), id));
  handle('work:saveChapter', async ({ dir, id, text }) => lib.saveChapter(await assertWork(dir), id, text));
  handle('work:saveBible', async ({ dir, text }) => lib.saveBible(await assertWork(dir), text));
  handle('work:update', async ({ dir, patch }) => lib.updateWork(await assertWork(dir), patch));
  handle('work:addChapter', async ({ dir, title, note, afterId }) => lib.addChapter(await assertWork(dir), { title, note, afterId }));
  handle('work:updateChapter', async ({ dir, id, patch }) => lib.updateChapter(await assertWork(dir), id, patch));
  handle('work:moveChapter', async ({ dir, id, toIndex }) => lib.moveChapter(await assertWork(dir), id, toIndex));
  handle('work:deleteChapter', async ({ dir, id }) => lib.deleteChapter(await assertWork(dir), id, (file) => Promise.race([
    shell.trashItem(file),
    new Promise((_, reject) => setTimeout(() => reject(new Error('휴지통 응답 없음')), 5000)), // 그러면 작품 폴더 .trash/로
  ])));
  handle('work:reveal', async ({ dir }) => { shell.showItemInFolder(join(await assertWork(dir), lib.WORK_FILE)); });
  handle('work:export', async ({ dir, format, options }, event) => {
    const d = await assertWork(dir);
    const kind = Object.hasOwn(EXPORTS, format) ? EXPORTS[format] : null;
    if (!kind) throw new lib.LibraryError('알 수 없는 내보내기 형식입니다.');
    const { work } = await lib.openWork(d);
    const name = `${lib.safeFolderName(work.title)}.${kind.ext}`;
    let file;
    if (process.env.NADO_TEST_EXPORT_DIR) file = join(process.env.NADO_TEST_EXPORT_DIR, name); // 종단 간 테스트용 (대화상자 생략)
    else {
      const r = await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender), {
        title: `${kind.label}로 내보내기`, defaultPath: join(app.getPath('documents'), name),
        filters: [{ name: kind.label, extensions: [kind.ext] }],
      });
      if (r.canceled || !r.filePath) return null;
      file = extname(r.filePath).toLowerCase() === `.${kind.ext}` ? r.filePath : `${r.filePath}.${kind.ext}`;
    }
    await writeFile(file, await kind.make(d, options && typeof options === 'object' ? options : {}));
    return file;
  });

  handle('ai:status', ({ refresh }) => preflight(Boolean(refresh)));
  handle('ai:start', async ({ task, params, dir, chapterId }, event) => {
    if (!Object.hasOwn(TASKS, task)) throw new AiError('알 수 없는 기능입니다.');
    const status = await preflight();
    if (!status.ok) throw new ClaudeError(status.message, { code: status.problem });
    const workDir = TASKS[task].needsWork ? await assertWork(dir) : undefined;
    const wc = event.sender;
    const jobId = randomUUID();
    const ac = new AbortController();
    jobs.set(jobId, { ac, wcId: wc.id });
    const send = (ev) => { if (!wc.isDestroyed()) wc.send('ai:event', { jobId, ...ev }); };
    runTask(task, params, { dir: workDir, chapterId, model: settings.model === 'default' ? undefined : settings.model, signal: ac.signal, emit: send })
      .then((r) => send({ type: 'done', ...r }))
      .catch((e) => {
        if (!(e instanceof ClaudeError || e instanceof AiError || e instanceof lib.LibraryError)) console.error('[ai]', e);
        send({ type: 'error', message: e.message, code: e.code || null });
        if (e.code && ['not_found', 'outdated', 'logged_out', 'auth_failed', 'not_runnable'].includes(e.code)) pre = null;
      })
      .finally(() => jobs.delete(jobId));
    return jobId;
  });
  handle('ai:cancel', ({ jobId }) => { jobs.get(jobId)?.ac.abort(); return true; });

  handle('app:openExternal', ({ url }) => {
    if (typeof url === 'string' && /^https:\/\/(code\.claude\.com|docs\.claude\.com|www\.anthropic\.com|claude\.ai)\//.test(url)) shell.openExternal(url);
  });

  // 창을 닫기 전 화면이 마지막 저장을 끝냈다는 신호
  ipcMain.on('app:flushed', (event, ok) => { if (fromRenderer(event)) flushWaiters.get(event.sender.id)?.(ok === true); });
}

const flushWaiters = new Map();

const EXPORTS = {
  docx: {
    ext: 'docx', label: 'Word 문서',
    make: async (d, o) => buildDocx(await lib.collectWork(d), {
      font: o.font === 'sans' ? 'sans' : 'serif',
      sizePt: [10, 10.5, 11, 12].includes(Number(o.sizePt)) ? Number(o.sizePt) : 11,
      lineSpacing: [1.5, 1.6, 1.8, 2].includes(Number(o.lineSpacing)) ? Number(o.lineSpacing) : 1.6,
      indent: o.indent !== false,
    }),
  },
  txt: { ext: 'txt', label: '텍스트', make: (d) => lib.exportText(d) },
  md: { ext: 'md', label: '마크다운', make: (d) => lib.exportMarkdown(d) },
};

// ---------------- 메뉴 ----------------
function buildMenu() {
  // 창을 모두 닫은 뒤(맥에서는 앱이 남는다) 메뉴를 고르면 창부터 다시 연다.
  const send = (cmd) => () => {
    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
    if (!win) { // 창을 다시 열고, 화면이 준비되면 고른 명령을 전한다
      const w = createWindow();
      w.webContents.once('did-finish-load', () => { if (!w.isDestroyed()) w.webContents.send('menu', cmd); });
      return;
    }
    if (!win.isFocused()) { if (win.isMinimized()) win.restore(); win.focus(); }
    win.webContents.send('menu', cmd);
  };
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about', label: `${app.name} 정보` },
        { type: 'separator' },
        { label: '설정…', accelerator: 'Cmd+,', click: send('app.settings') },
        { type: 'separator' },
        { role: 'hide', label: `${app.name} 가리기` },
        { role: 'hideOthers', label: '기타 가리기' },
        { role: 'unhide', label: '모두 보기' },
        { type: 'separator' },
        { role: 'quit', label: `${app.name} 종료` },
      ],
    }] : []),
    {
      label: '파일',
      submenu: [
        { label: '새 문서…', accelerator: 'CmdOrCtrl+N', click: send('file.newWork') },
        { label: 'AI와 함께 소설 쓰기…', accelerator: 'CmdOrCtrl+Shift+N', click: send('file.planWork') },
        { label: '새 장', accelerator: 'CmdOrCtrl+Alt+N', click: send('file.newChapter') },
        { type: 'separator' },
        { label: '홈', accelerator: 'CmdOrCtrl+Shift+H', click: send('file.library') },
        { label: '열기…', accelerator: 'CmdOrCtrl+O', click: send('file.openFolder') },
        { label: isMac ? 'Finder에서 보기' : '폴더 열기', click: send('file.reveal') },
        { type: 'separator' },
        { label: '저장', accelerator: 'CmdOrCtrl+S', click: send('file.save') },
        { label: '내보내기…', accelerator: 'CmdOrCtrl+Shift+E', click: send('file.export') },
        { type: 'separator' },
        { role: 'close', label: '창 닫기' },
        ...(isMac ? [] : [{ type: 'separator' }, { label: '설정…', accelerator: 'Ctrl+,', click: send('app.settings') }, { role: 'quit', label: '종료' }]),
      ],
    },
    {
      label: '편집',
      submenu: [
        { role: 'undo', label: '실행 취소' },
        { role: 'redo', label: '다시 실행' },
        { type: 'separator' },
        { role: 'cut', label: '오려두기' },
        { role: 'copy', label: '복사하기' },
        { role: 'paste', label: '붙여넣기' },
        { role: 'pasteAndMatchStyle', label: '스타일 없이 붙여넣기' },
        { role: 'selectAll', label: '모두 선택' },
        { type: 'separator' },
        { label: '찾기…', accelerator: 'CmdOrCtrl+F', click: send('edit.find') },
      ],
    },
    {
      label: '함께 쓰기',
      submenu: [
        { label: '커서에서 이어 쓰기', accelerator: 'CmdOrCtrl+J', click: send('ai.continue') },
        { label: '선택 부분 고치기', accelerator: 'CmdOrCtrl+E', click: send('ai.rewrite') },
        { label: '이 장 전체 고치기', click: send('ai.revise') },
        { label: '다음 장 이어 쓰기', click: send('ai.next') },
        { label: '묻기', accelerator: 'CmdOrCtrl+K', click: send('ai.ask') },
        { type: 'separator' },
        { label: '이 장 초안 쓰기', click: send('ai.draft') },
        { label: '빈 장 모두 초안 쓰기', click: send('ai.draftAll') },
        { label: '설정 점검', click: send('ai.check') },
        { label: '장 요약', click: send('ai.summarize') },
        { type: 'separator' },
        { label: '중단', accelerator: 'CmdOrCtrl+.', click: send('ai.cancel') },
      ],
    },
    {
      label: '보기',
      submenu: [
        { label: '집중 모드', accelerator: 'CmdOrCtrl+Shift+F', click: send('view.focus') },
        { label: '사이드바', accelerator: 'CmdOrCtrl+Alt+S', click: send('view.sidebar') },
        { label: '함께 쓰기 패널', accelerator: 'CmdOrCtrl+\\', click: send('view.ai') },
        { type: 'separator' },
        { role: 'zoomIn', label: '확대' },
        { role: 'zoomOut', label: '축소' },
        { role: 'resetZoom', label: '실제 크기' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '전체 화면' },
        ...(app.isPackaged ? [] : [{ role: 'toggleDevTools', label: '개발자 도구' }]),
      ],
    },
    { role: 'windowMenu', label: '윈도우' },
    {
      role: 'help', label: '도움말',
      submenu: [{ label: 'Claude Code 설치 안내', click: () => shell.openExternal('https://code.claude.com/docs/en/setup') }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------------- 창 ----------------
function createWindow() {
  const win = new BrowserWindow({
    width: 1280, height: 840, minWidth: 1000, minHeight: 600, show: false,
    title: 'NADO',
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    ...(isMac ? { trafficLightPosition: { x: 16, y: 16 } } : {}),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#17140f' : '#f7f4ee',
    webPreferences: {
      preload: join(HERE, 'preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false, spellcheck: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.loadURL(pathToFileURL(RENDERER).href);

  // 닫기 전에 화면에 "지금 저장" 요청 → 저장했다는 신호를 받은 뒤 닫는다.
  // 저장하지 못했거나 응답이 없으면, 저장하지 않은 채 닫을지 작가에게 묻는다.
  const wcId = win.webContents.id;
  const stopJobs = () => { for (const [id, j] of jobs) if (j.wcId === wcId) { j.ac.abort(); jobs.delete(id); } };
  let canClose = false;
  let asking = false;
  win.on('close', (e) => {
    if (canClose || win.webContents.isDestroyed() || win.webContents.isCrashed()) { stopJobs(); return; }
    e.preventDefault();
    if (asking || flushWaiters.has(wcId)) return;
    let timer;
    const settle = (ok) => {
      clearTimeout(timer);
      flushWaiters.delete(wcId);
      if (win.isDestroyed()) return;
      if (!ok) {
        asking = true;
        const r = dialog.showMessageBoxSync(win, {
          type: 'warning', buttons: ['닫지 않기', '저장하지 않고 닫기'], defaultId: 0, cancelId: 0,
          message: '저장하지 못한 내용이 있습니다.',
          detail: '지금 닫으면 마지막으로 고친 내용이 사라질 수 있습니다. 「닫지 않기」를 누르고 제목 줄의 저장 상태를 확인해 주세요.',
        });
        asking = false;
        if (r === 0) { quitting = false; return; }
      }
      canClose = true;
      stopJobs();
      win.close();
      if (quitting) app.quit(); // ⌘Q로 닫는 중이었다면 저장을 마친 뒤 이어서 종료
    };
    timer = setTimeout(() => settle(false), 8000);
    flushWaiters.set(wcId, settle);
    win.webContents.send('app:flush');
  });
  return win;
}

// ---------------- 시작 ----------------
app.on('web-contents-created', (_e, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (e) => e.preventDefault());
  contents.on('will-attach-webview', (e) => e.preventDefault());
});

app.on('second-instance', () => {
  const w = BrowserWindow.getAllWindows()[0];
  if (w) { if (w.isMinimized()) w.restore(); w.focus(); } else if (app.isReady()) createWindow();
});

if (gotLock) app.whenReady().then(async () => {
  // 권한은 클립보드 쓰기(「복사」 버튼)만 허용
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'clipboard-sanitized-write'));
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => perm === 'clipboard-sanitized-write');
  await loadSettings();
  registerIpc();
  buildMenu();
  createWindow();
  preflight(true); // 첫 화면이 뜨는 동안 미리 점검
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  for (const j of jobs.values()) j.ac.abort();
  if (!isMac) app.quit();
});
