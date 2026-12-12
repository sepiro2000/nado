// 사용자 컴퓨터에 설치·로그인된 Claude Code CLI(`claude -p`)를 글쓰기 엔진으로 쓰는 얇은 래퍼.
//
// 원칙
// - 공식 claude 실행 파일을 그대로 실행만 한다. 로그인 정보·토큰은 읽지도, 저장하지도, 전달하지도 않는다.
// - 프롬프트는 stdin으로 보낸다 (인자 하나당 길이 제한 회피).
// - 도구(파일/Bash/웹), MCP, 훅, 플러그인, 프로젝트 설정을 모두 끄고 "글 쓰는 엔진"으로만 쓴다.
// - 이 프로세스만 쓰는 빈 임시 폴더(권한 0700)에서 실행하고, 종료 시 지운다.
import { spawn, execFile } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import readline from 'node:readline';

const IS_WIN = process.platform === 'win32';

// 이 앱이 쓰는 CLI 옵션. 하나라도 없으면 오래된 버전이므로 업데이트를 안내한다.
const REQUIRED_FLAGS = [
  '--safe-mode', '--tools', '--json-schema', '--include-partial-messages',
  '--setting-sources', '--strict-mcp-config', '--no-session-persistence', '--effort',
];

export const WORK_DIR = mkdtempSync(join(tmpdir(), 'nado-'));
process.on('exit', () => {
  try { rmSync(WORK_DIR, { recursive: true, force: true }); } catch { /* 무시 */ }
});

const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

// ---- 맥에서 Finder/Dock으로 연 앱은 터미널의 PATH를 물려받지 못한다. 로그인 셸에게 PATH를 물어 합친다. ----
let searchPath = process.env.PATH || '';
let envReady = null;

function askLoginShell(flags) {
  const shell = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh');
  const mark = '__NADO_PATH__';
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; clearTimeout(timer); if (child.exitCode === null) child.kill('SIGKILL'); resolve(v); } };
    let child;
    try {
      // 입력은 닫아 두고(read 등으로 멈추지 않게), 시간이 지나면 기다리지 않고 넘어간다.
      // 대화형 셸은 SIGTERM을 무시하므로 SIGKILL로 끝낸다.
      child = spawn(shell, [flags, `printf '%s%s%s' '${mark}' "$PATH" '${mark}'`], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, DISABLE_AUTO_UPDATE: 'true' },
      });
    } catch { resolve(null); return; }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 이미 끝남 */ } done(null); }, 5000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      out += d;
      const m = out.split(mark);
      if (m.length >= 3) done(m[1]); // 셸이 다른 일로 늦게 끝나도 PATH만 받으면 된다
    });
    child.on('error', () => done(null));
    child.on('close', () => { const m = out.split(mark); done(m.length >= 3 ? m[1] : null); });
  });
}

/** 한 번만: 로그인 셸의 PATH와 흔한 설치 위치를 검색 경로에 더한다. */
export function initEnvironment() {
  if (IS_WIN) return Promise.resolve();
  envReady ??= (async () => {
    const shellPath = (await askLoginShell('-ilc')) || (await askLoginShell('-lc')) || '';
    const extra = [
      join(homedir(), '.local', 'bin'), join(homedir(), '.claude', 'local'),
      '/opt/homebrew/bin', '/usr/local/bin',
    ];
    const parts = [...shellPath.split(delimiter), ...(process.env.PATH || '').split(delimiter), ...extra].filter(Boolean);
    searchPath = [...new Set(parts)].join(delimiter);
  })();
  return envReady;
}

const childEnv = () => ({ ...process.env, PATH: searchPath });

function findOnPath(name) {
  for (const raw of searchPath.split(delimiter)) {
    const dir = raw.replace(/^"(.*)"$/, '$1');
    if (dir && isFile(join(dir, name))) return join(dir, name);
  }
  return null;
}

export class ClaudeError extends Error {
  constructor(message, { code, detail } = {}) {
    super(message);
    this.code = code;       // 'not_found' | 'outdated' | 'logged_out' | 'rate_limited' | 'aborted' | ...
    this.detail = detail;   // CLI가 준 원문 메시지
  }
}

/**
 * claude 실행 파일 위치를 찾는다. 못 찾으면 null.
 * Windows에서 npm으로 설치하면 PATH에는 claude.cmd(직접 실행 불가)만 있으므로, 그 옆의 실제 claude.exe를 쓴다.
 */
export function resolveClaudeBin() {
  const custom = process.env.CLAUDE_BIN;
  if (custom) {
    if (IS_WIN && /\.(cmd|bat|ps1)$/i.test(custom)) {
      throw new ClaudeError(`CLAUDE_BIN에는 claude.exe 경로를 지정해 주세요. .cmd/.bat/.ps1 파일은 직접 실행할 수 없습니다: ${custom}`);
    }
    return custom;
  }
  if (!IS_WIN) return findOnPath('claude');
  const exe = findOnPath('claude.exe');
  if (exe) return exe;
  const shim = findOnPath('claude.cmd');
  if (shim) {
    const npmExe = join(dirname(shim), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    if (isFile(npmExe)) return npmExe;
  }
  const native = join(homedir(), '.local', 'bin', 'claude.exe');
  return isFile(native) ? native : null;
}

// CLI 오류 원문을 작가가 이해할 수 있는 안내로 바꾼다.
function explain(raw, apiError) {
  if (apiError === 'no_credential' || /not logged in|please run \/login|no_credential/i.test(raw)) {
    return new ClaudeError('Claude Code에 로그인되어 있지 않습니다. 터미널에서 `claude`를 실행해 로그인한 뒤 다시 시도하세요.', { code: 'logged_out', detail: raw });
  }
  if (/invalid api key|authentication_error|oauth token has expired/i.test(raw)) {
    return new ClaudeError('인증에 실패했습니다. 터미널에서 `claude`를 실행해 로그인 상태(또는 API 키)를 확인하세요.', { code: 'auth_failed', detail: raw });
  }
  if (/unknown option/i.test(raw)) {
    return new ClaudeError('Claude Code 버전이 오래되었습니다. 터미널에서 `claude update`를 실행한 뒤 다시 시도하세요.', { code: 'outdated', detail: raw });
  }
  if (/hit your .*limit|usage limit|rate.?limit/i.test(raw)) {
    return new ClaudeError(`사용량 한도에 도달했습니다. 한도가 풀린 뒤 다시 시도하세요. (${raw.slice(0, 200)})`, { code: 'rate_limited', detail: raw });
  }
  return new ClaudeError(`Claude Code 오류: ${raw.slice(0, 500)}`, { code: 'cli_error', detail: raw });
}

function failure(result, code, stderr, signal) {
  if (signal?.aborted) return new ClaudeError('중단했습니다.', { code: 'aborted' });
  const raw = [result?.result, ...(Array.isArray(result?.errors) ? result.errors : []), stderr.trim()]
    .filter((s) => typeof s === 'string' && s.trim())
    .join('\n') || (result?.api_error_status ? `HTTP ${result.api_error_status}` : `exit code ${code}`);
  return explain(raw, result?.api_error);
}

function baseArgs({ system, model, effort }) {
  const args = [
    '-p',
    '--system-prompt', system,      // Claude Code 기본(코딩 에이전트) 프롬프트를 통째로 교체
    '--tools', '',                  // 내장 도구 전부 끔: 순수 텍스트 생성
    '--strict-mcp-config',          // 사용자 MCP 서버 무시
    '--safe-mode',                  // CLAUDE.md·훅·스킬·플러그인 등 개인 설정 무시 (로그인은 그대로)
    '--setting-sources', 'user',    // 작업 폴더의 프로젝트/로컬 설정 파일은 읽지 않음
    '--no-session-persistence',     // 세션 기록을 남기지 않음
  ];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  return args;
}

async function launch(args, prompt, signal) {
  await initEnvironment();
  const bin = resolveClaudeBin();
  if (!bin) throw new ClaudeError('Claude Code(claude)를 찾을 수 없습니다. 설치한 뒤 다시 시도하세요.', { code: 'not_found' });
  if (signal?.aborted) throw new ClaudeError('중단했습니다.', { code: 'aborted' });
  const child = spawn(bin, args, { cwd: WORK_DIR, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  child.stdout.setEncoding('utf8'); // 한글이 청크 경계에서 깨지지 않도록
  child.stderr.setEncoding('utf8');
  let stderr = '';
  child.stderr.on('data', (d) => { if (stderr.length < 20000) stderr += d; });
  const onAbort = () => child.kill();
  signal?.addEventListener('abort', onAbort, { once: true });
  const exited = new Promise((resolve, reject) => {
    child.on('error', (err) => reject(new ClaudeError(`claude를 실행하지 못했습니다 (${bin}): ${err.message}`, { code: 'not_runnable' })));
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, stderr });
    });
  });
  child.stdin.on('error', () => {}); // 프로세스가 먼저 끝났을 때의 EPIPE 무시
  child.stdin.end(prompt);
  return { child, exited };
}

/**
 * 한 번에 결과를 받는 호출. schema를 주면 --json-schema로 구조화된 출력을 강제한다.
 * @returns {{ text: string, structured: any, costUsd: number }}
 */
export async function runJson(prompt, { system, schema, model, effort, signal } = {}) {
  const args = [...baseArgs({ system, model, effort }), '--output-format', 'json'];
  if (schema) args.push('--json-schema', JSON.stringify(schema));
  const { child, exited } = await launch(args, prompt, signal);
  let stdout = '';
  child.stdout.on('data', (d) => { stdout += d; });
  const { code, stderr } = await exited;
  let result = null;
  try { result = JSON.parse(stdout); } catch { /* 아래에서 처리 */ }
  if (!result || result.is_error || code !== 0) throw failure(result, code, stderr, signal);
  if (schema && !result.structured_output) throw new ClaudeError('결과를 정해진 형식으로 받지 못했습니다. 다시 시도해 주세요.', { code: 'no_structured_output', detail: result.result });
  return { text: result.result, structured: result.structured_output, costUsd: result.total_cost_usd };
}

/**
 * 토큰 단위로 스트리밍하는 호출.
 * onText(text): 글 조각 / onReset(): CLI가 응답을 처음부터 다시 보낼 때 / onRateLimit(info): 사용량 정보
 */
export async function runStream(prompt, { system, model, effort, signal, onText, onReset, onRateLimit } = {}) {
  const args = [
    ...baseArgs({ system, model, effort }),
    '--output-format', 'stream-json',
    '--include-partial-messages',
    '--verbose',
  ];
  const { child, exited } = await launch(args, prompt, signal);
  let final = null;
  let messages = 0;
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const rlClosed = new Promise((r) => rl.once('close', r));
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.type === 'stream_event') {
      const e = ev.event;
      if (e?.type === 'message_start' && ++messages > 1) onReset?.();
      else if (e?.type === 'content_block_delta' && e.delta?.type === 'text_delta') onText?.(e.delta.text);
    } else if (ev.type === 'rate_limit_event') {
      onRateLimit?.(ev.rate_limit_info);
    } else if (ev.type === 'result') {
      final = ev;
    }
  });
  const [{ code, stderr }] = await Promise.all([exited, rlClosed]);
  if (!final || final.is_error || code !== 0) throw failure(final, code, stderr, signal);
  return { text: final.result, costUsd: final.total_cost_usd };
}

function exec(bin, args) {
  return new Promise((resolve) => {
    execFile(bin, args, { cwd: WORK_DIR, env: childEnv(), timeout: 30000, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ err, stdout: stdout || '', stderr: stderr || '' }));
  });
}

/**
 * 시작 전 점검: 설치 여부, 버전(필요한 옵션 지원 여부), 로그인 여부, 과금 방식.
 * 이메일·조직 같은 개인 정보는 돌려주지 않는다.
 */
export async function checkClaude() {
  await initEnvironment();
  let bin;
  try { bin = resolveClaudeBin(); } catch (e) { return { ok: false, problem: 'bad_config', message: e.message }; }
  if (!bin) {
    return { ok: false, problem: 'not_found', message: 'Claude Code(claude)를 찾을 수 없습니다. https://code.claude.com/docs/en/setup 의 안내대로 설치한 뒤 「다시 확인」을 누르세요.' };
  }
  const ver = await exec(bin, ['--version']);
  const version = (ver.stdout.match(/\d+\.\d+\.\d+/) || [])[0];
  if (!version) {
    return { ok: false, problem: 'not_runnable', message: `claude를 실행하지 못했습니다 (${bin}). ${(ver.err?.message || ver.stderr).slice(0, 200)}` };
  }
  const help = await exec(bin, ['--help']);
  const missing = REQUIRED_FLAGS.filter((f) => !new RegExp(`(^|[\\s,])${f}(?=[\\s,<=]|$)`, 'm').test(help.stdout));
  if (missing.length) {
    return { ok: false, problem: 'outdated', version, message: `Claude Code ${version}은(는) 이 앱에 필요한 옵션(${missing.join(', ')})을 지원하지 않습니다. 터미널에서 \`claude update\`를 실행한 뒤 「다시 확인」을 누르세요.` };
  }
  const auth = await exec(bin, ['auth', 'status', '--json']);
  let st = null;
  try { st = JSON.parse(auth.stdout); } catch { /* 아래에서 처리 */ }
  if (st && st.loggedIn === false) {
    return { ok: false, problem: 'logged_out', version, message: 'Claude Code에 로그인되어 있지 않습니다. 터미널에서 `claude`를 실행해 로그인한 뒤 「다시 확인」을 누르세요.' };
  }
  const provider = st?.apiProvider || 'firstParty';
  const billing = !st ? 'unknown'
    : provider !== 'firstParty' ? 'cloud'
    : st.authMethod === 'api_key' ? 'api_key'
    : st.authMethod === 'claude.ai' ? 'subscription'
    : 'unknown';
  return { ok: true, version, billing, authMethod: st?.authMethod || null, apiProvider: provider };
}
