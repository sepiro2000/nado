#!/usr/bin/env node
// 테스트용 가짜 claude. 어떤 API도 호출하지 않는다.
//
// FAKE_MODE   ok | old | logged-out | apikey | limit | retry | fail | garbage
// FAKE_LOG    호출마다 {args, cwd, prompt}를 한 줄 JSON으로 남길 파일
// FAKE_DELAY  응답 시작 전 대기(ms)   FAKE_STEP  글 조각 사이 대기(ms)
// FAKE_SPLIT  JSON 출력을 한글 한가운데에서 나눠 보냄
// FAKE_CTRL   이 파일이 있으면 그 안의 JSON {mode, delay, step}이 위 값을 덮어쓴다 (실행 중인 앱 테스트용)
import { appendFileSync, readFileSync } from 'node:fs';

let ctrl = {};
try { if (process.env.FAKE_CTRL) ctrl = JSON.parse(readFileSync(process.env.FAKE_CTRL, 'utf8')); } catch { /* 없음 */ }
if (ctrl.delay != null) process.env.FAKE_DELAY = String(ctrl.delay);
if (ctrl.step != null) process.env.FAKE_STEP = String(ctrl.step);
const mode = ctrl.mode || process.env.FAKE_MODE || 'ok';
const args = process.argv.slice(2);
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const log = (rec) => { if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ pid: process.pid, cwd: process.cwd(), args, ...rec })}\n`); };

if (args[0] === '--version') { console.log(mode === 'old' ? '2.0.10 (Claude Code)' : '2.1.346 (Claude Code)'); process.exit(0); }
if (args[0] === '--help') {
  const flags = ['--safe-mode', '--tools <tools...>', '--json-schema <schema>', '--include-partial-messages', '--setting-sources <sources>', '--strict-mcp-config', '--no-session-persistence', '--effort <level>', '--allowedTools, --allowed-tools <tools...>'];
  console.log(`Usage: claude [options]\n\nOptions:\n${flags.filter((f) => !(mode === 'old' && f.startsWith('--safe-mode'))).map((f) => `  ${f}   desc`).join('\n')}`);
  process.exit(0);
}
if (args[0] === 'auth') {
  if (mode === 'logged-out') { console.log(JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' })); process.exit(1); }
  console.log(JSON.stringify({ loggedIn: true, authMethod: mode === 'apikey' ? 'api_key' : 'claude.ai', apiProvider: 'firstParty', email: 'should-not-leak@example.com', orgName: 'secret-org' }));
  process.exit(0);
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; }).on('end', main);

function structured(schema, prompt) {
  const p = schema.properties || {};
  if (p.issues) {
    const quote = (prompt.match(/<점검할 원고>\n([^\n]{1,20})/) || [])[1] || '없는 구절';
    return { issues: [{ kind: '설정 충돌', quote, problem: '설정집과 다릅니다.', suggestion: '설정집에 맞게 고치세요.' }] };
  }
  if (p.summary) return { summary: '요약: 주인공이 단서를 찾았다.', bibleAdditions: ['새 인물: 우체부 김씨', '서점은 비 오는 날만 연다'] };
  if (p.chapters) {
    const n = p.chapters.minItems;
    const name = (prompt.match(/주인공 이름: (.+)/) || [])[1] || '주인공';
    return {
      title: `${name}의 서점`, logline: '헌책방에서 시작되는 이야기', setting: '비 오는 골목의 헌책방',
      characters: [{ name, role: '주인공', description: '교정자. 말수가 적다.' }],
      chapters: Array.from({ length: n }, (_, i) => ({ title: `장제목${i + 1}`, summary: `요약${i + 1}` })),
    };
  }
  return {};
}

async function main() {
  log({ prompt: input, system: arg('--system-prompt') });
  await sleep(Number(process.env.FAKE_DELAY || 0));
  const fmt = arg('--output-format');

  if (mode === 'fail') {
    out({ type: 'result', subtype: 'error', is_error: true, result: 'Invalid API key · Please run /login' });
    process.exit(1);
  }
  if (mode === 'garbage') { process.stdout.write('not json\n'); process.exit(1); }

  if (fmt === 'json') {
    const schema = arg('--json-schema') ? JSON.parse(arg('--json-schema')) : null;
    const o = schema ? structured(schema, input) : null;
    const s = `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: o ? JSON.stringify(o) : '답', structured_output: o, total_cost_usd: 0.05 })}\n`;
    const b = Buffer.from(s, 'utf8');
    if (process.env.FAKE_SPLIT) {
      const i = b.indexOf(Buffer.from('서점')) + 1;
      process.stdout.write(b.subarray(0, i)); await sleep(30); process.stdout.write(b.subarray(i));
    } else process.stdout.write(b);
    return;
  }

  out({ type: 'system', subtype: 'init', apiKeySource: 'none' });
  if (mode === 'limit') {
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1797066000 } });
    out({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your 5-hour limit · resets 3pm" });
    process.exit(1);
  }
  out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day', unifiedWindows: { seven_day: { utilization: 0.42 } } } });
  out({ type: 'stream_event', event: { type: 'message_start' } });
  if (mode === 'retry') {
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '[버려질 첫 시도]' } } });
    out({ type: 'stream_event', event: { type: 'message_start' } });
  }
  const kind = /<다시 쓸 구절>/.test(input) ? '고쳐 쓴 문장'
    : /<고칠 장 원고>/.test(input) ? '고친 장 문단'
    : /\n질문: /.test(input) ? '편집자의 답'
    : /요청: (이 장의 초안을|이미 쓴 원고 뒤를 이어)/.test(input) ? '초안 문단'
    : '이어 쓴 문단';
  let text = '';
  for (let i = 0; i < 4; i++) {
    const t = `${kind}${i}. 한글 본문입니다.${i < 3 ? '\n\n' : ''}`;
    text += t;
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } });
    await sleep(Number(process.env.FAKE_STEP || 5));
  }
  out({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: 0.12 });
}
