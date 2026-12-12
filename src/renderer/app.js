// NADO 화면. 파일과 Claude Code는 window.novel(preload)을 통해서만 다룬다.
// 사용자 글과 AI 결과는 항상 textContent / value로만 넣는다 (innerHTML 금지).
'use strict';

const api = window.novel;
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

const debounce = (fn, ms) => {
  let t;
  const d = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  d.flush = (...a) => { clearTimeout(t); return fn(...a); };
  d.cancel = () => clearTimeout(t);
  return d;
};

const fmtNum = (n) => n.toLocaleString('ko-KR');
/** 맥 단축키 기호를 다른 운영체제 표기로 바꾼다. */
const keys = (t) => (api.platform === 'darwin' ? t : t.replace(/⇧⌘/g, 'Ctrl+Shift+').replace(/⌥⌘/g, 'Ctrl+Alt+').replace(/⌘/g, 'Ctrl+'));
const fmtDate = (iso) => { try { return new Date(iso).toLocaleString('ko-KR', { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch { return ''; } };

let toastTimer;
function toast(msg, ms = 3200) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function confirmBox(title, body, { yes = '확인', danger = false } = {}) {
  const dlg = $('#dlg-confirm');
  $('#confirm-title').textContent = title;
  $('#confirm-body').textContent = body;
  const yesBtn = $('#confirm-yes');
  yesBtn.textContent = yes;
  yesBtn.classList.toggle('danger', danger);
  return new Promise((resolve) => {
    const done = (v) => { dlg.close(); yesBtn.onclick = null; $('#confirm-no').onclick = null; dlg.oncancel = null; resolve(v); };
    yesBtn.onclick = () => done(true);
    $('#confirm-no').onclick = () => done(false);
    dlg.oncancel = (e) => { e.preventDefault(); done(false); };
    dlg.showModal();
    yesBtn.focus();
  });
}

// =====================================================================
// 상태
// =====================================================================
const state = {
  libraryDir: '',
  dir: null,          // 열린 작품 폴더
  work: null,         // work.json 내용
  bible: '',          // 디스크에 저장된 설정집
  doc: null,          // { kind: 'chapter' | 'bible', id? }
  status: null,       // Claude Code 점검 결과
  job: null,          // 진행 중이거나 끝난 AI 작업
  batch: null,        // 여러 장을 차례로 쓰는 작업 (단편 초고 / 빈 장 모두 / 다음 장)
};

const editor = $('#editor');
const scroller = $('#editor-scroll');
const viewState = new Map(); // 문서별 커서·스크롤 위치

// =====================================================================
// 서식 (화면 표시용. 원고 파일에는 영향 없음)
// =====================================================================
const FORMAT_CHOICES = { font: ['serif', 'sans'], size: [15, 16, 17, 18, 20, 22], line: [1.6, 1.8, 2, 2.2] };
const FORMAT_DEFAULT = { font: 'serif', size: 17, line: 1.8, page: true };
function loadFormat() {
  let f = {};
  try { f = JSON.parse(localStorage.getItem('format') || '{}') || {}; } catch { /* 기본값 */ }
  return {
    font: FORMAT_CHOICES.font.includes(f.font) ? f.font : FORMAT_DEFAULT.font,
    size: FORMAT_CHOICES.size.includes(Number(f.size)) ? Number(f.size) : FORMAT_DEFAULT.size,
    line: FORMAT_CHOICES.line.includes(Number(f.line)) ? Number(f.line) : FORMAT_DEFAULT.line,
    page: typeof f.page === 'boolean' ? f.page : FORMAT_DEFAULT.page,
  };
}
let format = loadFormat();
function applyFormat() {
  const r = document.documentElement.style;
  r.setProperty('--ed-font', format.font === 'sans' ? 'var(--sans)' : 'var(--serif)');
  r.setProperty('--ed-size', `${format.size}px`);
  r.setProperty('--ed-line', String(format.line));
  document.body.classList.toggle('page-view', format.page);
  $('#fmt-font').value = format.font;
  $('#fmt-size').value = String(format.size);
  $('#fmt-line').value = String(format.line);
  $('#fmt-page').checked = format.page;
  autosize();
}
function setFormat(patch) {
  hideFindMark();
  format = { ...format, ...patch };
  localStorage.setItem('format', JSON.stringify(format));
  applyFormat();
}
$('#fmt-font').addEventListener('change', (e) => setFormat({ font: e.target.value }));
$('#fmt-size').addEventListener('change', (e) => setFormat({ size: Number(e.target.value) }));
$('#fmt-line').addEventListener('change', (e) => setFormat({ line: Number(e.target.value) }));
$('#fmt-page').addEventListener('change', (e) => setFormat({ page: e.target.checked }));

// 원고 칸은 글 길이에 맞춰 늘어나고, 바깥(종이)이 스크롤된다.
const NEEDS_AUTOSIZE = !(window.CSS && CSS.supports('field-sizing', 'content'));
function autosize() {
  if (!NEEDS_AUTOSIZE) return;
  editor.style.height = 'auto';
  editor.style.height = `${editor.scrollHeight}px`;
}
window.addEventListener('resize', autosize);

function setEditorText(text) {
  editor.value = text;
  autosize();
  updateCount();
}

// =====================================================================
// 저장 (자동 저장, 한글 조합 중에는 미룸)
// =====================================================================
let dirty = false;
let editVersion = 0;
let composing = false;
let saveChain = Promise.resolve();
let saveError = null;

function setSaveState(kind, msg) {
  const el = $('#save-state');
  el.classList.toggle('error', kind === 'error');
  el.title = kind === 'error' ? `${msg}\n클릭하면 다시 저장합니다.` : '';
  el.textContent = { dirty: '수정됨', saving: '저장 중…', saved: '저장됨', error: '저장 실패 — 다시 시도', '': '' }[kind] ?? '';
}

const scheduleSave = debounce(() => save(), 800);

function onEdit() {
  dirty = true;
  editVersion++;
  setSaveState('dirty');
  autosize();
  updateCount();
  if (!composing) scheduleSave();
}

function save() {
  scheduleSave.cancel();
  const doc = state.doc;
  const dir = state.dir;
  if (!dirty) return saveChain;
  if (!doc || !dir) { setSaveState('error', '열린 문서가 없습니다.'); return saveChain; }
  const text = editor.value;
  const version = editVersion;
  dirty = false;
  setSaveState('saving');
  saveChain = saveChain.then(async () => {
    try {
      if (doc.kind === 'chapter') await api.work.saveChapter(dir, doc.id, text);
      else { await api.work.saveBible(dir, text); if (state.dir === dir) state.bible = text; }
      saveError = null;
      if (state.doc === doc && version === editVersion) setSaveState('saved');
    } catch (e) {
      saveError = e.message;
      if (state.doc === doc) dirty = true;
      setSaveState('error', e.message);
    }
  });
  return saveChain;
}

/** 지금까지 고친 내용(원고, 제목·메모)을 모두 저장한다. 실패하면 false. */
async function flush() {
  saveMeta.flush();
  if (dirty) save();
  await saveChain;
  await metaChain;
  return !dirty && !pendingMeta.work && pendingMeta.chapter.size === 0;
}

editor.addEventListener('input', onEdit);
editor.addEventListener('compositionstart', () => { composing = true; });
editor.addEventListener('compositionend', () => { composing = false; scheduleSave(); });
for (const ev of ['select', 'keyup', 'mouseup']) editor.addEventListener(ev, updateSelCount);
$('#save-state').addEventListener('click', () => { if (saveError) { dirty = true; save(); } });
window.addEventListener('blur', () => { if (!composing) save(); });
// 창을 닫기 직전: 고친 내용을 저장하고, AI가 쓰던 장은 받은 데까지 남긴다.
api.onFlushRequest(async () => {
  const ok = await flush();
  const j = liveJob();
  const partial = j ? cleanProse(j.text) : '';
  if (partial) {
    try {
      const onDisk = await api.work.readChapter(j.dir, j.chapterId);
      // 비어 있거나 앞서 닫으려다 남긴 글일 때만 쓴다. 쓴 글을 그대로 기억해 두어, 닫기를 취소해
      // 작업이 이어지면 완성본이 그 위에 저장될 수 있게 한다.
      if (!onDisk.trim() || onDisk === j.partialSaved) {
        const text = `${partial}\n`;
        await api.work.saveChapter(j.dir, j.chapterId, text);
        j.partialSaved = text;
      }
    } catch { /* 닫는 중 */ }
  }
  return ok;
});

// 작품 제목·소개, 장 제목·메모
let metaChain = Promise.resolve();
const pendingMeta = { work: null, chapter: new Map() };
const saveMeta = debounce(() => {
  const dir = state.dir;
  if (!dir) return metaChain;
  const workPatch = pendingMeta.work;
  const chPatches = [...pendingMeta.chapter.entries()];
  pendingMeta.work = null;
  pendingMeta.chapter.clear();
  metaChain = metaChain.then(async () => {
    try {
      let work = null;
      if (workPatch) work = await api.work.update(dir, workPatch);
      for (const [id, patch] of chPatches) work = await api.work.updateChapter(dir, id, patch);
      if (work && state.dir === dir) { state.work = work; renderSidebar({ keepInputs: true }); renderTitle(); }
    } catch (e) {
      // 버리지 않고 다시 대기열에 넣는다 (그사이 새로 고친 값이 우선). 다음 저장 때 다시 시도한다.
      if (state.dir === dir) {
        if (workPatch) pendingMeta.work = { ...workPatch, ...(pendingMeta.work || {}) };
        for (const [id, patch] of chPatches) pendingMeta.chapter.set(id, { ...patch, ...(pendingMeta.chapter.get(id) || {}) });
      }
      toast(`제목·메모를 저장하지 못했습니다: ${e.message}`);
    }
  });
  return metaChain;
}, 500);

function queueChapterMeta(id, patch) {
  pendingMeta.chapter.set(id, { ...(pendingMeta.chapter.get(id) || {}), ...patch });
  saveMeta();
}

$('#work-title').addEventListener('input', (e) => { pendingMeta.work = { ...(pendingMeta.work || {}), title: e.target.value }; saveMeta(); });
$('#work-logline').addEventListener('input', (e) => { pendingMeta.work = { ...(pendingMeta.work || {}), logline: e.target.value }; saveMeta(); });
$('#chapter-title').addEventListener('input', (e) => {
  if (state.doc?.kind !== 'chapter') return;
  const ch = state.work.chapters.find((c) => c.id === state.doc.id);
  if (ch) ch.title = e.target.value;
  queueChapterMeta(state.doc.id, { title: e.target.value });
  renderSidebar({ keepInputs: true });
  renderTitle();
});
$('#chapter-note').addEventListener('input', (e) => {
  if (state.doc?.kind !== 'chapter') return;
  const ch = state.work.chapters.find((c) => c.id === state.doc.id);
  if (ch) ch.note = e.target.value;
  queueChapterMeta(state.doc.id, { note: e.target.value });
});

// =====================================================================
// 글자 수
// =====================================================================
let countRaf = 0;
function updateCount() {
  cancelAnimationFrame(countRaf);
  countRaf = requestAnimationFrame(() => {
    const t = editor.value;
    const all = t.length;
    const noSpace = t.replace(/\s/g, '').length;
    $('#count').textContent = `${fmtNum(all)}자 (공백 제외 ${fmtNum(noSpace)}자) · 200자 원고지 약 ${fmtNum(Math.ceil(all / 200))}매`;
  });
}
function updateSelCount() {
  const n = Math.abs(editor.selectionEnd - editor.selectionStart);
  $('#sel-count').textContent = n ? `선택 ${fmtNum(n)}자` : '';
  renderChips();
}

// =====================================================================
// 커서 위치로 스크롤 (원고 칸 바깥의 종이가 스크롤되므로 직접 계산)
// =====================================================================
let mirror;
function scrollToIndex(index) {
  if (!mirror) {
    mirror = h('div', { 'aria-hidden': 'true' });
    Object.assign(mirror.style, { position: 'absolute', top: '-99999px', left: '0', visibility: 'hidden', whiteSpace: 'pre-wrap', overflowWrap: 'break-word' });
    document.body.append(mirror);
  }
  const cs = getComputedStyle(editor);
  for (const p of ['fontFamily', 'fontSize', 'fontWeight', 'letterSpacing', 'paddingLeft', 'paddingRight', 'paddingTop', 'boxSizing', 'lineHeight', 'tabSize']) mirror.style[p] = cs[p];
  mirror.style.width = `${editor.offsetWidth}px`;
  const marker = h('span', {}, '|');
  mirror.replaceChildren(document.createTextNode(editor.value.slice(0, index)), marker);
  const edTop = editor.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  const y = edTop + marker.offsetTop;
  if (y < scroller.scrollTop + 40 || y > scroller.scrollTop + scroller.clientHeight - 80) {
    scroller.scrollTop = Math.max(0, y - scroller.clientHeight / 3);
  }
}

function selectRange(start, end) {
  editor.focus();
  editor.setSelectionRange(start, end);
  scrollToIndex(start);
  updateSelCount();
}

/** 실행 취소(⌘Z)가 되도록 textarea에 글을 넣는다. */
function insertAt(start, end, text) {
  editor.focus();
  editor.setSelectionRange(start, end);
  const ok = document.execCommand('insertText', false, text);
  if (!ok) { // 만약을 위한 대체 경로
    editor.setRangeText(text, start, end, 'end');
    onEdit();
  }
  scrollToIndex(start + text.length);
}

// =====================================================================
// 화면 전환: 홈 ↔ 작업실
// =====================================================================
const onHome = () => document.body.classList.contains('show-home');
function showHomeView(show) {
  document.body.classList.toggle('show-home', show);
  renderTitle();
}

function renderTitle() {
  let title = 'NADO';
  if (state.work && !onHome()) {
    const doc = state.doc;
    const ch = doc?.kind === 'chapter' ? state.work.chapters.find((c) => c.id === doc.id) : null;
    const sub = doc?.kind === 'bible' ? '설정집' : ch ? (ch.title || '제목 없는 장') : '';
    title = sub ? `${state.work.title} — ${sub}` : state.work.title;
  }
  $('#tb-title').textContent = title;
  document.title = title;
}

async function showHome() {
  if (state.batch) { toast('AI가 장을 쓰는 중입니다. 중단한 뒤 홈으로 가세요.'); return; }
  if (state.dir && !(await flush())) { toast('저장하지 못한 내용이 있어 홈으로 갈 수 없습니다.'); return; }
  rememberView();
  state.dir = null; state.work = null; state.doc = null; state.bible = '';
  setEditorText('');
  editor.readOnly = false;
  setSaveState('');
  $('#story-card').hidden = true;
  localStorage.removeItem('lastWork');
  showHomeView(true);
  await loadLibrary();
}

async function loadLibrary() {
  try {
    const { libraryDir, works } = await api.library.list();
    state.libraryDir = libraryDir;
    $('#library-path').textContent = libraryDir;
    const list = $('#work-list');
    list.replaceChildren(...works.map((w) => h('li', {},
      h('button', { type: 'button', class: 'work-item', onclick: () => openWork(w.dir) },
        h('div', { class: 't' }, w.title),
        w.logline ? h('div', { class: 'l' }, w.logline) : null,
        h('div', { class: 'm' }, `${w.chapterCount}장 · ${fmtDate(w.updatedAt)} 수정`)))));
    $('#work-empty').hidden = works.length > 0;
  } catch (e) {
    toast(`작품 목록을 읽지 못했습니다: ${e.message}`);
  }
}

async function openWork(dir, preferDoc, { quiet = false } = {}) {
  if (state.batch) { toast('AI가 장을 쓰는 중입니다. 중단한 뒤 다른 작품을 여세요.'); return false; }
  if (state.dir && !(await flush())) { toast('저장하지 못한 내용이 있어 다른 작품을 열 수 없습니다.'); return false; }
  let opened;
  try { opened = await api.work.open(dir); } catch (e) { if (!quiet) toast(e.message); return false; }
  rememberView();
  state.dir = opened.dir;
  state.work = opened.work;
  state.bible = opened.bible;
  state.doc = null;
  localStorage.setItem('lastWork', opened.dir);
  $('#work-title').value = state.work.title;
  $('#work-logline').value = state.work.logline;
  $('#story-card').hidden = true;
  if (!busy()) { clearOutput(); $('#ai-instruction').value = ''; } // 다른 작품의 결과·부탁을 끌고 오지 않는다
  showHomeView(false);
  renderSidebar();
  let last = preferDoc;
  if (!last) { try { last = JSON.parse(localStorage.getItem(`lastDoc:${opened.dir}`) || 'null'); } catch { last = null; } }
  const exists = last?.kind === 'bible' || (last?.kind === 'chapter' && state.work.chapters.some((c) => c.id === last.id));
  // 그 장을 열 수 없으면(예: iCloud에서 아직 내려받지 않음) 설정집이라도 연다.
  if (!(await openDoc(exists ? last : { kind: 'chapter', id: state.work.chapters[0].id }))) await openDoc({ kind: 'bible' });
  return true;
}

function rememberView() {
  if (!state.doc) return;
  viewState.set(docKey(state.doc), { start: editor.selectionStart, end: editor.selectionEnd, scroll: scroller.scrollTop });
}
const docKey = (doc) => `${state.dir}|${doc.kind}|${doc.id || ''}`;
const sameDoc = (a, b) => Boolean(a && b && a.kind === b.kind && (a.id || null) === (b.id || null));
const isChapter = () => state.doc?.kind === 'chapter';

async function openDoc(doc) {
  if (state.doc && sameDoc(state.doc, doc)) return true;
  const blocked = () => { toast('저장하지 못해 이동할 수 없습니다. 위의 「저장 실패」를 눌러 다시 시도하세요.'); return false; };
  if (!(await flush())) return blocked();
  let text;
  try {
    if (doc.kind === 'chapter') text = await api.work.readChapter(state.dir, doc.id);
    else { const r = await api.work.open(state.dir); state.bible = r.bible; text = r.bible; }
  } catch (e) {
    toast(e.message);
    if (!state.doc) { setEditorText(''); $('#chapter-title').value = ''; syncLive(); renderAiButtons(); }
    return false;
  }
  // 불러오는 사이에 친 글자는 아직 지금 문서에 속한다: 먼저 저장한다.
  for (let i = 0; dirty && i < 3; i++) if (!(await flush())) return blocked();
  if (dirty) return blocked();
  rememberView();
  state.doc = doc;
  localStorage.setItem(`lastDoc:${state.dir}`, JSON.stringify(doc));
  setEditorText(text); // 문서를 바꾸면 실행 취소 기록도 새로 시작
  dirty = false;
  editVersion++;
  setSaveState('');
  renderDocHead();
  renderSidebar({ keepInputs: true });
  renderTitle();
  closeFind();
  syncLive();
  const v = viewState.get(docKey(doc));
  editor.focus({ preventScroll: true });
  if (v) editor.setSelectionRange(v.start, v.end); else editor.setSelectionRange(0, 0);
  scroller.scrollTop = v ? v.scroll : 0;
  updateSelCount();
  renderAiButtons();
  return true;
}

function renderDocHead() {
  const isBible = state.doc?.kind === 'bible';
  const ch = !isBible ? state.work.chapters.find((c) => c.id === state.doc?.id) : null;
  const title = $('#chapter-title');
  title.readOnly = isBible;
  title.value = isBible ? '설정집' : ch?.title || '';
  $('#chapter-note').value = ch?.note || '';
  $('#note-box').hidden = isBible;
  $('#bible-hint').hidden = !isBible;
  if (!$('#note-box').dataset.touched) $('#note-box').open = Boolean(ch?.note) && !editor.value.trim();
  editor.placeholder = isBible
    ? '# 등장인물\n## 이름 (역할)\n성격, 말투, 비밀…\n\n# 배경\n…'
    : keys('여기에 원고를 쓰세요. 막히면 ⌘J로 이어 쓰기를, 오른쪽 「함께 쓰기」에서 다른 도움을 받을 수 있습니다.');
}
$('#note-box').addEventListener('toggle', (e) => { e.currentTarget.dataset.touched = '1'; });

function renderSidebar({ keepInputs = false } = {}) {
  if (!state.work) return;
  if (!keepInputs) {
    $('#work-title').value = state.work.title;
    $('#work-logline').value = state.work.logline;
  }
  $('#nav-bible').classList.toggle('active', state.doc?.kind === 'bible');
  const chapters = state.work.chapters;
  const writing = liveJob()?.chapterId;
  const locked = Boolean(state.batch);
  $('#chapter-list').replaceChildren(...chapters.map((c, i) => {
    const active = state.doc?.kind === 'chapter' && state.doc.id === c.id;
    return h('li', { class: [active ? 'active' : '', writing === c.id ? 'writing' : ''].join(' ').trim(), 'data-id': c.id },
      h('button', { type: 'button', class: 'ch-btn', title: c.note || '', onclick: () => openDoc({ kind: 'chapter', id: c.id }) },
        h('span', { class: 'ch-num' }, i + 1),
        h('span', { class: `ch-title${c.title ? '' : ' placeholder'}` }, c.title || '제목 없는 장')),
      h('span', { class: 'ch-tools' },
        h('button', { type: 'button', class: 'icon-btn', title: '위로', 'aria-label': '위로', disabled: locked || i === 0, onclick: () => moveChapter(c.id, i - 1) }, '↑'),
        h('button', { type: 'button', class: 'icon-btn', title: '아래로', 'aria-label': '아래로', disabled: locked || i === chapters.length - 1, onclick: () => moveChapter(c.id, i + 1) }, '↓'),
        h('button', { type: 'button', class: 'icon-btn', title: '장 삭제', 'aria-label': '장 삭제', disabled: locked || chapters.length <= 1, onclick: () => deleteChapter(c.id) }, '✕')));
  }));
}

async function addChapter() {
  if (!state.dir) return;
  if (!(await flush())) return;
  try {
    const afterId = state.doc?.kind === 'chapter' ? state.doc.id : null;
    const r = await api.work.addChapter(state.dir, { afterId });
    state.work = r.work;
    renderSidebar({ keepInputs: true });
    await openDoc({ kind: 'chapter', id: r.chapter.id });
    $('#chapter-title').select();
  } catch (e) { toast(e.message); }
}

async function moveChapter(id, to) {
  if (state.batch) return;
  if (!(await flush())) return;
  try { state.work = await api.work.moveChapter(state.dir, id, to); renderSidebar({ keepInputs: true }); } catch (e) { toast(e.message); }
}

async function deleteChapter(id) {
  const i = state.work.chapters.findIndex((c) => c.id === id);
  const ch = state.work.chapters[i];
  if (!ch) return;
  if (state.batch) { toast('AI가 장을 쓰는 중에는 장을 지울 수 없습니다.'); return; }
  const ok = await confirmBox('장을 지울까요?', `「${ch.title || `${i + 1}장`}」을(를) 목록에서 빼고 본문 파일은 휴지통으로 보냅니다.`, { yes: '지우기', danger: true });
  if (!ok) return;
  if (!(await flush())) return;
  try {
    const wasCurrent = state.doc?.kind === 'chapter' && state.doc.id === id;
    state.work = await api.work.deleteChapter(state.dir, id);
    if (wasCurrent) {
      state.doc = null;
      const next = state.work.chapters[Math.min(i, state.work.chapters.length - 1)];
      await openDoc({ kind: 'chapter', id: next.id });
    } else renderSidebar({ keepInputs: true });
    toast('장을 지웠습니다. 본문은 휴지통에서 되살릴 수 있습니다.');
  } catch (e) { toast(e.message); }
}

// =====================================================================
// AI가 쓰는 중인 장을 문서 화면에 실시간으로 보여 준다
// =====================================================================
function liveJob() { const j = state.job; return j && !j.finished && j.auto && j.dir === state.dir ? j : null; }
function isLiveDoc() { const j = liveJob(); return Boolean(j && isChapter() && state.doc.id === j.chapterId); }
function syncLive() {
  const live = isLiveDoc();
  editor.readOnly = live || !state.doc; // 열린 문서가 없으면 쓸 곳도 없다
  $('#live-banner').hidden = !live;
  $('#chapter-title').readOnly = state.doc?.kind === 'bible';
  if (live) setEditorText(state.job.text);
  renderChips();
  renderAiButtons();
}
let liveRaf = 0;
function renderLive() {
  cancelAnimationFrame(liveRaf);
  liveRaf = requestAnimationFrame(() => {
    if (!isLiveDoc()) return;
    const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 160;
    setEditorText(state.job.text);
    if (atBottom) scroller.scrollTop = scroller.scrollHeight;
  });
}
$('#live-stop').addEventListener('click', () => cancelJob());

// =====================================================================
// 찾기
// =====================================================================
function openFind() {
  if (!state.doc) return;
  $('#find-bar').hidden = false;
  const sel = editor.value.slice(editor.selectionStart, editor.selectionEnd);
  if (sel && sel.length < 80 && !sel.includes('\n')) $('#find-input').value = sel;
  $('#find-input').select();
  updateFindCount();
}
function closeFind() { $('#find-bar').hidden = true; $('#find-count').textContent = ''; hideFindMark(); }

// 찾기 칸에 포커스가 있으면 원고의 선택 영역이 그려지지 않으므로, 원고 뒤에 같은 모양의 층을 깔아 찾은 곳을 칠한다.
const findMark = h('div', { class: 'find-mark', 'aria-hidden': 'true' });
findMark.hidden = true;
editor.before(findMark);
function showFindMark(i, len) {
  const cs = getComputedStyle(editor);
  for (const p of ['fontFamily', 'fontSize', 'fontWeight', 'letterSpacing', 'lineHeight', 'paddingLeft', 'paddingRight', 'paddingTop', 'tabSize', 'wordBreak', 'lineBreak']) findMark.style[p] = cs[p];
  Object.assign(findMark.style, { top: `${editor.offsetTop}px`, left: `${editor.offsetLeft}px`, width: `${editor.offsetWidth}px` });
  const t = editor.value;
  findMark.replaceChildren(document.createTextNode(t.slice(0, i)), h('mark', {}, t.slice(i, i + len)));
  findMark.hidden = false;
}
function hideFindMark() { if (!findMark.hidden) { findMark.hidden = true; findMark.replaceChildren(); } }
for (const ev of ['input', 'mousedown']) editor.addEventListener(ev, hideFindMark);
// 원고 칸의 크기나 위치가 바뀌면(패널 토글, 장 메모 펼침 등) 강조가 어긋나므로 지운다.
const markWatch = new ResizeObserver(() => hideFindMark());
markWatch.observe(editor);
markWatch.observe($('.doc-head'));
window.addEventListener('resize', hideFindMark);
function findNext(backward = false) {
  const q = $('#find-input').value;
  if (!q) return;
  const t = editor.value;
  let i = backward ? (editor.selectionStart > 0 ? t.lastIndexOf(q, editor.selectionStart - 1) : -1) : t.indexOf(q, editor.selectionEnd);
  if (i < 0) i = backward ? t.lastIndexOf(q) : t.indexOf(q);
  if (i < 0) { $('#find-count').textContent = '없음'; return; }
  editor.setSelectionRange(i, i + q.length);
  scrollToIndex(i);
  updateSelCount();
  updateFindCount(i);
  if (document.activeElement !== editor) showFindMark(i, q.length);
}
function updateFindCount(at) {
  const q = $('#find-input').value;
  if (!q) { $('#find-count').textContent = ''; return; }
  const t = editor.value;
  let n = 0; let k = 0;
  for (let i = t.indexOf(q); i >= 0; i = t.indexOf(q, i + q.length)) { n++; if (i === at) k = n; }
  $('#find-count').textContent = n ? (k ? `${k}/${n}` : `${n}개`) : '없음';
}
$('#find-input').addEventListener('input', () => updateFindCount());
$('#find-input').addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (e.key === 'Enter') { e.preventDefault(); findNext(e.shiftKey); }
  else if (e.key === 'Escape') { e.preventDefault(); closeFind(); editor.focus(); }
});
$('#find-next').addEventListener('click', () => findNext(false));
$('#find-prev').addEventListener('click', () => findNext(true));
$('#find-close').addEventListener('click', () => { closeFind(); editor.focus(); });
$('#fb-find').addEventListener('click', openFind);

/** AI가 인용한 원고 구절을 찾아 선택한다 (공백 차이는 무시). */
function locateQuote(quote) {
  const t = editor.value;
  const q = String(quote || '').trim();
  if (!q) return false;
  let i = t.indexOf(q);
  let len = q.length;
  if (i < 0) {
    const esc = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    const m = new RegExp(esc).exec(t);
    if (m) { i = m.index; len = m[0].length; }
  }
  if (i < 0) return false;
  selectRange(i, i + len);
  return true;
}

// =====================================================================
// Claude Code 상태
// =====================================================================
const INSTALL_URL = 'https://code.claude.com/docs/en/setup';

async function refreshStatus(force = false) {
  $('#ai-pill').textContent = '확인 중…';
  try { state.status = await api.ai.status(force); } catch (e) { state.status = { ok: false, problem: 'error', message: e.message }; }
  renderStatus();
  return state.status;
}

function statusLine(s) {
  if (!s) return '확인 중…';
  if (!s.ok) return '연결 안 됨';
  const who = { subscription: '구독 로그인', api_key: 'API 키 · 쓴 만큼 과금', cloud: `클라우드 계정 (${s.apiProvider})`, unknown: '로그인됨' }[s.billing] || '로그인됨';
  return `Claude Code ${s.version} · ${who}`;
}

function renderStatus() {
  const s = state.status;
  const pill = $('#ai-pill');
  pill.textContent = statusLine(s);
  pill.className = `pill ${!s ? '' : !s.ok ? 'bad' : s.billing === 'api_key' || s.billing === 'cloud' ? 'warn' : 'ok'}`;
  pill.title = s?.ok && s.billing === 'api_key' ? 'ANTHROPIC_API_KEY가 설정되어 있어 구독 대신 API 요금이 청구됩니다.' : '';

  const notice = $('#ai-notice');
  const homeCard = $('#home-status');
  if (s && !s.ok) {
    const body = () => h('div', {}, h('div', {}, s.message),
      h('div', { class: 'row gap' },
        h('button', { type: 'button', onclick: () => refreshStatus(true) }, '다시 확인'),
        s.problem === 'not_found' ? h('button', { type: 'button', class: 'link-btn', onclick: () => api.openExternal(INSTALL_URL) }, '설치 안내') : null));
    notice.replaceChildren(body());
    notice.hidden = false;
    homeCard.replaceChildren(h('strong', {}, 'AI 기능을 쓰려면: '), body());
    homeCard.className = 'status-card bad';
    homeCard.hidden = false;
  } else {
    notice.hidden = true;
    homeCard.hidden = true;
  }
  const setCard = $('#set-status');
  setCard.className = `status-card${s && !s.ok ? ' bad' : ''}`;
  setCard.textContent = s?.ok ? `${statusLine(s)}${s.billing === 'api_key' ? '\n요청마다 API 요금이 청구됩니다. 구독으로 쓰려면 ANTHROPIC_API_KEY를 지우고 앱을 다시 여세요.' : ''}` : s?.message || '확인 중…';
  renderAiButtons();
}

function renderQuota(info) {
  if (!info) return;
  const names = { five_hour: '5시간', seven_day: '주간', seven_day_opus: '주간 Opus', seven_day_sonnet: '주간 Sonnet' };
  const util = info.utilization ?? info.unifiedWindows?.[info.rateLimitType]?.utilization;
  const reset = info.resetsAt ? new Date(info.resetsAt * 1000).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  let text = info.status === 'rejected'
    ? `사용량 한도 도달${reset ? ` · ${reset}에 풀림` : ''}`
    : `사용량(${names[info.rateLimitType] || info.rateLimitType || '-'})${typeof util === 'number' ? ` ${Math.round(util * 100)}%` : ''}`;
  if (info.isUsingOverage) text += ' · 추가 사용량(유료) 사용 중';
  const q = $('#ai-quota');
  q.hidden = false;
  q.textContent = text;
  q.classList.toggle('warn', info.status !== 'allowed' || Boolean(info.isUsingOverage) || (util ?? 0) >= 0.9);
}

// =====================================================================
// 함께 쓰기: AI 작업
// =====================================================================
const TASK_LABEL = { continue: '이어 쓰기', rewrite: '선택 부분 고치기', revise: '이 장 전체 고치기', ask: '묻기', draft: '초안 쓰기', check: '설정 점검', summarize: '장 요약', plan: '작품 설계' };
const STOP_CODES = ['not_found', 'outdated', 'logged_out', 'auth_failed', 'not_runnable'];
const REVISE_LIMIT = 20000;
const aiLength = () => $('input[name="ai-length"]:checked')?.value || 'short';
const instruction = () => $('#ai-instruction').value.trim();
let startingTask = false;  // startTask가 준비(점검·저장) 중
let startingBatch = false; // 여러 장 쓰기를 준비(확인 대화상자 등) 중
const busy = () => Boolean((state.job && !state.job.finished) || state.batch || startingTask || startingBatch);

function renderAiButtons() {
  const ready = Boolean(state.status?.ok);
  const b = busy();
  const hasWork = Boolean(state.dir && state.doc);
  const ro = editor.readOnly;
  for (const btn of $$('#ai-panel [data-task]')) {
    const t = btn.dataset.task;
    const needsChapter = ['draft', 'summarize', 'check', 'revise', 'continue', 'rewrite'].includes(t);
    btn.disabled = b || !ready || !hasWork || (needsChapter && !isChapter()) || (ro && ['continue', 'rewrite', 'revise', 'draft'].includes(t));
  }
  for (const c of $$('#ai-chips .chip.run')) c.disabled = b || !ready || !hasWork || ro;
}

// 부탁 예시 칩: 선택이 있으면 그 부분을 바로 고치고, 없으면 부탁 칸을 채운다.
const RUN_CHIPS = [
  ['다듬기', '문장을 더 자연스럽고 읽기 좋게 다듬어 주세요.'],
  ['생생하게', '감각적인 묘사를 더해 더 생생하게 써 주세요.'],
  ['간결하게', '군더더기를 덜어 더 간결하게 써 주세요.'],
  ['대사로', '설명을 줄이고 대사와 행동으로 보여 주세요.'],
  ['긴장감 있게', '긴장감이 높아지도록 리듬과 문장을 바꿔 주세요.'],
];
const IDEA_CHIPS = ['결말을 반전으로 바꿔 줘', '주인공의 감정을 더 깊게 그려 줘', '대사를 더 늘려 줘', '분량을 두 배로 늘려 줘', '새로운 인물을 등장시켜 줘'];
let chipMode = null;
function renderChips() {
  const hasSel = isChapter() && editor.selectionEnd > editor.selectionStart && !editor.readOnly;
  if (hasSel === chipMode) return;
  chipMode = hasSel;
  $('#chips-label').textContent = hasSel ? '선택한 부분을 바로 고치기' : '부탁 예시 — 누르면 위 칸에 채워집니다';
  $('#ai-chips').replaceChildren(...(hasSel
    ? RUN_CHIPS.map(([label, preset]) => h('button', { type: 'button', class: 'chip run', title: preset, onclick: () => startTask('rewrite', { instruction: preset }) }, label))
    : IDEA_CHIPS.map((t) => h('button', { type: 'button', class: 'chip', onclick: () => { const box = $('#ai-instruction'); box.value = t; box.focus(); } }, t))));
  renderAiButtons();
}

function outputEl() { return { box: $('#ai-output'), progress: $('#ai-progress'), text: $('#ai-text'), extra: $('#ai-extra'), actions: $('#ai-actions'), cancel: $('#ai-cancel') }; }

function setProgress(msg, error = false) {
  const p = $('#ai-progress');
  p.textContent = msg;
  p.classList.toggle('error', error);
}

let elapsedTimer;
function startElapsed(label) {
  clearInterval(elapsedTimer);
  const t0 = Date.now();
  const tick = () => {
    const s = Math.round((Date.now() - t0) / 1000);
    const job = state.job;
    const chars = job?.text ? ` · ${fmtNum(job.text.length)}자` : '';
    setProgress(`${label} 중… ${s}초${chars}`);
  };
  tick();
  elapsedTimer = setInterval(tick, 1000);
}
function stopElapsed() { clearInterval(elapsedTimer); }

async function ensureReady() {
  if (state.status?.ok) return true;
  await refreshStatus(true);
  if (state.status?.ok) return true;
  document.body.classList.remove('hide-ai', 'focus');
  toast('Claude Code를 먼저 준비해 주세요.');
  return false;
}

/**
 * AI 작업 시작.
 * opts.chapterId / opts.auto: 그 장을 AI가 직접 쓰고 끝나면 바로 저장 (여러 장 쓰기에서 사용)
 * opts.instruction / opts.length / opts.finale / opts.label: 기본값 대신 쓸 값
 */
async function startTask(task, opts = {}) {
  if ((state.job && !state.job.finished) || startingTask || (startingBatch && !opts.auto)) { toast('AI가 이미 작업 중입니다. 끝나거나 중단한 뒤 다시 시도하세요.'); return false; }
  startingTask = true;
  try { return await startTaskInner(task, opts); } finally { startingTask = false; renderAiButtons(); }
}

async function startTaskInner(task, opts) {
  if (state.batch && !opts.auto) { toast('AI가 장을 쓰는 중입니다. 끝나거나 중단한 뒤 다시 시도하세요.'); return false; }
  if (!(await ensureReady())) return false;
  if (!state.dir || !state.doc) { toast('작품을 먼저 여세요.'); return false; }
  if (editor.readOnly && !opts.auto && ['continue', 'rewrite', 'revise', 'draft'].includes(task)) { toast('AI가 이 장을 쓰는 중입니다.'); return false; }
  if (['continue', 'rewrite'].includes(task) && !isChapter()) { toast('이어 쓰기와 고치기는 장 원고에서 쓸 수 있습니다. 설정집에서는 「묻기」를 써 보세요.'); return false; }
  const { value: text, selectionStart: s, selectionEnd: e } = editor;
  const doc = state.doc;
  const instr = opts.instruction ?? instruction();
  let params;
  let anchor = null;
  const chapterId = opts.chapterId || (isChapter() ? doc.id : null);

  switch (task) {
    case 'continue':
      params = { before: text.slice(Math.max(0, e - 20000), e), after: text.slice(e, e + 3000), length: aiLength(), guidance: instr };
      anchor = { doc, pos: e, snapshot: text };
      break;
    case 'rewrite':
      if (s === e) { toast('고칠 부분을 먼저 선택하세요.'); return false; }
      if (e - s > 6000) { toast('한 번에 6,000자까지 고칠 수 있습니다. 더 짧게 선택하거나 「이 장 전체 고치기」를 쓰세요.'); return false; }
      params = { selection: text.slice(s, e), before: text.slice(Math.max(0, s - 4000), s), after: text.slice(e, e + 2000), instruction: instr };
      anchor = { doc, start: s, end: e, original: text.slice(s, e) };
      break;
    case 'revise':
      if (!isChapter()) { toast('장을 먼저 여세요.'); return false; }
      if (!text.trim()) { toast('고쳐 쓸 원고가 없습니다. 「더 보기 → 이 장 초안」으로 먼저 초안을 받아 보세요.'); return false; }
      if (text.length > REVISE_LIMIT) { toast(`장 전체 고치기는 ${fmtNum(REVISE_LIMIT)}자까지 됩니다. 고칠 부분을 선택해 「선택 부분 고치기」를 쓰세요.`, 5000); return false; }
      if (!instr) { $('#ai-instruction').focus(); toast('어떻게 고칠지 위 칸에 적어 주세요. 예) 결말을 반전으로 바꿔 줘', 4500); return false; }
      params = { text, instruction: instr };
      anchor = { doc, snapshot: text };
      break;
    case 'ask':
      if (!instr) { $('#ai-instruction').focus(); toast('묻고 싶은 것을 위 칸에 적으세요.'); return false; }
      params = { question: instr, before: text.slice(Math.max(0, s - 12000), s), selection: s !== e ? text.slice(s, e).slice(0, 6000) : '' };
      break;
    case 'draft': {
      if (!opts.auto && !isChapter()) { toast('장을 먼저 여세요.'); return false; }
      params = {
        before: opts.auto ? '' : text.slice(-20000),
        length: opts.length || (aiLength() === 'long' ? 'long' : 'medium'),
        guidance: instr,
        finale: opts.finale, // 직접 부른 초안은 끝맺음을 지시하지 않는다 (장을 계속 늘려 가는 작가가 많다)
      };
      anchor = opts.auto ? null : { doc };
      break;
    }
    case 'check':
    case 'summarize':
      if (!isChapter()) { toast('장을 먼저 여세요.'); return false; }
      if (!text.trim()) { toast(task === 'check' ? '점검할 원고가 없습니다.' : '요약할 원고가 없습니다.'); return false; }
      params = { text };
      anchor = { doc };
      break;
    default:
      return false;
  }

  // AI는 디스크의 설정집·장 메모를 읽으므로 먼저 저장한다.
  if (!(await flush())) { toast('저장하지 못해 AI에게 보낼 수 없습니다.'); return false; }

  const job = { task, params, anchor, chapterId, auto: Boolean(opts.auto), label: opts.label || TASK_LABEL[task], dir: state.dir, text: '', jobId: null, buffer: [], finished: false, result: null };
  state.job = job;
  showJobOutput(job);
  if (job.auto) { if (isLiveDoc()) setEditorText(''); syncLive(); renderSidebar({ keepInputs: true }); }
  return launchJob(job);
}

/** claude 실행을 요청하고, 그사이 쌓인 이벤트와 중단 요청을 처리한다. */
async function launchJob(job) {
  try {
    job.jobId = await api.ai.start(job.task, job.params, job.dir, job.chapterId);
  } catch (err) {
    finishJob(job, { type: 'error', message: err.message, code: err.code });
    return false;
  }
  if (job.cancelRequested) api.ai.cancel(job.jobId).catch(() => {}); // 시작 전에 누른 「중단」
  for (const ev of job.buffer.splice(0)) if (ev.jobId === job.jobId) onAiEvent(ev);
  return true;
}

function showJobOutput(job) {
  const o = outputEl();
  o.box.hidden = false;
  o.text.textContent = '';
  o.text.hidden = job.auto; // AI가 직접 쓰는 장은 문서 화면에 보인다
  o.text.classList.toggle('answer', job.task === 'ask');
  o.extra.replaceChildren();
  o.actions.replaceChildren(job.auto ? h('button', { type: 'button', onclick: () => openDoc({ kind: 'chapter', id: job.chapterId }) }, '쓰는 중인 장 보기') : '');
  o.cancel.hidden = false;
  document.body.classList.remove('hide-ai', 'focus');
  startElapsed(job.label);
  renderAiButtons();
  o.box.scrollIntoView({ block: 'nearest' });
}

let textRaf = 0;
function renderJobText() {
  cancelAnimationFrame(textRaf);
  textRaf = requestAnimationFrame(() => {
    const el = $('#ai-text');
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 30;
    el.textContent = state.job?.text || '';
    if (atBottom) el.scrollTop = el.scrollHeight;
  });
}

function onAiEvent(ev) {
  const job = state.job;
  if (!job || job.finished) return;
  if (job.jobId == null) { job.buffer.push(ev); return; }
  if (ev.jobId !== job.jobId) return;
  switch (ev.type) {
    case 'delta': job.text += ev.text; if (job.auto) renderLive(); else renderJobText(); break;
    case 'reset': job.text = ''; if (job.auto) renderLive(); else renderJobText(); break;
    case 'rate_limit': renderQuota(ev.info); break;
    case 'done':
    case 'error': finishJob(job, ev); break;
  }
}
api.ai.onEvent(onAiEvent);

function finishJob(job, ev) {
  if (job.finished) return;
  job.finished = true;
  stopElapsed();
  const o = outputEl();
  o.cancel.hidden = true;
  if (ev.type === 'error') {
    job.error = ev;
    if (ev.code === 'aborted') setProgress('중단했습니다.');
    else setProgress(ev.message, true);
    if (STOP_CODES.includes(ev.code)) refreshStatus(true);
  } else {
    job.result = ev;
    if (typeof ev.text === 'string') job.text = ev.text;
    const cost = state.status?.billing === 'api_key' && ev.costUsd ? ` · 약 $${ev.costUsd.toFixed(3)}` : '';
    setProgress(`${job.label} 완료${job.text ? ` · ${fmtNum(job.text.length)}자` : ''}${cost}`);
  }
  if (job.auto) { onBatchStep(job); return; }
  if (job.text) renderJobText(); // JSON 결과(점검·요약)는 renderResultActions가 직접 그린다
  if (job.error && !job.text) o.actions.replaceChildren(h('button', { type: 'button', onclick: clearOutput }, '닫기'));
  else renderResultActions(job);
  renderAiButtons();
  o.actions.scrollIntoView({ block: 'nearest' });
}

function clearOutput() {
  if (busy()) return;
  state.job = null;
  $('#ai-output').hidden = true;
  $('#ai-text').textContent = '';
  $('#ai-extra').replaceChildren();
  $('#ai-actions').replaceChildren();
  renderAiButtons();
}

async function cancelJob() {
  if (state.batch) state.batch.cancelled = true;
  const job = state.job;
  if (!job || job.finished) return;
  job.cancelRequested = true; // 아직 jobId가 없으면 받는 즉시 중단한다
  if (job.jobId) { try { await api.ai.cancel(job.jobId); } catch { /* 이미 끝남 */ } }
}
$('#ai-cancel').addEventListener('click', cancelJob);

const cleanProse = (t) => String(t || '').replace(/^\s*\n/, '').replace(/\s+$/, '');

function renderResultActions(job) {
  const o = outputEl();
  const btn = (label, fn, cls) => h('button', { type: 'button', class: cls, onclick: fn }, label);
  const copy = btn('복사', async () => { try { await navigator.clipboard.writeText(job.text); toast('복사했습니다.'); } catch { toast('복사하지 못했습니다.'); } });
  const discard = btn('닫기', clearOutput);
  const again = btn('다시 생성', () => rerun(state.job));
  const acts = [];
  switch (job.task) {
    case 'continue': acts.push(btn('커서 위치에 넣기', () => applyContinue(job), 'primary'), again, copy, discard); break;
    case 'rewrite': acts.push(btn('선택 부분 바꾸기', () => applyRewrite(job), 'primary'), again, copy, discard); break;
    case 'revise': acts.push(btn('이 장을 이걸로 바꾸기', () => applyRevise(job), 'primary'), btn('새 장으로 넣기', () => addAsChapter(job)), again, copy, discard); break;
    case 'draft': acts.push(btn(job.params.before.trim() ? '장 끝에 붙이기' : '장에 넣기', () => applyDraft(job), 'primary'), again, copy, discard); break;
    case 'ask': acts.push(copy, discard); break;
    case 'check': renderIssues(job); acts.push(discard); break;
    case 'summarize': renderSummary(job, acts, btn); acts.push(discard); break;
    default: acts.push(discard);
  }
  if (job.error && job.text) acts.unshift(h('span', { class: 'muted small' }, '중간까지 받은 글입니다.'));
  o.actions.replaceChildren(...acts);
}

async function rerun(job) {
  // 결과를 지우기 전에 다시 만들 수 있는지부터 확인한다.
  if (!job || busy()) return;
  if (job.dir !== state.dir || (job.anchor?.doc && !sameDoc(job.anchor.doc, state.doc))) { toast('요청했던 문서를 열고 다시 시도하세요.'); return; }
  startingTask = true;
  try {
    if (!(await ensureReady())) return;
    const j = { ...job, text: '', jobId: null, buffer: [], finished: false, result: null, error: null, cancelRequested: false };
    state.job = j;
    showJobOutput(j);
    await launchJob(j);
  } finally { startingTask = false; renderAiButtons(); }
}

function requireSameDoc(job) {
  if (job.dir !== state.dir || !sameDoc(job.anchor?.doc, state.doc)) {
    toast('AI에게 요청했던 문서를 열어야 넣을 수 있습니다.');
    return false;
  }
  if (editor.readOnly) { toast('AI가 이 장을 쓰는 중입니다.'); return false; }
  return true;
}

function applyContinue(job) {
  if (!requireSameDoc(job)) return;
  const out = cleanProse(job.text);
  if (!out) return;
  // 요청 뒤로 원고가 그대로면 요청한 자리에, 바뀌었으면 지금 커서 자리에 넣는다.
  const pos = editor.value === job.anchor.snapshot ? job.anchor.pos : editor.selectionEnd;
  const prev = editor.value.slice(0, pos);
  const sep = prev && /\n\s*$/.test(prev) ? '' : prev && /[.!?。…"”’)]\s*$/.test(prev) && /^\S/.test(out) ? ' ' : '';
  insertAt(pos, pos, sep + out);
  clearOutput();
}

function applyRewrite(job) {
  if (!requireSameDoc(job)) return;
  const out = cleanProse(job.text);
  if (!out) return;
  const { start, end, original } = job.anchor;
  let s = start;
  let e = end;
  if (editor.value.slice(s, e) !== original) {
    const i = editor.value.indexOf(original);
    if (i < 0 || editor.value.indexOf(original, i + 1) >= 0) { toast('원래 선택했던 문장이 바뀌어 바꿀 수 없습니다. 「복사」해서 직접 붙여 넣으세요.', 5000); return; }
    s = i; e = i + original.length;
  }
  insertAt(s, e, out);
  editor.setSelectionRange(s, s + out.length);
  updateSelCount();
  clearOutput();
}

async function applyRevise(job) {
  if (!requireSameDoc(job)) return;
  const out = cleanProse(job.text);
  if (!out) return;
  if (editor.value !== job.anchor.snapshot) {
    const ok = await confirmBox('원고가 바뀌었습니다', keys('요청한 뒤 이 장을 고치셨습니다. 그래도 AI가 고친 글로 바꿀까요? 바꾼 뒤에도 ⌘Z로 되돌릴 수 있습니다.'), { yes: '바꾸기' });
    if (!ok || !requireSameDoc(job)) return;
  }
  insertAt(0, editor.value.length, `${out}\n`);
  editor.setSelectionRange(0, 0);
  scroller.scrollTop = 0;
  clearOutput();
  toast(keys('이 장을 바꿨습니다. ⌘Z로 되돌릴 수 있어요.'));
}

async function addAsChapter(job) {
  if (job.dir !== state.dir) { toast('요청했던 작품을 열어야 넣을 수 있습니다.'); return; }
  const out = cleanProse(job.text);
  if (!out) return;
  if (await addTextAsChapter(job.chapterId, '고친 판', out)) toast('원래 장은 그대로 두고, 고친 글을 바로 뒤에 새 장으로 넣었습니다.');
}

/** 글을 afterId 장 바로 뒤의 새 장으로 넣고 연다. */
async function addTextAsChapter(afterId, suffix, text) {
  if (busy()) { toast('AI가 작업 중입니다. 끝난 뒤 다시 시도하세요.'); return false; }
  if (!(await flush())) return false;
  try {
    const src = state.work.chapters.find((c) => c.id === afterId);
    const r = await api.work.addChapter(state.dir, { afterId: src ? afterId : null, title: `${src?.title || '제목 없는 장'} (${suffix})`, note: src?.note || '' });
    await api.work.saveChapter(state.dir, r.chapter.id, `${text}\n`);
    state.work = r.work;
    clearOutput();
    await openDoc({ kind: 'chapter', id: r.chapter.id });
    return true;
  } catch (e) { toast(e.message); return false; }
}

function applyDraft(job) {
  if (!requireSameDoc(job)) return;
  const out = cleanProse(job.text);
  if (!out) return;
  const v = editor.value;
  const sep = !v.trim() ? '' : v.endsWith('\n\n') ? '' : v.endsWith('\n') ? '\n' : '\n\n';
  const at = v.trim() ? v.length : 0;
  insertAt(at, v.length, sep + out);
  clearOutput();
}

function renderIssues(job) {
  const issues = job.result?.data?.issues || [];
  const o = outputEl();
  if (!issues.length) { o.text.textContent = '눈에 띄는 문제를 찾지 못했습니다.'; return; }
  o.extra.replaceChildren(h('ul', { class: 'issues' }, issues.map((it) => h('li', { class: 'issue' },
    h('div', { class: 'k' }, it.kind),
    it.quote ? h('q', {}, it.quote) : null,
    h('div', {}, it.problem),
    it.suggestion ? h('div', { class: 's' }, `→ ${it.suggestion}`) : null,
    it.quote ? h('button', { type: 'button', class: 'small-btn', onclick: () => {
      if (job.dir !== state.dir || !sameDoc(job.anchor?.doc, state.doc)) { toast('점검했던 장을 열어야 찾을 수 있습니다.'); return; }
      if (!locateQuote(it.quote)) toast('원고에서 그 구절을 찾지 못했습니다.');
    } }, '원고에서 찾기') : null))));
}

function renderSummary(job, acts, btn) {
  const d = job.result?.data || {};
  const o = outputEl();
  o.text.classList.add('answer');
  o.text.textContent = d.summary || '';
  const adds = (d.bibleAdditions || []).filter((s) => typeof s === 'string' && s.trim());
  if (adds.length) {
    o.extra.replaceChildren(h('div', { class: 'small muted' }, '설정집에 추가할 만한 내용'), h('ul', { class: 'additions' }, adds.map((a) => h('li', {}, a))));
  }
  acts.push(btn('장 메모로 저장', () => saveSummaryAsNote(job, d.summary), 'primary'));
  if (adds.length) acts.push(btn('설정집에 추가', () => appendToBible(adds, job)));
}

async function saveSummaryAsNote(job, summary) {
  const id = job.anchor?.doc?.id;
  if (!id || job.dir !== state.dir) { toast('요청했던 작품을 열어야 저장할 수 있습니다.'); return; }
  try {
    // 기다리던 제목 변경은 먼저 저장하고, 메모만 요약으로 바꾼다.
    const p = pendingMeta.chapter.get(id);
    if (p) delete p.note;
    if (!(await flush())) { toast('저장하지 못한 내용이 있어 메모를 바꾸지 않았습니다.'); return; }
    state.work = await api.work.updateChapter(state.dir, id, { note: summary });
    if (isChapter() && state.doc.id === id) { $('#chapter-note').value = summary; $('#note-box').open = true; }
    renderSidebar({ keepInputs: true });
    toast('장 메모에 저장했습니다. 다음 장을 쓸 때 AI가 참고합니다.');
  } catch (e) { toast(e.message); }
}

async function appendToBible(lines, job) {
  if (job.dir !== state.dir) { toast('요청했던 작품을 열어야 추가할 수 있습니다.'); return; }
  const block = `\n\n# 추가된 설정\n${lines.map((l) => `- ${l.trim()}`).join('\n')}\n`;
  if (state.doc?.kind === 'bible') {
    const v = editor.value;
    insertAt(v.length, v.length, v.trim() ? block : block.trimStart());
    toast('설정집에 추가했습니다.');
    return;
  }
  try {
    const { bible } = await api.work.open(state.dir); // 화면이 아는 값 대신 디스크의 최신 설정집에 덧붙인다
    const text = `${bible.replace(/\s+$/, '')}${block}`.replace(/^\s+/, '');
    await api.work.saveBible(state.dir, text);
    state.bible = text;
    toast('설정집에 추가했습니다.');
  } catch (e) { toast(e.message); }
}

// =====================================================================
// 여러 장을 차례로 쓰기: 단편 초고(story) · 빈 장 모두(fill) · 다음 장(next)
// =====================================================================
async function startBatch(kind, ids, { guidance = '', length = 'medium' } = {}) {
  state.batch = { kind, dir: state.dir, ids, queue: [...ids], doneIds: new Set(), total: ids.length, done: 0, skipped: 0, cancelled: false, error: null, guidance, length, lastId: null };
  renderSidebar({ keepInputs: true });
  renderStoryCard();
  renderAiButtons();
  await nextBatch();
}

async function nextBatch() {
  const b = state.batch;
  if (!b) return;
  if (b.cancelled || !b.queue.length || state.dir !== b.dir) { await endBatch(); return; }
  const id = b.queue[0];
  const i = state.work.chapters.findIndex((c) => c.id === id);
  if (i < 0) { b.queue.shift(); await nextBatch(); return; }
  // 그사이 작가가 그 장에 글을 썼다면 건너뛴다.
  if (!(await flush())) { b.cancelled = true; b.error = { message: '저장하지 못해 멈췄습니다.' }; await endBatch(); return; }
  let onDisk = '';
  try { onDisk = await api.work.readChapter(b.dir, id); } catch (e) { b.cancelled = true; b.error = { message: e.message }; await endBatch(); return; }
  if (onDisk.trim()) { b.queue.shift(); b.skipped++; await nextBatch(); return; }
  // 방금 끝난 장을 읽고 있었다면 다음 장으로 따라간다.
  if (b.lastId && isChapter() && state.doc.id === b.lastId) await openDoc({ kind: 'chapter', id });
  renderStoryCard();
  const n = b.done + b.skipped + 1;
  const started = await startTask('draft', {
    chapterId: id, auto: true, instruction: b.guidance, length: b.length,
    // 끝맺음: 단편 초고는 마지막 장에서 완결, 다음 장 이어 쓰기는 열어 두기, 나머지는 지시하지 않음
    finale: b.kind === 'story' ? i === state.work.chapters.length - 1 : b.kind === 'next' ? false : undefined,
    label: b.total > 1 ? `${i + 1}장 쓰기 (${n}/${b.total})` : `${i + 1}장 쓰기`,
  });
  if (!started && state.batch === b && !(state.job && state.job.auto && state.job.chapterId === id)) { b.cancelled = true; await endBatch(); }
}

async function writeChapterResult(job, out) {
  const viewing = () => job.dir === state.dir && isChapter() && state.doc.id === job.chapterId;
  const showDisk = (t) => { if (viewing()) { editor.readOnly = false; setEditorText(t); dirty = false; editVersion++; setSaveState(''); } };
  const text = out ? `${out}\n` : '';
  let onDisk;
  try {
    onDisk = await api.work.readChapter(job.dir, job.chapterId);
  } catch (e) {
    toast(`AI가 쓴 글을 저장하지 못했습니다: ${e.message}`, 6000);
    job.orphan = out; // 패널에 남겨 복사하거나 새 장으로 넣을 수 있게
    if (viewing()) { state.doc = null; dirty = false; } // 글은 남기되, 읽을 수 없는 장 위에 쓰지 않도록 편집을 막는다
    syncLive();
    renderSidebar({ keepInputs: true });
    return false;
  }
  try {
    if (onDisk.trim() && onDisk !== job.partialSaved) {
      toast('그사이 그 장에 글이 생겨 AI 초안으로 덮어쓰지 않았습니다. AI가 쓴 글은 오른쪽 패널에 남겨 두었습니다.', 6000);
      job.orphan = out;
      showDisk(onDisk); // 편집기는 디스크 내용과 맞춘다
      return false;
    }
    await api.work.saveChapter(job.dir, job.chapterId, text);
    if (viewing()) { editor.readOnly = false; setEditorText(text); dirty = false; editVersion++; setSaveState('saved'); }
    return true;
  } catch (e) {
    toast(e.message);
    if (viewing()) { // 저장만 실패했다: 글은 편집기에 두고 「저장 실패」로 다시 시도할 수 있게
      editor.readOnly = false; setEditorText(text); dirty = true; editVersion++; saveError = e.message; setSaveState('error', e.message);
    } else job.orphan = out;
    return false;
  } finally {
    syncLive();
    renderSidebar({ keepInputs: true });
  }
}

async function onBatchStep(job) {
  const b = state.batch;
  const out = cleanProse(job.text);
  if (job.error) {
    if (out) await writeChapterResult(job, out); // 멈춘 곳까지는 살려 둔다
    else syncLive();
    if (b) { b.cancelled = true; if (job.error.code !== 'aborted') b.error = job.error; if (job.orphan) b.orphan = job; }
    state.job = null;
    await endBatch();
    return;
  }
  const saved = await writeChapterResult(job, out);
  if (!b) { state.job = null; renderAiButtons(); return; }
  if (!saved) { b.cancelled = true; if (job.orphan) b.orphan = job; }
  b.queue.shift();
  if (saved) { b.done++; b.doneIds.add(job.chapterId); }
  b.lastId = job.chapterId;
  state.job = null;
  await nextBatch();
}

async function endBatch() {
  const b = state.batch;
  if (!b) return;
  state.batch = null;
  stopElapsed();
  $('#ai-cancel').hidden = true;
  $('#ai-text').hidden = false;
  syncLive();
  renderSidebar({ keepInputs: true });
  const err = b.error?.message;
  let msg;
  if (b.kind === 'next') msg = b.done ? '다음 장을 썼습니다.' : b.cancelled ? '중단했습니다. 쓴 데까지는 저장했습니다.' : '';
  else msg = b.cancelled ? `멈췄습니다 (${b.done}/${b.total}장 완료). 쓴 데까지는 저장했습니다.` : `${b.done}개 장을 썼습니다${b.skipped ? ` (글이 있는 ${b.skipped}개 장은 건너뜀)` : ''}.`;
  setProgress(err ? `${msg} ${err}` : msg, Boolean(err));
  const close = h('button', { type: 'button', onclick: clearOutput }, '닫기');
  const o = b.orphan;
  if (o && o.dir === state.dir) { // 장에 저장하지 못한 AI 글: 버리지 않고 보여 준다
    $('#ai-text').textContent = o.orphan;
    $('#ai-actions').replaceChildren(
      h('span', { class: 'muted small' }, '장에 저장하지 못한 AI 글입니다.'),
      h('button', { type: 'button', class: 'primary', onclick: () => addTextAsChapter(o.chapterId, 'AI 초안', o.orphan) }, '새 장으로 넣기'),
      h('button', { type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(o.orphan); toast('복사했습니다.'); } catch { toast('복사하지 못했습니다.'); } } }, '복사'),
      close);
  } else $('#ai-actions').replaceChildren(close);
  if (b.kind === 'story') await renderStoryDone(b);
  renderAiButtons();
}

function renderStoryCard() {
  const b = state.batch;
  const card = $('#story-card');
  if (!b || b.kind !== 'story' || !state.work) return;
  card.hidden = false;
  const now = b.queue[0];
  card.replaceChildren(
    h('h3', {}, `「${state.work.title}」 초고를 쓰고 있어요`),
    h('ol', {}, state.work.chapters.filter((c) => b.ids.includes(c.id)).map((c) => {
      const st = b.doneIds.has(c.id) ? 'done' : c.id === now ? 'now' : '';
      return h('li', { class: st }, `${c.title || '제목 없는 장'}${st === 'done' ? ' ✓' : st === 'now' ? ' — 쓰는 중' : ''}`);
    })),
    h('p', { class: 'muted small' }, '쓰는 동안 앞 장을 읽거나 설정집을 봐도 됩니다. 언제든 중단할 수 있고, 쓴 데까지는 저장됩니다.'),
  );
}

async function renderStoryDone(b) {
  const card = $('#story-card');
  if (!state.work || state.dir !== b.dir) { card.hidden = true; return; }
  let chars = 0;
  for (const id of b.ids) { try { chars += (await api.work.readChapter(b.dir, id)).trim().length; } catch { /* 지운 장 */ } }
  const close = h('button', { type: 'button', class: 'small-btn', onclick: () => { card.hidden = true; } }, '닫기');
  card.hidden = false;
  if (!b.cancelled) {
    card.replaceChildren(
      h('h3', {}, '초고가 완성됐어요'),
      h('p', {}, `「${state.work.title}」 · ${b.total}장 · ${fmtNum(chars)}자. 이제 함께 고쳐 나가요.`),
      h('ul', {},
        h('li', {}, '마음에 안 드는 문장은 선택하고 「선택 부분 고치기」'),
        h('li', {}, '장의 방향을 바꾸려면 위 칸에 부탁을 적고 「이 장 전체 고치기」'),
        h('li', {}, '이야기를 늘리려면 「다음 장 이어 쓰기」'),
        h('li', {}, '물론 직접 고쳐 써도 됩니다. 모두 자동 저장됩니다.')),
      h('div', { class: 'row end' }, close),
    );
  } else {
    card.replaceChildren(
      h('h3', {}, '초고 쓰기를 멈췄어요'),
      h('p', {}, `${b.done}/${b.total}장까지 썼습니다. 남은 장은 「더 보기 → 빈 장 모두 초안」으로 이어서 쓸 수 있어요.`),
      b.error?.message ? h('p', { class: 'small' }, b.error.message) : null,
      h('div', { class: 'row end' }, close),
    );
  }
}

async function draftAll() {
  if (busy()) { toast('AI가 이미 작업 중입니다.'); return; }
  startingBatch = true;
  try { await draftAllInner(); } finally { startingBatch = false; renderAiButtons(); }
}
async function draftAllInner() {
  if (!state.dir || !(await ensureReady())) return;
  if (!(await flush())) { toast('저장하지 못해 시작할 수 없습니다.'); return; }
  const empties = [];
  try {
    for (const c of state.work.chapters) if (!(await api.work.readChapter(state.dir, c.id)).trim()) empties.push(c.id);
  } catch (e) { toast(e.message); return; }
  if (!empties.length) { toast('비어 있는 장이 없습니다.'); return; }
  const ok = await confirmBox('빈 장 초안 쓰기', `비어 있는 장 ${empties.length}개의 초안을 앞에서부터 차례로 씁니다. 장마다 1~3분쯤 걸리고 Claude 사용량이 소모됩니다. 쓴 글은 각 장에 바로 저장되며, 언제든 중단할 수 있습니다.`, { yes: '시작' });
  if (!ok) return;
  await startBatch('fill', empties, { length: 'medium' });
}

async function writeNextChapter() {
  if (busy()) { toast('AI가 이미 작업 중입니다.'); return; }
  startingBatch = true;
  try { await writeNextInner(); } finally { startingBatch = false; renderAiButtons(); }
}
async function writeNextInner() {
  if (!state.dir || !(await ensureReady())) return;
  if (!(await flush())) { toast('저장하지 못해 시작할 수 없습니다.'); return; }
  const guidance = instruction();
  const chapters = state.work.chapters;
  const last = chapters[chapters.length - 1];
  let target;
  try {
    const lastText = await api.work.readChapter(state.dir, last.id);
    if (!lastText.trim()) target = last.id; // 마지막 장이 비어 있으면 새 장을 만들지 않고 그 장을 쓴다
    else {
      const r = await api.work.addChapter(state.dir, { afterId: last.id, note: guidance });
      state.work = r.work;
      target = r.chapter.id;
    }
  } catch (e) { toast(e.message); return; }
  renderSidebar({ keepInputs: true });
  if (!(await openDoc({ kind: 'chapter', id: target }))) return;
  await startBatch('next', [target], { guidance, length: 'medium' });
}

// ---------- 버튼 연결 ----------
const TASK_ACTIONS = { draftAll, next: writeNextChapter };
for (const b of $$('#ai-panel [data-task]')) {
  b.addEventListener('click', () => (Object.hasOwn(TASK_ACTIONS, b.dataset.task) ? TASK_ACTIONS[b.dataset.task]() : startTask(b.dataset.task)));
}
$('#ai-instruction').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return; // 한글 조합 중 Enter는 글자 확정용
  if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) { e.preventDefault(); startTask('ask'); }
});

// =====================================================================
// 새 문서 / AI와 함께 소설 쓰기
// =====================================================================
for (const b of $$('.js-close')) b.addEventListener('click', (e) => e.target.closest('dialog').close());

function newWorkDialog() {
  if (state.batch) { toast('AI가 장을 쓰는 중입니다. 끝난 뒤 다시 시도하세요.'); return; }
  $('#form-new').reset();
  $('#dlg-new').showModal();
}
$('#form-new').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const title = String(f.get('title') || '').trim() || '제목 없는 소설';
  try {
    const dir = await api.library.create({ title, logline: String(f.get('logline') || '').trim() });
    $('#dlg-new').close();
    await openWork(dir);
    editor.focus();
  } catch (err) { toast(err.message); }
});

let planJob = null;
let planParams = null;
let planOutline = null;

function openPlan() {
  if (busy()) { toast('AI가 다른 작업 중입니다. 끝난 뒤 다시 시도하세요.'); return; }
  $('#plan-form-wrap').hidden = false;
  $('#plan-result').hidden = true;
  $('#dlg-plan').showModal();
  $('#form-plan [name="protagonist"]').focus();
}

$('#plan-sample').addEventListener('click', () => {
  const f = $('#form-plan');
  f.protagonist.value = '한서윤';
  f.genre.value = '미스터리';
  f.setting.value = '비 오는 날에만 문을 여는 오래된 헌책방';
  f.tone.value = '담담하고 서정적인 3인칭';
  f.synopsis.value = '교정자 서윤은 헌책방에서 산 책의 여백에서 20년 전 실종된 언니의 필체를 발견한다. 메모를 따라가며 언니가 남긴 마지막 원고를 찾아내고, 언니가 사라진 진짜 이유와 마주한다.';
  f.chapters.value = '3';
});

$('#form-plan').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  planParams = {};
  for (const k of ['protagonist', 'title', 'genre', 'setting', 'tone', 'synopsis']) planParams[k] = String(f.get(k) || '').trim();
  planParams.chapters = Number(f.get('chapters'));
  planParams.preview = f.get('preview') === 'on';
  runPlan();
});

async function runPlan() {
  if (planJob) return; // 이미 설계 중 (두 번 누름)
  // 작업 표시를 먼저 세워 둔다: 점검하는 동안 대화상자를 닫거나 「중단」을 눌러도 알 수 있게.
  const job = { jobId: null, done: null, buffer: [], cancelRequested: false };
  planJob = job;
  const finished = new Promise((resolve) => { job.done = resolve; });
  $('#plan-form-wrap').hidden = true;
  $('#plan-result').hidden = false;
  $('#plan-result-title').textContent = '준비 중…';
  $('#plan-progress').textContent = 'Claude Code를 확인하고 있습니다…';
  $('#plan-preview').replaceChildren();
  $('#plan-go').hidden = true;
  $('#plan-retry').hidden = true;
  $('#plan-back').hidden = true;
  $('#plan-cancel').textContent = '중단';
  const ready = await ensureReady();
  if (!ready || job.cancelRequested) {
    if (planJob === job) planJob = null;
    $('#plan-cancel').textContent = '취소';
    $('#plan-result').hidden = true;
    $('#plan-form-wrap').hidden = false;
    if (!ready) toast(state.status?.message || 'Claude Code를 먼저 준비해 주세요.', 6000);
    return;
  }
  $('#plan-result-title').textContent = '설계 중…';
  const t0 = Date.now();
  const tick = () => { $('#plan-progress').textContent = `인물과 장 구성을 짜고 있습니다… ${Math.round((Date.now() - t0) / 1000)}초 (보통 1~2분). 설계가 끝나면 바로 초고를 쓰기 시작합니다.`; };
  tick();
  const timer = setInterval(tick, 1000);
  try { job.jobId = await api.ai.start('plan', planParams, null, null); } catch (err) { job.done({ type: 'error', message: err.message, code: err.code }); }
  if (job.jobId && job.cancelRequested) api.ai.cancel(job.jobId).catch(() => {});
  for (const ev of job.buffer.splice(0)) if (ev.jobId === job.jobId && (ev.type === 'done' || ev.type === 'error')) job.done(ev);
  const ev = await finished;
  clearInterval(timer);
  if (planJob !== job) return;
  planJob = null;
  $('#plan-cancel').textContent = '취소';
  $('#plan-back').hidden = false;
  $('#plan-retry').hidden = false;
  if (ev.type === 'error' || job.cancelRequested) { // 결과가 왔어도 그사이 중단했다면 쓰지 않는다
    const aborted = job.cancelRequested || ev.code === 'aborted';
    $('#plan-result-title').textContent = aborted ? '중단했습니다' : '설계하지 못했습니다';
    $('#plan-progress').textContent = aborted ? '' : ev.message;
    return;
  }
  planOutline = ev.data;
  if (!planParams.preview) { await startStory(); return; }
  $('#plan-progress').textContent = '마음에 들면 「이대로 쓰기」를 누르세요. 쓰고 난 뒤에도 설정집과 장 메모는 얼마든지 고칠 수 있습니다.';
  $('#plan-result-title').textContent = '설계도';
  renderOutline(planOutline);
  $('#plan-go').hidden = false;
  $('#plan-go').focus();
}

api.ai.onEvent((ev) => {
  const job = planJob;
  if (!job) return;
  if (job.jobId == null) { job.buffer.push(ev); return; }
  if (ev.jobId === job.jobId && (ev.type === 'done' || ev.type === 'error')) job.done(ev);
});

function renderOutline(o) {
  $('#plan-preview').replaceChildren(
    h('h3', {}, o.title),
    h('p', {}, o.logline),
    h('h4', {}, '등장인물'),
    h('ul', {}, (o.characters || []).map((c) => h('li', {}, h('strong', {}, c.name), ` (${c.role}) — ${c.description}`))),
    o.setting ? h('h4', {}, '배경') : null,
    o.setting ? h('p', {}, o.setting) : null,
    h('h4', {}, '장 구성'),
    h('ol', {}, (o.chapters || []).map((c) => h('li', {}, h('strong', {}, c.title), h('br'), c.summary))),
  );
}

async function startStory() {
  if (!planOutline) return;
  let dir;
  try { dir = await api.library.createFromOutline(planOutline, planParams); } catch (err) { toast(err.message); return; }
  $('#dlg-plan').close();
  planOutline = null;
  if (!(await openWork(dir))) return; // 새 작품이므로 1장이 열린다
  await startBatch('story', state.work.chapters.map((c) => c.id), { length: 'short' });
}

$('#plan-back').addEventListener('click', () => { $('#plan-result').hidden = true; $('#plan-form-wrap').hidden = false; });
$('#plan-retry').addEventListener('click', () => runPlan());
$('#plan-go').addEventListener('click', () => startStory());
$('#plan-cancel').addEventListener('click', async () => {
  if (planJob) {
    planJob.cancelRequested = true;
    if (planJob.jobId) await api.ai.cancel(planJob.jobId).catch(() => {});
    return;
  }
  $('#dlg-plan').close();
});
$('#dlg-plan').addEventListener('cancel', (e) => { if (planJob) e.preventDefault(); });
$('#dlg-plan').addEventListener('close', () => {
  const j = planJob; // 어떤 방법으로든 대화상자가 닫히면, 보이지 않는 설계 작업을 남기지 않는다
  // close 이벤트는 늦게 도착한다: 그사이 대화상자를 다시 열어 새 설계를 시작했다면 그건 건드리지 않는다.
  if (!j || $('#dlg-plan').open) return;
  j.cancelRequested = true;
  if (j.jobId) api.ai.cancel(j.jobId).catch(() => {});
});

// =====================================================================
// 내보내기
// =====================================================================
function openExport() {
  if (!state.dir) return;
  const f = $('#form-export');
  let p = {};
  try { p = JSON.parse(localStorage.getItem('exportPrefs') || '{}') || {}; } catch { /* 기본값 */ }
  if (['docx', 'txt', 'md'].includes(p.format)) f.format.value = p.format;
  if (p.font) f.font.value = p.font;
  if (p.sizePt) f.sizePt.value = String(p.sizePt);
  if (p.lineSpacing) f.lineSpacing.value = String(p.lineSpacing);
  if (typeof p.indent === 'boolean') f.indent.checked = p.indent;
  $('#docx-options').disabled = f.format.value !== 'docx';
  $('#dlg-export').showModal();
}
$('#form-export').addEventListener('change', () => { $('#docx-options').disabled = $('#form-export').format.value !== 'docx'; });
$('#form-export').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const options = { font: f.font.value, sizePt: Number(f.sizePt.value), lineSpacing: Number(f.lineSpacing.value), indent: f.indent.checked };
  const format = f.format.value;
  localStorage.setItem('exportPrefs', JSON.stringify({ format, ...options }));
  $('#dlg-export').close();
  if (!(await flush())) { toast('저장하지 못해 내보낼 수 없습니다.'); return; }
  try {
    const file = await api.work.export(state.dir, format, options);
    if (file) toast(`내보냈습니다: ${file}`, 5000);
  } catch (err) { toast(err.message); }
});
$('#fb-export').addEventListener('click', openExport);

// =====================================================================
// 설정
// =====================================================================
async function openSettings() {
  try {
    const s = await api.settings.get();
    $('#set-model').value = s.model;
    $('#set-library').textContent = s.libraryDir;
  } catch (e) { toast(e.message); }
  renderStatus();
  $('#dlg-settings').showModal();
}
$('#set-model').addEventListener('change', async (e) => {
  try { await api.settings.set({ model: e.target.value }); toast('모델을 바꿨습니다. 다음 요청부터 적용됩니다.'); } catch (err) { toast(err.message); }
});
$('#set-recheck').addEventListener('click', () => refreshStatus(true));
$('#set-install').addEventListener('click', () => api.openExternal(INSTALL_URL));
$('#set-choose-library').addEventListener('click', async () => {
  try {
    const dir = await api.settings.chooseLibrary();
    if (!dir) return;
    $('#set-library').textContent = dir;
    if (!state.dir) await loadLibrary();
    toast('작품 폴더를 바꿨습니다.');
  } catch (e) { toast(e.message); }
});

// =====================================================================
// 기타 동작
// =====================================================================
async function openFolder() {
  try { const dir = await api.library.openFolder(); if (dir) await openWork(dir); } catch (e) { toast(e.message); }
}
async function saveNow() {
  if (!state.dir) return;
  if (await flush()) setSaveState('saved');
  else toast('저장하지 못했습니다. 위의 「저장 실패」를 눌러 다시 시도하세요.');
}
const reveal = () => state.dir && api.work.reveal(state.dir).catch((e) => toast(e.message));
function toggleBodyClass(c) { document.body.classList.toggle(c); }
// 집중 모드에서 목차·패널을 부르면 집중 모드를 끄고 보여 준다.
function togglePane(hideClass) {
  const b = document.body.classList;
  if (b.contains('focus')) { b.remove('focus', hideClass); return; }
  b.toggle(hideClass);
}

$('#tb-home').addEventListener('click', showHome);
$('#tb-sidebar').addEventListener('click', () => togglePane('hide-sidebar'));
$('#tb-ai').addEventListener('click', () => togglePane('hide-ai'));
$('#tb-focus').addEventListener('click', () => toggleBodyClass('focus'));
$('#tb-settings').addEventListener('click', openSettings);
$('#home-blank').addEventListener('click', newWorkDialog);
$('#home-story').addEventListener('click', openPlan);
$('#home-open').addEventListener('click', openFolder);
$('#nav-bible').addEventListener('click', () => openDoc({ kind: 'bible' }));
$('#add-chapter').addEventListener('click', addChapter);
$('#sb-reveal').addEventListener('click', reveal);

const MENU = {
  'app.settings': openSettings,
  'file.newWork': newWorkDialog,
  'file.planWork': openPlan,
  'file.newChapter': addChapter,
  'file.library': showHome,
  'file.openFolder': openFolder,
  'file.reveal': reveal,
  'file.save': saveNow,
  'file.export': openExport,
  'edit.find': openFind,
  'ai.continue': () => startTask('continue'),
  'ai.rewrite': () => startTask('rewrite'),
  'ai.revise': () => startTask('revise'),
  'ai.next': writeNextChapter,
  'ai.ask': () => { document.body.classList.remove('hide-ai', 'focus'); if (instruction()) startTask('ask'); else $('#ai-instruction').focus(); },
  'ai.draft': () => startTask('draft'),
  'ai.draftAll': draftAll,
  'ai.check': () => startTask('check'),
  'ai.summarize': () => startTask('summarize'),
  'ai.cancel': cancelJob,
  'view.focus': () => toggleBodyClass('focus'),
  'view.sidebar': () => togglePane('hide-sidebar'),
  'view.ai': () => togglePane('hide-ai'),
};
api.onMenu((cmd) => {
  if ($('dialog[open]') && cmd !== 'app.settings') return;
  const fn = Object.hasOwn(MENU, cmd) ? MENU[cmd] : null;
  if (!fn) return;
  if (onHome() && /^(ai\.|edit\.|view\.|file\.(newChapter|export|reveal|save))/.test(cmd) && cmd !== 'ai.cancel') return;
  fn();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#find-bar').hidden && !$('dialog[open]')) { closeFind(); editor.focus(); }
});

// =====================================================================
// 시작
// =====================================================================
(async function init() {
  document.body.classList.add(`platform-${api.platform}`);
  if (api.platform !== 'darwin') { // 맥 기호를 Ctrl 표기로
    for (const el of $$('kbd')) el.textContent = keys(el.textContent);
    for (const el of $$('[title], [placeholder]')) { if (el.title) el.title = keys(el.title); if (el.placeholder) el.placeholder = keys(el.placeholder); }
    $('#sb-reveal').textContent = '폴더 열기';
  }
  applyFormat();
  renderChips();
  renderAiButtons();
  refreshStatus(false);
  const last = localStorage.getItem('lastWork');
  if (last && (await openWork(last, null, { quiet: true }))) { loadLibrary(); return; }
  localStorage.removeItem('lastWork');
  showHomeView(true);
  await loadLibrary();
})();
