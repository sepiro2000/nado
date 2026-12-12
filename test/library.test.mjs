import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as lib from '../src/main/library.mjs';

const ROOT = mkdtempSync(join(tmpdir(), 'nado-lib-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

test('새 작품: 폴더·work.json·설정집·장 파일이 생긴다', async () => {
  const { dir, work } = await lib.createWork(ROOT, { title: '우천서점의 교정지', logline: '소개' });
  assert.equal(work.title, '우천서점의 교정지');
  assert.equal(work.chapters.length, 1);
  assert.ok(existsSync(join(dir, 'work.json')));
  assert.ok(existsSync(join(dir, 'bible.md')));
  assert.ok(existsSync(join(dir, 'chapters', `${work.chapters[0].id}.md`)));
  const opened = await lib.openWork(dir);
  assert.equal(opened.work.logline, '소개');
  assert.equal(opened.bible, '');
});

test('같은 제목이면 폴더 이름에 번호를 붙이고, 위험한 문자는 지운다', async () => {
  const a = await lib.createWork(ROOT, { title: '같은 제목' });
  const b = await lib.createWork(ROOT, { title: '같은 제목' });
  assert.notEqual(a.dir, b.dir);
  assert.match(b.dir, /같은 제목 \(2\)$/);
  const c = await lib.createWork(ROOT, { title: '../../etc/passwd' });
  assert.ok(lib.isInside(ROOT, c.dir), c.dir);
  assert.equal(lib.safeFolderName('..'), '제목 없음');
  assert.equal(lib.safeFolderName('a:b/c\\d'), 'a b c d');
});

test('설계도로 만들면 장 메모·설정집이 채워진다', async () => {
  const { dir, work } = await lib.createWork(ROOT, {
    title: '설계작', bible: '# 등장인물\n하린', chapters: [{ title: '시작', note: '만남' }, { title: '끝', note: '이별', text: '본문' }],
  });
  assert.deepEqual(work.chapters.map((c) => [c.title, c.note]), [['시작', '만남'], ['끝', '이별']]);
  assert.equal(await lib.readChapter(dir, work.chapters[1].id), '본문');
  assert.equal((await lib.openWork(dir)).bible, '# 등장인물\n하린');
});

test('원고 저장·읽기, 장 추가·이동·이름 바꾸기·삭제', async () => {
  const { dir, work } = await lib.createWork(ROOT, { title: '편집 테스트' });
  const first = work.chapters[0].id;
  await lib.saveChapter(dir, first, '첫 장 본문\n');
  assert.equal(await lib.readChapter(dir, first), '첫 장 본문\n');

  const r = await lib.addChapter(dir, { title: '둘째' });
  const r2 = await lib.addChapter(dir, { title: '사이', afterId: first });
  let w = (await lib.openWork(dir)).work;
  assert.deepEqual(w.chapters.map((c) => c.title), ['1장', '사이', '둘째']);

  w = await lib.moveChapter(dir, r.chapter.id, 0);
  assert.deepEqual(w.chapters.map((c) => c.title), ['둘째', '1장', '사이']);
  w = await lib.updateChapter(dir, r2.chapter.id, { title: '바뀐 제목', note: '메모' });
  assert.equal(w.chapters[2].title, '바뀐 제목');
  assert.equal(w.chapters[2].note, '메모');

  const trashed = [];
  w = await lib.deleteChapter(dir, first, async (f) => { trashed.push(f); rmSync(f); });
  assert.equal(w.chapters.length, 2);
  assert.ok(trashed[0].endsWith(`${first}.md`));
  await assert.rejects(lib.readChapter(dir, first), /찾을 수 없습니다/);
});

test('휴지통이 안 되면 작품 폴더 안 .trash로 옮기고, 마지막 장은 못 지운다', async () => {
  const { dir, work } = await lib.createWork(ROOT, { title: '삭제 테스트', chapters: [{ title: 'a', text: '보존할 글' }, { title: 'b' }] });
  await lib.deleteChapter(dir, work.chapters[0].id, async () => { throw new Error('no trash'); });
  const kept = readdirSync(join(dir, '.trash'));
  assert.equal(kept.length, 1);
  assert.equal(readFileSync(join(dir, '.trash', kept[0]), 'utf8'), '보존할 글');
  await assert.rejects(lib.deleteChapter(dir, work.chapters[1].id, async () => {}), /마지막 남은 장/);
});

test('잘못된 장 ID나 경로 조작은 거부한다', async () => {
  const { dir } = await lib.createWork(ROOT, { title: '보안 테스트' });
  await assert.rejects(lib.readChapter(dir, '../../work'), /찾을 수 없습니다|잘못된/);
  await assert.rejects(lib.saveChapter(dir, '../x', 'a'), /찾을 수 없습니다|잘못된/);
  await assert.rejects(lib.saveChapter(dir, 'abcdef0123', 'a'), /찾을 수 없습니다/);
  await assert.rejects(lib.saveChapter(dir, (await lib.openWork(dir)).work.chapters[0].id, 123), /저장할 수 없는/);
  assert.equal(lib.isInside('/a/b', '/a/b/c'), true);
  assert.equal(lib.isInside('/a/b', '/a/bc'), false);
  assert.equal(lib.isInside('/a/b', '/a/b'), false);
  assert.equal(lib.isInside('/a/b', '/a/b/../c'), false);
});

test('동시에 여러 번 고쳐도 work.json이 깨지거나 수정이 사라지지 않는다', async () => {
  const { dir, work } = await lib.createWork(ROOT, { title: '동시성' });
  const id = work.chapters[0].id;
  await Promise.all([
    lib.updateWork(dir, { title: '새 제목' }),
    lib.updateChapter(dir, id, { note: '메모' }),
    lib.saveChapter(dir, id, '본문'),
    lib.addChapter(dir, { title: '추가' }),
    lib.saveBible(dir, '설정'),
  ]);
  const w = (await lib.openWork(dir)).work;
  assert.equal(w.title, '새 제목');
  assert.equal(w.chapters[0].note, '메모');
  assert.equal(w.chapters.length, 2);
  assert.equal(readdirSync(dir).filter((f) => f.endsWith('.tmp')).length, 0);
});

test('서재 목록: 작품 폴더만, 최근 수정 순, 깨진 폴더는 건너뜀', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nado-list-'));
  try {
    const a = await lib.createWork(root, { title: 'A' });
    await new Promise((r) => setTimeout(r, 15));
    await lib.createWork(root, { title: 'B' });
    mkdirSync(join(root, '그냥 폴더'));
    mkdirSync(join(root, '깨진 작품'));
    writeFileSync(join(root, '깨진 작품', 'work.json'), '{ 깨짐');
    await new Promise((r) => setTimeout(r, 15));
    await lib.saveChapter(a.dir, a.work.chapters[0].id, '수정');
    const list = await lib.listWorks(root);
    assert.deepEqual(list.map((w) => w.title), ['A', 'B']);
    assert.equal(list[0].chapterCount, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('마크다운·텍스트로 내보내기', async () => {
  const { dir } = await lib.createWork(ROOT, { title: '내보내기', logline: '한 줄', chapters: [{ title: '하나', text: '본문1\n' }, { title: '', text: '본문2' }] });
  assert.equal(await lib.exportMarkdown(dir), '# 내보내기\n\n> 한 줄\n\n## 하나\n\n본문1\n\n## 제목 없는 장\n\n본문2\n');
  assert.equal(await lib.exportText(dir), '내보내기\n\n\n한 줄\n\n\n하나\n\n본문1\n\n\n제목 없는 장\n\n본문2\n');
  assert.deepEqual((await lib.collectWork(dir)).chapters, [{ title: '하나', text: '본문1' }, { title: '제목 없는 장', text: '본문2' }]);
});

test('점으로 시작하는 이름도 서재 안의 정상 폴더로 본다', () => {
  assert.equal(lib.isInside('/a/b', '/a/b/..x'), true);
  assert.equal(lib.isInside('/a/b', '/a/b/../x'), false);
  assert.equal(lib.safeFolderName('../../etc/passwd'), 'etc passwd');
  assert.equal(lib.safeFolderName(' . .hidden'), 'hidden');
});

test('읽지 못한 설정집·장은 빈 글로 보여 주지 않는다 (덮어쓰기 방지)', async () => {
  const { dir, work } = await lib.createWork(ROOT, { title: '읽기 오류', bible: '중요한 설정', chapters: [{ title: '하나', text: '원고' }] });
  const id = work.chapters[0].id;
  // iCloud에서 아직 내려받지 않은 파일: 원래 이름은 없고 .<이름>.icloud만 있다.
  rmSync(join(dir, 'chapters', `${id}.md`));
  writeFileSync(join(dir, 'chapters', `.${id}.md.icloud`), '');
  await assert.rejects(lib.readChapter(dir, id), /iCloud/);
  rmSync(join(dir, 'chapters', `.${id}.md.icloud`));
  assert.equal(await lib.readChapter(dir, id), '', '정말 없는 파일은 빈 장');
  // 권한 오류 등은 그대로 알린다.
  if (process.getuid?.() !== 0) {
    const { chmodSync } = await import('node:fs');
    chmodSync(join(dir, 'bible.md'), 0o000);
    try { await assert.rejects(lib.openWork(dir), /설정집을 읽지 못했습니다/); } finally { chmodSync(join(dir, 'bible.md'), 0o644); }
  }
  assert.equal((await lib.openWork(dir)).bible, '중요한 설정');
});

test('따로 연 작품도 목록에 (사라진 폴더는 빼고)', async () => {
  const OUT = mkdtempSync(join(tmpdir(), 'nado-out-'));
  try {
    const { dir } = await lib.createWork(OUT, { title: '바깥 작품' });
    const listed = await lib.listWorks(ROOT, [dir, join(OUT, '없는 폴더'), dir]);
    assert.equal(listed.filter((w) => w.title === '바깥 작품').length, 1);
  } finally { rmSync(OUT, { recursive: true, force: true }); }
});

test('작품 폴더 안의 링크·특수 파일은 따라가지 않는다', async () => {
  const { symlinkSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const OUT = mkdtempSync(join(tmpdir(), 'nado-link-'));
  try {
    writeFileSync(join(OUT, 'secret.txt'), '비밀');
    mkdirSync(join(OUT, 'elsewhere'));
    const { dir, work } = await lib.createWork(ROOT, { title: '링크 작품', chapters: [{ title: '하나', text: '원고' }, { title: '둘', text: '' }] });
    const id = work.chapters[0].id;
    // 설정집이 작품 밖 파일을 가리키는 링크
    rmSync(join(dir, 'bible.md'));
    symlinkSync(join(OUT, 'secret.txt'), join(dir, 'bible.md'));
    await assert.rejects(lib.openWork(dir), /링크나 특수 파일/);
    await assert.rejects(lib.saveBible(dir, '새 설정'), /링크나 특수 파일/);
    assert.equal(readFileSync(join(OUT, 'secret.txt'), 'utf8'), '비밀');
    rmSync(join(dir, 'bible.md'));
    // chapters 폴더가 작품 밖 폴더를 가리키는 링크
    rmSync(join(dir, 'chapters'), { recursive: true });
    symlinkSync(join(OUT, 'elsewhere'), join(dir, 'chapters'));
    await assert.rejects(lib.readChapter(dir, id), /링크나 특수 파일/);
    await assert.rejects(lib.saveChapter(dir, id, '쓰기'), /링크나 특수 파일/);
    assert.deepEqual(readdirSync(join(OUT, 'elsewhere')), []);
    // 링크된 chapters 폴더 너머의 파일을 지우지 않는다

    writeFileSync(join(OUT, 'elsewhere', `${id}.md`), '바깥 원고');
    await assert.rejects(lib.deleteChapter(dir, id, async () => { throw new Error('호출되면 안 됨'); }), /링크나 특수 파일/);
    assert.equal(readFileSync(join(OUT, 'elsewhere', `${id}.md`), 'utf8'), '바깥 원고');

    // work.json이 FIFO면 작품으로 보지 않는다 (읽다가 멈추지 않음)
    const fifoWork = join(ROOT, 'FIFO 작품');
    mkdirSync(fifoWork);
    execFileSync('mkfifo', [join(fifoWork, 'work.json')]);
    assert.equal(await lib.isWorkDir(fifoWork), false);
    assert.ok(!(await lib.listWorks(ROOT)).some((w) => w.dir === fifoWork));
  } finally { rmSync(OUT, { recursive: true, force: true }); }
});
