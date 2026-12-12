import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, beforeEach, test } from 'node:test';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const T = mkdtempSync(join(tmpdir(), 'nado-ai-'));
const LOG = join(T, 'calls.log');
process.env.CLAUDE_BIN = FAKE;
process.env.FAKE_LOG = LOG;
const { runTask, workFromOutline, AiError, TASKS } = await import('../src/main/ai.mjs');
const lib = await import('../src/main/library.mjs');

after(() => rmSync(T, { recursive: true, force: true }));
beforeEach(() => rmSync(LOG, { force: true }));
const lastCall = () => { const lines = existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n') : []; return lines.length ? JSON.parse(lines.at(-1)) : null; };
const flag = (c, f) => c.args[c.args.indexOf(f) + 1];

const { dir, work } = await lib.createWork(join(T, 'lib'), {
  title: '비의 서점', logline: '헌책방 미스터리', tone: '담담한 3인칭',
  bible: '# 등장인물\n## 한서윤 (주인공)\n교정자. 존댓말을 쓴다.',
  chapters: [
    { title: '여백의 필체', note: '서윤이 언니의 필체를 발견한다', text: '첫 장 본문. 마지막 문장은 비가 그쳤다.' },
    { title: '두 번째 메모', note: '메모를 따라 우체국에 간다' },
    { title: '마지막 원고', note: '언니의 원고를 찾는다' },
  ],
});
const [c1, c2, c3] = work.chapters;

function collect() {
  const events = [];
  return { events, emit: (e) => events.push(e) };
}

test('이어 쓰기: 작품 정보·설정집·앞 장 메모·커서 앞뒤 원고와 지시를 함께 보낸다', async () => {
  const { events, emit } = collect();
  const r = await runTask('continue', { before: '서윤은 우체국 문을 밀었다.', after: '그날 밤', length: 'long', guidance: '긴장감 있게' }, { dir, chapterId: c2.id, emit });
  assert.match(r.text, /이어 쓴 문단/);
  assert.equal(events.filter((e) => e.type === 'delta').map((e) => e.text).join(''), r.text);
  const c = lastCall();
  assert.match(c.prompt, /제목: 비의 서점/);
  assert.match(c.prompt, /<설정집>[\s\S]*존댓말을 쓴다/);
  assert.match(c.prompt, /1\. 여백의 필체 — 서윤이 언니의 필체를 발견한다/);
  assert.match(c.prompt, /순서: 2장 \/ 전체 3장/);
  assert.match(c.prompt, /<커서 앞 원고>\n서윤은 우체국 문을 밀었다\./);
  assert.match(c.prompt, /<커서 뒤 원고>\n그날 밤/);
  assert.match(c.prompt, /1,500~2,000자/);
  assert.match(c.prompt, /작가의 방향 지시: 긴장감 있게/);
  assert.ok(!/3\. 마지막 원고/.test(c.prompt.split('<이 장>')[0]), '뒤 장 메모는 앞 장 목록에 넣지 않는다');
  assert.equal(flag(c, '--effort'), 'medium');
  assert.match(c.system, /커서 위치에서 이어 씁니다/);
});

test('긴 원고는 커서 가까운 쪽만 잘라 보낸다', async () => {
  const { emit } = collect();
  const before = `${'앞'.repeat(30000)}끝부분`;
  await runTask('continue', { before }, { dir, chapterId: c1.id, emit });
  const c = lastCall();
  const part = c.prompt.split('<커서 앞 원고>\n')[1].split('\n</커서 앞 원고>')[0];
  assert.ok(part.length <= 10001 + 1, `잘린 길이 ${part.length}`);
  assert.ok(part.endsWith('끝부분'));
});

test('다시 쓰기·묻기·초안: 필요한 값이 없으면 친절한 오류', async () => {
  const { emit } = collect();
  await assert.rejects(runTask('rewrite', { selection: '  ' }, { dir, chapterId: c1.id, emit }), AiError);
  await assert.rejects(runTask('ask', { question: '' }, { dir, chapterId: c1.id, emit }), /질문을 입력/);
  await assert.rejects(runTask('draft', {}, { dir, chapterId: null, emit }), /장을 먼저/);
  await assert.rejects(runTask('continue', {}, { dir: null, emit }), /작품을 먼저/);
  await assert.rejects(runTask('nope', {}, { dir, emit }), /알 수 없는 기능/);
  await assert.rejects(runTask('__proto__', {}, { dir, emit }), /알 수 없는 기능/);
  assert.equal(lastCall(), null, 'claude를 부르지 않았다');
});

test('다시 쓰기: 선택 구절과 지시, 낮은 effort', async () => {
  const { emit } = collect();
  const r = await runTask('rewrite', { selection: '비가 그쳤다.', before: '앞', after: '뒤', instruction: '더 생생하게' }, { dir, chapterId: c1.id, emit });
  assert.match(r.text, /고쳐 쓴 문장/);
  const c = lastCall();
  assert.match(c.prompt, /<다시 쓸 구절>\n비가 그쳤다\.\n<\/다시 쓸 구절>/);
  assert.match(c.prompt, /지시: 더 생생하게/);
  assert.equal(flag(c, '--effort'), 'low');
});

test('초안: 앞뒤 장 메모와 앞 장 끝부분을 보내고, finale이면 완결을 요청', async () => {
  const { emit } = collect();
  await runTask('draft', { length: 'medium' }, { dir, chapterId: c2.id, emit });
  let c = lastCall();
  assert.match(c.prompt, /<앞 장들의 메모>\n1\. 여백의 필체[\s\S]*<뒤 장들의 메모>\n3\. 마지막 원고 — 언니의 원고를 찾는다[\s\S]*<이 장>\n순서: 2장/);
  assert.equal(c.prompt.match(/마지막 원고 — 언니의 원고를 찾는다/g).length, 1, '장 메모는 한 번만');
  assert.match(c.prompt, /<앞 장의 끝부분>\n첫 장 본문\. 마지막 문장은 비가 그쳤다\./);
  assert.ok(!/완결/.test(c.prompt));
  await runTask('draft', { finale: true }, { dir, chapterId: c3.id, emit });
  c = lastCall();
  assert.match(c.prompt, /이야기를 완결해 주세요/);
  await runTask('draft', {}, { dir, chapterId: c3.id, emit });
  assert.ok(!/완결|끝맺지/.test(lastCall().prompt), 'finale을 안 주면 아무 말도 하지 않음');
});

test('초안: 완결 여부는 화면이 정한다 (다음 장 이어 쓰기는 끝맺지 않음)', async () => {
  const { emit } = collect();
  await runTask('draft', { finale: false }, { dir, chapterId: c3.id, emit });
  let c = lastCall();
  assert.ok(!/완결해 주세요/.test(c.prompt));
  assert.match(c.prompt, /완전히 끝맺지는 말아 주세요/);
  await runTask('draft', { finale: true }, { dir, chapterId: c2.id, emit });
  c = lastCall();
  assert.match(c.prompt, /이야기를 완결해 주세요/);
});

test('이 장 전체 고치기: 장 전체와 지시, 뒤 장 메모까지 보내고 전체를 받는다', async () => {
  const { emit } = collect();
  await assert.rejects(runTask('revise', { text: '본문', instruction: '' }, { dir, chapterId: c2.id, emit }), /어떻게 고칠지/);
  await assert.rejects(runTask('revise', { text: ' ', instruction: '바꿔' }, { dir, chapterId: c2.id, emit }), /고쳐 쓸 원고가 없습니다/);
  await assert.rejects(runTask('revise', { text: '가'.repeat(20001), instruction: '바꿔' }, { dir, chapterId: c2.id, emit }), /20,000자까지/);
  await assert.rejects(runTask('revise', { text: '본문', instruction: '바꿔' }, { dir, chapterId: null, emit }), /장을 먼저/);
  const r = await runTask('revise', { text: '우체국 장면 원고', instruction: '결말을 반전으로' }, { dir, chapterId: c2.id, emit });
  assert.match(r.text, /고친 장 문단0/);
  const c = lastCall();
  assert.match(c.prompt, /<고칠 장 원고>\n우체국 장면 원고\n<\/고칠 장 원고>/);
  assert.match(c.prompt, /지시: 결말을 반전으로/);
  assert.match(c.prompt, /<뒤 장들의 메모>\n3\. 마지막 원고 — 언니의 원고를 찾는다/);
  assert.match(c.system, /생략 표시/);
});

test('설정 점검·장 요약: JSON 스키마로 받은 구조화 결과', async () => {
  const { emit } = collect();
  const chk = await runTask('check', { text: '서윤은 반말을 했다.' }, { dir, chapterId: c1.id, emit });
  assert.equal(chk.data.issues[0].kind, '설정 충돌');
  let c = lastCall();
  assert.equal(JSON.parse(flag(c, '--json-schema')).properties.issues.type, 'array');
  assert.equal(flag(c, '--effort'), 'high');
  const sum = await runTask('summarize', { text: '본문' }, { dir, chapterId: c1.id, emit });
  assert.equal(sum.data.bibleAdditions.length, 2);
  c = lastCall();
  assert.equal(flag(c, '--output-format'), 'json');
});

test('설계: 주인공·장 수를 지키는 설계도와 새 작품 초기값', async () => {
  const { emit } = collect();
  await assert.rejects(runTask('plan', { protagonist: '', synopsis: 'x' }, { emit }), /주인공 이름/);
  const r = await runTask('plan', { protagonist: '하린', synopsis: '헌책방 이야기', chapters: 8, tone: '서정적' }, { emit });
  assert.equal(r.data.chapters.length, 8);
  const c = lastCall();
  assert.match(c.prompt, /주인공 이름: 하린/);
  assert.equal(JSON.parse(flag(c, '--json-schema')).properties.chapters.minItems, 8);
  const r2 = await runTask('plan', { protagonist: '하린', synopsis: 'x', chapters: 99 }, { emit });
  assert.equal(r2.data.chapters.length, 5, '허용되지 않은 장 수는 5장');

  const init = workFromOutline(r.data, { tone: '서정적', synopsis: '헌책방 이야기' });
  assert.equal(init.title, '하린의 서점');
  assert.equal(init.chapters.length, 8);
  assert.equal(init.chapters[0].note, '요약1');
  assert.match(init.bible, /## 하린 \(주인공\)/);
  assert.match(init.bible, /# 문체\n\n서정적/);
});

test('모든 기능에 시스템 프롬프트·effort·종류가 정해져 있다', () => {
  for (const [name, t] of Object.entries(TASKS)) {
    assert.ok(t.system.length > 50, name);
    assert.ok(['low', 'medium', 'high'].includes(t.effort), name);
    assert.ok(['stream', 'json'].includes(t.kind), name);
    if (t.kind === 'json') assert.equal(typeof t.schema, 'function', name);
  }
});

test('맥락 상한: 긴 설정집은 앞뒤를 남기고, 장 메모가 많으면 가까운 장부터 남긴다', async () => {
  const many = Array.from({ length: 60 }, (_, i) => ({ title: `장${i + 1}`, note: `메모${i + 1} `.repeat(120), text: '' }));
  const { dir: big } = await lib.createWork(join(T, 'lib'), { title: '긴 연재', bible: `처음 설정 ${'가'.repeat(30000)} 최근에 추가한 설정`, chapters: many });
  const w = (await lib.openWork(big)).work;
  const { emit } = collect();
  await runTask('draft', {}, { dir: big, chapterId: w.chapters[40].id, emit });
  const c = lastCall();
  assert.match(c.prompt, /<설정집>\n처음 설정[\s\S]*…\(중략\)…[\s\S]*최근에 추가한 설정\n<\/설정집>/);
  assert.match(c.prompt, /\(앞의 \d+개 장 메모는 생략\)/);
  assert.match(c.prompt, /40\. 장40 — 메모40/, '바로 앞 장 메모는 남김');
  assert.ok(!/\n1\. 장1 — /.test(c.prompt), '먼 앞 장 메모는 생략');
  assert.match(c.prompt, /42\. 장42 — 메모42/, '바로 뒤 장 메모는 남김');
  assert.ok(c.prompt.length < 50_000, `프롬프트 ${c.prompt.length}자`);
});
