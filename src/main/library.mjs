// 작품 저장소. 작품 하나 = 폴더 하나이고, 모두 평범한 파일이라 앱 없이도 열어 볼 수 있다.
//
//   <서재>/<작품 폴더>/
//     work.json          제목·소개·장 목록(순서, 제목, 장 메모)
//     bible.md           설정집 (인물, 세계관, 메모)
//     chapters/<id>.md   장 본문
//
// 모든 쓰기는 임시 파일에 쓴 뒤 이름을 바꾸는 방식이라, 쓰다가 앱이 꺼져도 이전 내용은 온전하다.
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const WORK_FILE = 'work.json';
export const BIBLE_FILE = 'bible.md';
const CHAPTER_DIR = 'chapters';
const ID_RE = /^[0-9a-f]{10}$/;
const MAX_TEXT = 5_000_000; // 장 하나에 500만 자까지

export class LibraryError extends Error {}

const newId = () => randomBytes(5).toString('hex');
const now = () => new Date().toISOString();
const str = (v, max) => (typeof v === 'string' ? v : '').slice(0, max);

/**
 * 작품 폴더 안의 파일·폴더는 진짜 파일·폴더여야 한다. 링크를 따라가면 작품 밖의 파일을 읽거나
 * 쓰게 되고, FIFO 같은 특수 파일은 읽기가 끝나지 않는다. 없으면(ENOENT) null.
 */
async function plainEntry(path, kind) {
  let st;
  try { st = await lstat(path); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  const okKind = kind === 'dir' ? st.isDirectory() : st.isFile();
  if (st.isSymbolicLink() || !okKind) throw new LibraryError(`작품 폴더 안에 링크나 특수 파일이 있어 다룰 수 없습니다: ${basename(path)}`);
  if (kind === 'file' && st.size > MAX_TEXT * 4) throw new LibraryError(`파일이 너무 큽니다: ${basename(path)}`);
  return st;
}

// 작품 폴더 자체는 사용자가 고른 경로라 링크여도 되지만, 그 안의 chapters 폴더는 진짜 폴더여야 한다.
const checkParent = (file) => (basename(dirname(file)) === CHAPTER_DIR ? plainEntry(dirname(file), 'dir') : null);

async function atomicWrite(file, data) {
  await checkParent(file);
  await plainEntry(file, 'file');
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, data, 'utf8');
  await rename(tmp, file);
}

// 같은 작품의 work.json 수정이 서로 덮어쓰지 않도록 작품마다 순서대로 처리한다.
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(key, next.catch(() => {}));
  return next;
}

function normalizeWork(raw) {
  const w = raw && typeof raw === 'object' ? raw : {};
  const chapters = Array.isArray(w.chapters) ? w.chapters : [];
  const seen = new Set();
  return {
    version: 1,
    title: str(w.title, 200) || '제목 없음',
    logline: str(w.logline, 2000),
    genre: str(w.genre, 100),
    tone: str(w.tone, 300),
    createdAt: str(w.createdAt, 40) || now(),
    updatedAt: str(w.updatedAt, 40) || now(),
    chapters: chapters
      .filter((c) => c && ID_RE.test(c.id) && !seen.has(c.id) && seen.add(c.id))
      .map((c) => ({ id: c.id, title: str(c.title, 200), note: str(c.note, 5000) })),
  };
}

export function safeFolderName(title) {
  const base = String(title || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '')   // 숨김 폴더·상위 폴더처럼 보이는 이름 방지
    .slice(0, 60)
    .trim();
  return base || '제목 없음';
}

async function exists(p) {
  try { await stat(p); return true; } catch { return false; }
}

export async function isWorkDir(dir) {
  try { return Boolean(await plainEntry(join(dir, WORK_FILE), 'file')); } catch { return false; }
}

async function readManifest(dir) {
  let raw;
  try {
    if (!(await plainEntry(join(dir, WORK_FILE), 'file'))) throw Object.assign(new Error('없음'), { code: 'ENOENT' });
    raw = JSON.parse(await readFile(join(dir, WORK_FILE), 'utf8'));
  } catch (e) {
    if (e instanceof LibraryError) throw e;
    // JSON 오류 문구에는 파일 내용 일부가 들어 있을 수 있어 그대로 보여 주지 않는다.
    throw new LibraryError(`작품 정보를 읽지 못했습니다: ${basename(dir)} (${e.code || '형식 오류'})`);
  }
  return normalizeWork(raw);
}

const writeManifest = (dir, work) => atomicWrite(join(dir, WORK_FILE), `${JSON.stringify(work, null, 2)}\n`);

function chapterFile(dir, id) {
  if (!ID_RE.test(String(id))) throw new LibraryError('잘못된 장 ID입니다.');
  return join(dir, CHAPTER_DIR, `${id}.md`);
}

function requireChapter(work, id) {
  const ch = work.chapters.find((c) => c.id === id);
  if (!ch) throw new LibraryError('해당 장을 찾을 수 없습니다.');
  return ch;
}

/** 작품 목록 (최근 수정 순): 작품 폴더 안의 작품 + 따로 연 작품(extraDirs) 중 아직 남아 있는 것 */
export async function listWorks(libraryDir, extraDirs = []) {
  await mkdir(libraryDir, { recursive: true });
  const entries = await readdir(libraryDir, { withFileTypes: true });
  const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => join(libraryDir, e.name));
  const seen = new Set(dirs.map((d) => resolve(d)));
  for (const d of extraDirs) if (!seen.has(resolve(d))) { seen.add(resolve(d)); dirs.push(resolve(d)); }
  const works = [];
  for (const dir of dirs) {
    if (!(await isWorkDir(dir))) continue;
    try {
      const w = await readManifest(dir);
      works.push({ dir, title: w.title, logline: w.logline, chapterCount: w.chapters.length, updatedAt: w.updatedAt });
    } catch { /* 깨진 작품 폴더는 목록에서 뺀다 */ }
  }
  return works.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * 새 작품을 만든다.
 * @param {{title?:string, logline?:string, genre?:string, tone?:string, bible?:string, chapters?:{title:string, note?:string, text?:string}[]}} init
 */
export async function createWork(libraryDir, init = {}) {
  await mkdir(libraryDir, { recursive: true });
  const base = safeFolderName(init.title);
  let name = base;
  for (let i = 2; await exists(join(libraryDir, name)); i++) name = `${base} (${i})`;
  const dir = join(libraryDir, name);
  await mkdir(join(dir, CHAPTER_DIR), { recursive: true });

  const chapters = (Array.isArray(init.chapters) && init.chapters.length ? init.chapters : [{ title: '1장' }])
    .slice(0, 200)
    .map((c) => ({ id: newId(), title: str(c.title, 200), note: str(c.note, 5000), text: str(c.text, MAX_TEXT) }));
  const work = normalizeWork({
    title: init.title, logline: init.logline, genre: init.genre, tone: init.tone,
    createdAt: now(), updatedAt: now(),
    chapters: chapters.map(({ id, title, note }) => ({ id, title, note })),
  });
  for (const c of chapters) await atomicWrite(chapterFile(dir, c.id), c.text);
  await atomicWrite(join(dir, BIBLE_FILE), str(init.bible, MAX_TEXT));
  await writeManifest(dir, work);
  return { dir, work };
}

/** 작품 정보와 설정집을 읽는다. */
/**
 * 파일이 없을 때만 빈 글로 본다. 권한 오류 등은 그대로 알린다:
 * 읽지 못한 글을 빈 글로 보여 주면, 그 위에 저장할 때 원래 글이 지워진다.
 */
async function readTextOrEmpty(file, what) {
  try {
    await checkParent(file);
    await plainEntry(file, 'file');
    return await readFile(file, 'utf8');
  } catch (e) {
    if (e instanceof LibraryError) throw e;
    if (e.code !== 'ENOENT') throw new LibraryError(`${what}을 읽지 못했습니다: ${e.message}`);
    // iCloud '저장 공간 최적화'로 내려받지 않은 파일은 .<이름>.icloud 자리표시자만 남는다.
    if (await exists(join(dirname(file), `.${basename(file)}.icloud`))) {
      throw new LibraryError(`${what}이 아직 iCloud에서 내려받아지지 않았습니다. Finder에서 작품 폴더를 열어 내려받은 뒤 다시 시도하세요.`);
    }
    return '';
  }
}

export async function openWork(dir) {
  const work = await readManifest(dir);
  const bible = await readTextOrEmpty(join(dir, BIBLE_FILE), '설정집');
  return { dir, work, bible };
}

export async function readChapter(dir, id) {
  const work = await readManifest(dir);
  requireChapter(work, id);
  return readTextOrEmpty(chapterFile(dir, id), '장 원고');
}

export async function saveChapter(dir, id, text) {
  if (typeof text !== 'string' || text.length > MAX_TEXT) throw new LibraryError('저장할 수 없는 원고입니다.');
  return withLock(dir, async () => {
    const work = await readManifest(dir);
    requireChapter(work, id);
    await atomicWrite(chapterFile(dir, id), text);
    work.updatedAt = now();
    await writeManifest(dir, work);
  });
}

export async function saveBible(dir, text) {
  if (typeof text !== 'string' || text.length > MAX_TEXT) throw new LibraryError('저장할 수 없는 설정집입니다.');
  return withLock(dir, async () => {
    await atomicWrite(join(dir, BIBLE_FILE), text);
    const work = await readManifest(dir);
    work.updatedAt = now();
    await writeManifest(dir, work);
  });
}

/** 작품 정보(제목·소개·장르·문체) 수정 */
export function updateWork(dir, patch = {}) {
  return withLock(dir, async () => {
    const work = await readManifest(dir);
    for (const k of ['title', 'logline', 'genre', 'tone']) if (typeof patch[k] === 'string') work[k] = patch[k];
    const next = normalizeWork({ ...work, updatedAt: now() });
    await writeManifest(dir, next);
    return next;
  });
}

export function addChapter(dir, { title = '', note = '', afterId = null } = {}) {
  return withLock(dir, async () => {
    const work = await readManifest(dir);
    const ch = { id: newId(), title: str(title, 200) || `${work.chapters.length + 1}장`, note: str(note, 5000) };
    const at = afterId ? work.chapters.findIndex((c) => c.id === afterId) + 1 : work.chapters.length;
    work.chapters.splice(at > 0 ? at : work.chapters.length, 0, ch);
    await mkdir(join(dir, CHAPTER_DIR), { recursive: true });
    await atomicWrite(chapterFile(dir, ch.id), '');
    work.updatedAt = now();
    await writeManifest(dir, work);
    return { work, chapter: ch };
  });
}

export function updateChapter(dir, id, patch = {}) {
  return withLock(dir, async () => {
    const work = await readManifest(dir);
    const ch = requireChapter(work, id);
    if (typeof patch.title === 'string') ch.title = str(patch.title, 200);
    if (typeof patch.note === 'string') ch.note = str(patch.note, 5000);
    work.updatedAt = now();
    await writeManifest(dir, work);
    return work;
  });
}

export function moveChapter(dir, id, toIndex) {
  return withLock(dir, async () => {
    const work = await readManifest(dir);
    const from = work.chapters.findIndex((c) => c.id === id);
    if (from < 0) throw new LibraryError('해당 장을 찾을 수 없습니다.');
    const to = Math.max(0, Math.min(work.chapters.length - 1, Number(toIndex) | 0));
    const [ch] = work.chapters.splice(from, 1);
    work.chapters.splice(to, 0, ch);
    work.updatedAt = now();
    await writeManifest(dir, work);
    return work;
  });
}

/**
 * 장을 목록에서 빼고 본문 파일은 trash(file)로 휴지통에 보낸다.
 * trash가 실패하면 작품 폴더 안 .trash/로 옮겨 둔다 (지우지 않는다).
 */
export function deleteChapter(dir, id, trash) {
  return withLock(dir, async () => {
    const work = await readManifest(dir);
    requireChapter(work, id);
    if (work.chapters.length <= 1) throw new LibraryError('마지막 남은 장은 지울 수 없습니다.');
    const file = chapterFile(dir, id);
    await checkParent(file); // chapters가 링크면 작품 밖의 파일을 지우게 된다
    const present = async () => { try { await lstat(file); return true; } catch { return false; } };
    if (await present()) {
      try { await trash(file); } catch {
        // 휴지통 이동이 시간 초과 뒤에 늦게 끝났을 수도 있다: 파일이 남아 있을 때만 옮긴다.
        if (await present()) {
          await mkdir(join(dir, '.trash'), { recursive: true });
          try { await rename(file, join(dir, '.trash', `${id}-${Date.now()}.md`)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        }
      }
    }
    work.chapters = work.chapters.filter((c) => c.id !== id);
    work.updatedAt = now();
    await writeManifest(dir, work);
    return work;
  });
}

/** 내보내기용: 제목·소개와 장별 제목·본문 */
export async function collectWork(dir) {
  const { work } = await openWork(dir);
  const chapters = [];
  for (const c of work.chapters) chapters.push({ title: c.title || '제목 없는 장', text: (await readChapter(dir, c.id)).trim() });
  return { title: work.title, logline: work.logline, chapters };
}

/** 작품 전체를 마크다운 한 파일로 */
export async function exportMarkdown(dir) {
  const { title, logline, chapters } = await collectWork(dir);
  const parts = [`# ${title}`];
  if (logline) parts.push(`> ${logline}`);
  for (const c of chapters) parts.push(`## ${c.title}\n\n${c.text}`);
  return `${parts.join('\n\n')}\n`;
}

/** 작품 전체를 일반 텍스트 한 파일로 */
export async function exportText(dir) {
  const { title, logline, chapters } = await collectWork(dir);
  const parts = [title];
  if (logline) parts.push(logline);
  for (const c of chapters) parts.push(`${c.title}\n\n${c.text}`);
  return `${parts.join('\n\n\n')}\n`;
}

/** dir이 base 폴더 안에 있는지 (경로 조작 방지) */
export function isInside(base, dir) {
  const rel = relative(resolve(base), resolve(dir));
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
