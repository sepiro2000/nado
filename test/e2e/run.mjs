// 실제 Electron 앱을 띄워 DevTools 프로토콜로 조종하는 종단 간 테스트 (가짜 claude 사용, API 호출 없음).
//   npm run test:e2e
// 화면이 없는 Linux에서는 --ozone-platform=headless로 띄운다.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const APP = fileURLToPath(new URL('../..', import.meta.url));
const ELECTRON = createRequire(import.meta.url)('electron');
const FAKE = join(APP, 'test', 'fixtures', 'fake-claude.mjs');
const T = mkdtempSync(join(tmpdir(), 'nado-e2e-'));
const LIB = join(T, 'library');
const EXPORTS = join(T, 'exports');
const CTRL = join(T, 'ctrl.json');
mkdirSync(EXPORTS);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const ok = (cond, name, extra = '') => { if (cond) pass++; else fail++; console.log(`  ${cond ? '✓' : '✗'} ${name}${cond ? '' : ` ${extra}`}`); };
const ctrl = (o) => (o ? writeFileSync(CTRL, JSON.stringify(o)) : rmSync(CTRL, { force: true }));
const SHOTS = process.env.E2E_SCREENSHOT_DIR;
async function shot(page, name) {
  if (!SHOTS) return;
  const r = await page.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(r.result.data, 'base64'));
}

let port = 9600;
async function launch() {
  port++;
  const headless = process.platform === 'linux' && !process.env.DISPLAY;
  const args = [`--remote-debugging-port=${port}`, ...(headless ? ['--ozone-platform=headless', '--no-sandbox', '--disable-gpu'] : []), APP];
  const proc = spawn(ELECTRON, args, {
    cwd: APP, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CLAUDE_BIN: FAKE, FAKE_LOG: join(T, 'calls.log'), FAKE_CTRL: CTRL, FAKE_STEP: '40', NADO_USER_DATA: join(T, 'userdata'), NADO_LIBRARY_DIR: LIB, NADO_TEST_EXPORT_DIR: EXPORTS },
  });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  const exited = new Promise((r) => proc.on('exit', r));
  let target;
  for (let i = 0; i < 150 && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = list.find((t) => t.type === 'page' && t.url.endsWith('/renderer/index.html'));
    } catch { /* 아직 */ }
    if (!target) await sleep(100);
  }
  if (!target) { console.log(log); throw new Error('Electron 창을 찾지 못했습니다'); }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  let id = 0;
  const pending = new Map();
  const problems = [];
  ws.addEventListener('message', (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
    if (msg.method === 'Runtime.exceptionThrown') problems.push(`exception: ${msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text}`);
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') problems.push(`console: ${msg.params.args.map((a) => a.value ?? a.description).join(' ')}`);
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') problems.push(`log(${msg.params.entry.source}): ${msg.params.entry.text}`);
  });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 860, deviceScaleFactor: 1, mobile: false });
  const js = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) throw new Error(`${expression}\n→ ${r.result.exceptionDetails.exception?.description}`);
    return r.result?.result?.value;
  };
  const waitFor = async (expr, timeout = 15000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { try { if (await js(expr)) return true; } catch { /* 화면 전환 중 */ } await sleep(60); }
    return false;
  };
  const click = (sel) => js(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('없음: ${sel}'); el.click(); return true; })()`);
  const clickText = (sel, text) => js(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find((b) => b.textContent.trim() === ${JSON.stringify(text)}); if (!el) throw new Error('없음: ${text}'); el.click(); return true; })()`);
  const hasButton = (text) => `[...document.querySelectorAll('#ai-actions button')].some((b) => b.textContent === ${JSON.stringify(text)})`;
  const type = async (sel, text) => { await js(`document.querySelector(${JSON.stringify(sel)}).focus()`); await send('Input.insertText', { text }); };
  const key = async (k, code, vk, mods = 0) => {
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers: mods });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers: mods });
  };
  const press = async (text, timeout = 8000) => { if (!(await waitFor(hasButton(text), timeout))) throw new Error(`버튼이 나타나지 않음: ${text}`); await clickText('#ai-actions button', text); };
  return { proc, exited, send, js, waitFor, click, clickText, hasButton, press, type, key, problems, getLog: () => log, close: () => ws.close() };
}

const workDirs = () => readdirSync(LIB).filter((n) => existsSync(join(LIB, n, 'work.json')));
const readWork = (name) => JSON.parse(readFileSync(join(LIB, name, 'work.json'), 'utf8'));
const readCh = (name, id) => readFileSync(join(LIB, name, 'chapters', `${id}.md`), 'utf8');
const calls = () => readFileSync(join(T, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => typeof c.prompt === 'string');
// 이 테스트가 띄운 가짜 claude만 센다 (같은 컴퓨터에서 도는 다른 테스트는 무시).
const FAKE_RE = FAKE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fakeAlive = () => { try { return execFileSync('pgrep', ['-f', FAKE_RE], { encoding: 'utf8' }).trim(); } catch { return ''; } };
function unzip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = {};
  for (let i = 0; i < count; i++) {
    const size = buf.readUInt32LE(p + 20); const nameLen = buf.readUInt16LE(p + 28); const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    files[name] = inflateRawSync(buf.subarray(start, start + size)).toString('utf8');
    p += 46 + nameLen;
  }
  return files;
}

let app;
try {
  // ------------------------------------------------------------------
  console.log('\n[시작·보안]');
  app = await launch();
  const p = app;
  ok(await p.waitFor(`document.body.classList.contains('show-home') && document.querySelector('#library-path').textContent.length > 0`), '처음에는 홈 화면 (빈 문서 / AI와 함께 소설 쓰기 / 열기)');
  ok(await p.waitFor(`document.querySelector('#ai-pill').textContent.includes('구독 로그인')`), 'Claude Code 점검 통과 (구독 로그인)');
  await shot(p, '0-home');
  ok(await p.js(`typeof require === 'undefined' && typeof process === 'undefined' && typeof window.novel?.work?.open === 'function'`), '화면에 Node 노출 없음, 허용된 API만 있음');
  ok(await p.js(`window.novel.work.open('/etc').then(() => false, (e) => /열 수 없는/.test(e.message))`), '작품 폴더 밖은 열 수 없음');
  ok(await p.js(`window.novel.work.export('/etc', 'docx', {}).then(() => false, () => true)`), '작품 폴더 밖은 내보낼 수 없음');
  ok(await p.js(`window.open('https://example.com') === null`), '새 창 열기 차단');
  await p.js(`location.href = 'https://example.com'; true`);
  await sleep(300);
  ok(await p.js(`location.protocol === 'file:'`), '다른 페이지로 이동 차단');

  // ------------------------------------------------------------------
  console.log('\n[AI와 함께 소설 쓰기 → 단편 초고]');
  await p.click('#home-story');
  await p.click('#plan-sample');
  await p.js(`document.querySelector('#form-plan [name="preview"]').checked = true; document.querySelector('#form-plan').requestSubmit(); true`);
  ok(await p.waitFor(`!document.querySelector('#plan-go').hidden && document.querySelectorAll('#plan-preview ol li').length === 3`, 10000), '「설계도 먼저 보기」를 고르면 설계도를 보여 줌');
  await shot(p, '1-plan');
  await p.click('#plan-cancel');
  ok(await p.waitFor(`!document.querySelector('#dlg-plan').open`) && workDirs().length === 0, '취소하면 아무것도 만들지 않음');

  ctrl({ delay: 4000 });
  await p.click('#home-story');
  await p.click('#plan-sample');
  await p.js(`document.querySelector('#form-plan').requestSubmit(); true`);
  await p.waitFor(`planJob?.jobId`, 5000);
  let alive = false;
  for (let i = 0; i < 30 && !alive; i++) { await sleep(100); alive = Boolean(fakeAlive()); }
  ok(alive, '설계 중 (claude 실행 중)', alive ? '' : JSON.stringify(await p.js(`({ title: document.querySelector('#plan-result-title').textContent, progress: document.querySelector('#plan-progress').textContent, job: planJob && { id: planJob.jobId, c: planJob.cancelRequested } })`)) + `\n${readFileSync(join(T, 'calls.log'), 'utf8').trim().split('\n').slice(-3).map((l) => l.slice(0, 200)).join('\n')}`);
  await p.js(`document.querySelector('#dlg-plan').close(); true`); // Esc를 두 번 눌러 닫힌 경우와 같다
  let gone = false;
  for (let i = 0; i < 40 && !gone; i++) { await sleep(100); gone = !fakeAlive(); }
  ok(gone && workDirs().length === 0, '설계 대화상자가 닫히면 설계도 멈춤');

  ctrl({ step: 250 });
  await p.click('#home-story');
  await p.click('#plan-sample');
  await p.js(`document.querySelector('#form-plan [name="preview"]').checked = false; document.querySelector('#form-plan').requestSubmit(); true`);
  ok(await p.waitFor(`!document.body.classList.contains('show-home') && document.querySelectorAll('#chapter-list li').length === 3`, 10000), '설계가 끝나면 바로 작품이 열림 (3장)');
  ok(await p.waitFor(`!document.querySelector('#live-banner').hidden && editor.readOnly && editor.value.includes('초안 문단0')`, 8000), '1장이 문서 화면에 실시간으로 써짐 (읽기 전용)');
  ok(await p.js(`document.querySelector('#chapter-list li.writing') !== null && document.querySelector('#story-card h3').textContent.includes('초고를 쓰고 있어요')`), '목차와 패널에 진행 상황 표시');
  await shot(p, '2-writing');
  ok(await p.js(`document.querySelector('[data-task="revise"]').disabled && document.querySelector('[data-task="next"]').disabled`), '쓰는 동안 다른 AI 버튼은 잠김');
  ctrl({ step: 40 });
  ok(await p.waitFor(`document.querySelector('#story-card h3')?.textContent === '초고가 완성됐어요'`, 30000), '세 장을 다 쓰면 「초고가 완성됐어요」');
  const [W] = workDirs();
  let work = readWork(W);
  ok(work.chapters.every((c) => readCh(W, c.id).startsWith('초안 문단0')), '각 장 파일에 초고 저장');
  ok(await p.js(`state.doc.id === ${JSON.stringify(work.chapters[2].id)} && !editor.readOnly && document.querySelector('#live-banner').hidden`), '쓰는 장을 따라가다가 끝나면 편집 가능');
  const drafts = calls().filter((c) => c.prompt.includes('요청: 이 장의 초안을'));
  ok(drafts.length === 3 && drafts[1].prompt.includes('<앞 장의 끝부분>\n초안 문단0') && drafts[2].prompt.includes('이야기를 완결해 주세요') && !drafts[0].prompt.includes('완결'), '앞 장을 이어받고 마지막 장에서 완결');
  ok(drafts[0].prompt.includes('2,000~3,000자'), '짧은 단편 분량으로 요청');
  await shot(p, '3-done');

  // ------------------------------------------------------------------
  console.log('\n[함께 고치기]');
  await p.js(`document.querySelector('#chapter-list li:first-child .ch-btn').click(); true`);
  ok(await p.waitFor(`state.doc.id === ${JSON.stringify(work.chapters[0].id)} && editor.value.startsWith('초안 문단0')`), '1장 열기');
  await p.js(`document.querySelector('#ai-chips .chip:not(.run)').click(); true`);
  ok(await p.js(`document.querySelector('#ai-instruction').value === '결말을 반전으로 바꿔 줘'`), '부탁 예시를 누르면 부탁 칸이 채워짐');
  await p.click('[data-task="revise"]');
  ok(await p.waitFor(p.hasButton('이 장을 이걸로 바꾸기'), 8000), '「이 장 전체 고치기」 결과');
  const rv = calls().at(-1);
  ok(rv.prompt.includes('<고칠 장 원고>\n초안 문단0') && rv.prompt.includes('지시: 결말을 반전으로 바꿔 줘') && rv.prompt.includes('<뒤 장들의 메모>'), '장 전체·지시·뒤 장 메모를 보냄');
  await p.press('이 장을 이걸로 바꾸기');
  ok(await p.waitFor(`editor.value.startsWith('고친 장 문단0') && !editor.value.includes('초안 문단0')`), '장 전체가 바뀜');
  await p.js(`editor.focus(); document.execCommand('undo'); true`);
  ok(await p.js(`editor.value.startsWith('초안 문단0')`), '⌘Z로 원래 장으로 되돌림');
  await p.js(`document.execCommand('redo'); true`);

  await p.js(`const i = editor.value.indexOf('한글'); editor.focus(); editor.setSelectionRange(i, i + 6); editor.dispatchEvent(new Event('select')); true`);
  ok(await p.waitFor(`document.querySelector('#ai-chips .chip.run') !== null`), '선택하면 칩이 「바로 고치기」로 바뀜');
  await p.click('.chip.run[title*="간결하게"]');
  ok(await p.waitFor(p.hasButton('선택 부분 바꾸기'), 8000), '선택 부분 고치기 결과');
  await p.press('선택 부분 바꾸기');
  ok(await p.js(`editor.value.includes('고쳐 쓴 문장0')`), '선택한 부분만 바뀜');

  await p.js(`document.querySelector('#ai-instruction').value = ''; true`);
  await p.type('#ai-instruction', '이 장의 긴장감이 충분한가요?');
  await p.key('Enter', 'Enter', 13);
  ok(await p.waitFor(`document.querySelector('#ai-text').textContent.includes('편집자의 답0')`, 8000), 'Enter로 묻기 → 답변');
  await p.press('닫기');

  await p.js(`editor.setSelectionRange(editor.value.length, editor.value.length); editor.dispatchEvent(new Event('select')); true`);
  const nCalls = calls().length;
  await p.js(`MENU['ai.continue'](); MENU['ai.continue'](); true`); // ⌘J를 연달아 누름
  ok(await p.waitFor(p.hasButton('커서 위치에 넣기'), 8000), '커서에서 이어 쓰기 결과');
  await sleep(300);
  ok(calls().length === nCalls + 1, '단축키를 연달아 눌러도 claude는 한 번만 실행', `${calls().length - nCalls}번`);
  await p.press('커서 위치에 넣기');
  ok(await p.js(`editor.value.includes('이어 쓴 문단3')`), '커서 위치에 들어감');

  await p.click('[data-task="check"]');
  ok(await p.waitFor(`document.querySelectorAll('.issue').length === 1`, 8000), '설정 점검 결과가 사라지지 않고 표시됨');
  await p.press('닫기');
  await p.click('[data-task="summarize"]');
  ok(await p.waitFor(`document.querySelector('#ai-text').textContent.startsWith('요약:') && ${p.hasButton('장 메모로 저장')}`, 8000), '장 요약 결과 표시');
  await p.press('장 메모로 저장');
  ok(await p.waitFor(`document.querySelector('#chapter-note').value.startsWith('요약:')`), '요약을 장 메모로');
  await p.press('설정집에 추가');
  await sleep(400);
  ok(readFileSync(join(LIB, W, 'bible.md'), 'utf8').includes('- 새 인물: 우체부 김씨'), '설정집에 새 설정 추가');
  await p.press('닫기');

  // ------------------------------------------------------------------
  console.log('\n[다음 장 이어 쓰기·중단]');
  await p.js(`document.querySelector('#ai-instruction').value = '10년 뒤 후일담'; true`);
  ctrl({ step: 1500 });
  await p.click('[data-task="next"]');
  ok(await p.waitFor(`document.querySelectorAll('#chapter-list li').length === 4 && editor.readOnly && editor.value.includes('초안 문단0')`, 8000), '새 4장이 생기고 실시간으로 써짐');
  work = readWork(W);
  const ch4 = work.chapters[3];
  ok(ch4.note === '10년 뒤 후일담', '부탁이 새 장의 메모가 됨');
  ok(calls().at(-1).prompt.includes('완전히 끝맺지는 말아 주세요') && calls().at(-1).prompt.includes('작가의 방향 지시: 10년 뒤 후일담'), '이야기를 닫지 않고 부탁대로 이어 씀');
  await p.click('#live-stop');
  ok(await p.waitFor(`!editor.readOnly && document.querySelector('#live-banner').hidden`, 5000), '중단하면 바로 편집 가능');
  await sleep(300);
  ok(readCh(W, ch4.id).startsWith('초안 문단0') && !readCh(W, ch4.id).includes('초안 문단3'), '받은 데까지 저장됨');
  ok(!fakeAlive(), '중단하면 claude 프로세스도 끝남');
  ctrl({ step: 40 });

  // ------------------------------------------------------------------
  console.log('\n[워드처럼: 새 문서·서식·저장·내보내기]');
  await p.click('#tb-home');
  ok(await p.waitFor(`document.body.classList.contains('show-home') && document.querySelectorAll('.work-item').length === 1`), '홈에 최근 작품');
  await p.click('#home-blank');
  await p.js(`document.querySelector('#form-new').requestSubmit(); true`);
  ok(await p.waitFor(`!document.body.classList.contains('show-home') && state.work?.title === '제목 없는 소설'`), '제목 없이도 빈 문서 바로 시작');
  await p.type('#editor', '첫 문장. ');
  await p.js(`MENU['file.save'](); true`);
  ok(await p.waitFor(`document.querySelector('#save-state').textContent === '저장됨'`, 3000), '⌘S로 바로 저장');
  const W2 = workDirs().find((n) => n !== W);
  ok(readCh(W2, readWork(W2).chapters[0].id) === '첫 문장. ', '파일에 저장');
  await p.type('#editor', '바다에서 고래를 보았다.\n'.repeat(30) + '마지막 고래가 숨을 쉬었다.');
  await p.js(`MENU['edit.find'](); true`);
  await p.type('#find-input', '마지막 고래');
  await p.key('Enter', 'Enter', 13);
  ok(await p.waitFor(`!document.querySelector('.find-mark').hidden && document.querySelector('.find-mark mark').textContent === '마지막 고래' && document.activeElement.id === 'find-input'`), '찾기 칸에 있어도 찾은 곳이 칠해짐');
  ok(await p.js(`(() => { const m = document.querySelector('.find-mark mark').getBoundingClientRect(); const s = document.querySelector('#editor-scroll').getBoundingClientRect(); return m.top >= s.top && m.bottom <= s.bottom; })()`), '찾은 곳으로 스크롤');
  await shot(p, '4-find');
  await p.key('Escape', 'Escape', 27);
  ok(await p.waitFor(`document.querySelector('.find-mark').hidden && document.activeElement === editor && editor.value.slice(editor.selectionStart, editor.selectionEnd) === '마지막 고래'`), 'Esc로 닫으면 원고에서 선택된 채로 돌아감');
  await p.js(`editor.setSelectionRange(0, 0); MENU['edit.find'](); document.querySelector('#find-input').value = '바다'; findNext(false); findNext(true); true`);
  ok(await p.js(`editor.selectionStart === editor.value.lastIndexOf('바다')`), '맨 앞 결과에서 「이전」을 누르면 마지막 결과로');
  await p.key('Escape', 'Escape', 27);
  const paneW = (cls) => p.js(`(() => { document.body.classList.add(...${JSON.stringify(cls)}); const w = document.querySelector('#editor').getBoundingClientRect().width; const ai = document.querySelector('#ai-panel').getBoundingClientRect(); document.body.classList.remove(...${JSON.stringify(cls)}); return { w, aiX: ai.x }; })()`);
  const wFocus = await paneW(['focus']);
  const wNoSide = await paneW(['hide-sidebar']);
  ok(wFocus.w > 500 && wNoSide.w > 400 && wNoSide.aiX > 900, '집중 모드·목차 숨기기에서도 원고 칸이 제자리에 보임', JSON.stringify({ wFocus, wNoSide }));
  await p.click('#tb-focus');
  await shot(p, '5-focus');
  await p.click('#tb-sidebar');
  ok(await p.js(`!document.body.classList.contains('focus') && getComputedStyle(document.querySelector('#sidebar')).display !== 'none'`), '집중 모드에서 「목차」를 누르면 집중 모드를 끄고 목차를 보여 줌');
  await p.click('#nav-bible');
  ok(await p.waitFor(`state.doc?.kind === 'bible' && document.querySelector('[data-task="continue"]').disabled && document.querySelector('[data-task="rewrite"]').disabled && !document.querySelector('[data-task="ask"]').disabled`), '설정집에서는 이어 쓰기·고치기를 막고 묻기만 허용');
  await p.js(`document.querySelector('#chapter-list li .ch-btn').click(); true`);
  await p.waitFor(`state.doc?.kind === 'chapter'`);
  await p.js(`const s = document.querySelector('#fmt-font'); s.value = 'sans'; s.dispatchEvent(new Event('change')); const z = document.querySelector('#fmt-size'); z.value = '20'; z.dispatchEvent(new Event('change')); true`);
  ok(await p.js(`getComputedStyle(editor).fontSize === '20px' && getComputedStyle(document.documentElement).getPropertyValue('--ed-font').includes('sans')`), '서식 막대로 글꼴·크기 변경');
  await p.click('#fmt-page');
  ok(await p.js(`!document.body.classList.contains('page-view')`), '페이지 보기 끄기');
  await p.click('#fmt-page');

  await p.click('#tb-home');
  await p.waitFor(`document.body.classList.contains('show-home')`);
  await p.js(`[...document.querySelectorAll('.work-item')].find((b) => b.textContent.includes('한서윤의 서점')).click(); true`);
  ok(await p.waitFor(`state.work?.title === '한서윤의 서점'`), '최근 작품 다시 열기');
  await p.click('#fb-export');
  ok(await p.waitFor(`document.querySelector('#dlg-export').open`), '내보내기 대화상자');
  await p.js(`document.querySelector('#form-export').requestSubmit(); true`);
  const docxPath = join(EXPORTS, '한서윤의 서점.docx');
  ok(await p.waitFor(`document.querySelector('#toast').textContent.includes('내보냈습니다')`, 5000) && existsSync(docxPath), 'Word 문서로 내보냄');
  const docx = unzip(readFileSync(docxPath));
  ok((docx['word/document.xml'].match(/w:val="Heading1"/g) || []).length === 4 && docx['word/document.xml'].includes('고쳐 쓴 문장0'), 'Word 문서에 네 장과 고친 원고가 들어 있음');
  await p.click('#fb-export');
  await p.js(`const f = document.querySelector('#form-export'); f.format.value = 'txt'; f.dispatchEvent(new Event('change', { bubbles: true })); true`);
  ok(await p.js(`document.querySelector('#docx-options').disabled`), '텍스트를 고르면 Word 서식은 꺼짐');
  await p.js(`document.querySelector('#form-export').requestSubmit(); true`);
  ok(await p.waitFor(`document.querySelector('#toast').textContent.includes('.txt')`, 5000) && readFileSync(join(EXPORTS, '한서윤의 서점.txt'), 'utf8').startsWith('한서윤의 서점\n'), '텍스트로 내보냄');

  // ------------------------------------------------------------------
  console.log('\n[장 관리·한도]');
  await p.click('#add-chapter');
  ok(await p.waitFor(`document.querySelectorAll('#chapter-list li').length === 5 && document.activeElement.id === 'chapter-title'`), '새 장 추가');
  await p.js(`document.querySelectorAll('#chapter-list li')[4].querySelector('[aria-label="장 삭제"]').click(); true`);
  ok(await p.waitFor(`document.querySelector('#dlg-confirm').open`), '삭제 전에 확인');
  await p.click('#confirm-yes');
  ok(await p.waitFor(`document.querySelectorAll('#chapter-list li').length === 4`, 8000), '장 삭제');
  ctrl({ mode: 'limit' });
  await p.js(`document.querySelector('#chapter-list li:first-child .ch-btn').click(); true`);
  await p.waitFor(`state.doc.id === ${JSON.stringify(work.chapters[0].id)}`);
  await p.js(`editor.setSelectionRange(editor.value.length, editor.value.length); true`);
  await p.click('[data-task="continue"]');
  ok(await p.waitFor(`document.querySelector('#ai-progress').classList.contains('error') && document.querySelector('#ai-progress').textContent.includes('사용량 한도')`, 8000), '한도에 걸리면 안내');
  ok(await p.js(`document.querySelector('#ai-quota').textContent.includes('한도 도달')`), '사용량 표시가 한도 도달로');
  ctrl(null);
  await p.press('닫기');

  // ------------------------------------------------------------------
  console.log('\n[저장하지 못한 AI 글 살리기]');
  ctrl({ step: 600 });
  await p.js(`document.querySelector('#ai-instruction').value = ''; true`);
  const nBefore = readWork(W).chapters.length;
  await p.click('[data-task="next"]');
  ok(await p.waitFor(`editor.readOnly && editor.value.includes('초안 문단0')`, 8000), '다음 장을 쓰는 중');
  const chX = readWork(W).chapters.at(-1).id;
  writeFileSync(join(LIB, W, 'chapters', `${chX}.md`), '작가가 다른 곳에서 쓴 글\n'); // 예: 다른 기기에서 동기화
  ok(await p.waitFor(p.hasButton('새 장으로 넣기'), 15000), '그사이 장에 글이 생기면 덮어쓰지 않고 AI 글을 패널에 남김');
  ok(readCh(W, chX) === '작가가 다른 곳에서 쓴 글\n' && (await p.js(`editor.value === '작가가 다른 곳에서 쓴 글\\n' && !editor.readOnly`)), '장 파일과 편집기는 그 글 그대로');
  ok(await p.js(`document.querySelector('#ai-text').textContent.startsWith('초안 문단0')`), 'AI 글은 패널에 보임');
  await p.press('새 장으로 넣기');
  ok(await p.waitFor(`state.work.chapters.length === ${nBefore + 2} && editor.value.startsWith('초안 문단0') && state.doc.id !== ${JSON.stringify(chX)}`), 'AI 글을 바로 뒤 새 장으로 넣음');
  ctrl(null);

  console.log('\n[AI가 쓰는 중에 닫기·다시 열기]');
  ctrl({ step: 3000 });
  await p.js(`document.querySelector('#ai-instruction').value = ''; true`);
  const nNow = readWork(W).chapters.length;
  await p.click('[data-task="next"]');
  ok(await p.waitFor(`document.querySelectorAll('#chapter-list li').length === ${nNow + 1} && editor.value.includes('초안 문단0')`, 8000), '새 장을 쓰는 중');
  const ch5 = readWork(W).chapters.at(-1).id;
  ok(p.problems.length === 0, '화면 오류·CSP 위반 없음', `\n${p.problems.join('\n')}`);
  app.proc.kill('SIGTERM'); // 앱 종료 요청 (⌘Q와 같은 경로)
  await Promise.race([app.exited, sleep(8000)]);
  ok(readCh(W, ch5).startsWith('초안 문단0'), '닫기 직전까지 받은 글을 저장');
  app.close();
  ctrl(null);
  await sleep(300);
  ok(!fakeAlive(), '앱을 닫으면 claude 프로세스도 끝남');

  app = await launch();
  ok(await app.waitFor(`!document.body.classList.contains('show-home') && state.doc?.id === ${JSON.stringify(ch5)} && editor.value.startsWith('초안 문단0') && !editor.readOnly`), '다시 열면 마지막 작품·장으로 복귀');
  ok(await app.js(`getComputedStyle(editor).fontSize === '20px'`), '서식 설정 유지');
  ok(app.problems.length === 0, '재시작 후 화면 오류 없음', `\n${app.problems.join('\n')}`);
} catch (e) {
  fail++;
  console.log(`  ✗ 예외: ${e.stack}`);
  if (app) console.log(app.getLog().slice(-3000));
} finally {
  if (app) { app.proc.kill('SIGTERM'); await Promise.race([app.exited, sleep(5000)]); app.proc.kill('SIGKILL'); }
  await sleep(200);
  let left = fakeAlive();
  for (let i = 0; i < 30 && left; i++) { await sleep(100); left = fakeAlive(); } // 종료 직전 시작한 짧은 점검 호출이 끝날 시간
  ok(!left, '남은 claude 프로세스 없음', left && execFileSync('ps', ['-o', 'pid,ppid,etime,args', '-p', left.split('\n').join(',')], { encoding: 'utf8' }));
  rmSync(T, { recursive: true, force: true });
  console.log(`\n${pass}개 통과, ${fail}개 실패`);
  process.exit(fail ? 1 : 0);
}
