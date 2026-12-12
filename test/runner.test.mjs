import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, beforeEach, test } from 'node:test';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const T = mkdtempSync(join(tmpdir(), 'nado-run-'));
const LOG = join(T, 'calls.log');
process.env.CLAUDE_BIN = FAKE;
process.env.FAKE_LOG = LOG;
const { checkClaude, runJson, runStream, WORK_DIR, ClaudeError } = await import('../src/main/claude-runner.mjs');

after(() => rmSync(T, { recursive: true, force: true }));
beforeEach(() => { for (const k of ['FAKE_MODE', 'FAKE_DELAY', 'FAKE_STEP', 'FAKE_SPLIT']) delete process.env[k]; rmSync(LOG, { force: true }); });
const calls = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);

test('점검: 구독 로그인이면 통과, 이메일·조직은 돌려주지 않는다', async () => {
  const s = await checkClaude();
  assert.equal(s.ok, true);
  assert.equal(s.billing, 'subscription');
  assert.equal(s.version, '2.1.346');
  assert.ok(!JSON.stringify(s).includes('should-not-leak'));
  assert.ok(!JSON.stringify(s).includes('secret-org'));
});

test('점검: API 키 과금 / 로그아웃 / 오래된 버전 / 실행 불가', async () => {
  process.env.FAKE_MODE = 'apikey';
  assert.equal((await checkClaude()).billing, 'api_key');
  process.env.FAKE_MODE = 'logged-out';
  assert.equal((await checkClaude()).problem, 'logged_out');
  process.env.FAKE_MODE = 'old';
  const old = await checkClaude();
  assert.equal(old.problem, 'outdated');
  assert.match(old.message, /--safe-mode/);
  const saved = process.env.CLAUDE_BIN;
  process.env.CLAUDE_BIN = join(T, 'no-such-claude');
  try { assert.equal((await checkClaude()).problem, 'not_runnable'); } finally { process.env.CLAUDE_BIN = saved; }
});

test('스트리밍: 조각을 모으면 최종 글과 같고, 안전 옵션과 전용 작업 폴더로 실행한다', async () => {
  let streamed = '';
  const limits = [];
  const r = await runStream('프롬프트 본문 <다시 쓸 구절>', { system: '시스템', effort: 'low', onText: (t) => { streamed += t; }, onRateLimit: (i) => limits.push(i) });
  assert.equal(streamed, r.text);
  assert.match(r.text, /고쳐 쓴 문장0/);
  assert.equal(r.costUsd, 0.12);
  assert.equal(limits[0].unifiedWindows.seven_day.utilization, 0.42);
  const [c] = calls();
  for (const f of ['-p', '--safe-mode', '--strict-mcp-config', '--no-session-persistence', '--verbose', '--include-partial-messages']) assert.ok(c.args.includes(f), f);
  assert.equal(c.args[c.args.indexOf('--tools') + 1], '');
  assert.equal(c.args[c.args.indexOf('--setting-sources') + 1], 'user');
  assert.equal(c.args[c.args.indexOf('--effort') + 1], 'low');
  assert.equal(c.system, '시스템');
  assert.equal(c.prompt, '프롬프트 본문 <다시 쓸 구절>'); // 인자가 아니라 stdin으로 전달
  assert.equal(c.cwd, WORK_DIR);
  assert.ok(!c.args.some((a) => a.includes('프롬프트 본문')));
});

test('스트리밍: 응답이 처음부터 다시 오면 onReset', async () => {
  process.env.FAKE_MODE = 'retry';
  let text = '';
  let resets = 0;
  const r = await runStream('x', { system: 's', onText: (t) => { text += t; }, onReset: () => { resets++; text = ''; } });
  assert.equal(resets, 1);
  assert.equal(text, r.text);
});

test('JSON: 한글이 조각나 와도 구조화 결과를 온전히 받는다', async () => {
  process.env.FAKE_SPLIT = '1';
  const schema = { type: 'object', properties: { title: { type: 'string' }, chapters: { type: 'array', minItems: 3, maxItems: 3 } } };
  const r = await runJson('주인공 이름: 하린', { system: 's', schema });
  assert.equal(r.structured.title, '하린의 서점');
  assert.equal(r.structured.chapters.length, 3);
});

test('오류를 작가가 이해할 수 있는 안내로 바꾼다', async () => {
  process.env.FAKE_MODE = 'limit';
  await assert.rejects(runStream('x', { system: 's' }), (e) => e instanceof ClaudeError && e.code === 'rate_limited');
  process.env.FAKE_MODE = 'fail';
  await assert.rejects(runJson('x', { system: 's' }), (e) => e.code === 'logged_out' || e.code === 'auth_failed');
  process.env.FAKE_MODE = 'garbage';
  await assert.rejects(runJson('x', { system: 's' }), (e) => e.code === 'cli_error');
});

test('중단하면 프로세스를 끝내고 aborted로 알린다', async () => {
  process.env.FAKE_DELAY = '5000';
  const ac = new AbortController();
  const t0 = Date.now();
  setTimeout(() => ac.abort(), 150);
  await assert.rejects(runStream('x', { system: 's', signal: ac.signal }), (e) => e.code === 'aborted');
  assert.ok(Date.now() - t0 < 3000);
  await assert.rejects(runStream('x', { system: 's', signal: ac.signal }), (e) => e.code === 'aborted'); // 이미 중단된 신호
});
