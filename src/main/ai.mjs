// 작가를 돕는 AI 기능들. 모두 claude-runner.mjs를 통해 사용자의 로컬 Claude Code로 실행된다.
//
// 맥락은 항상 같은 순서로 조립한다: 작품 정보 → 설정집 → 앞 장들의 메모 → 이 장 → 원고 조각 → 요청.
// 원고 조각(커서 앞뒤, 선택 영역, 장 전체)은 화면이 보내고, 설정집·장 메모는 디스크에서 읽는다.
import { runJson, runStream } from './claude-runner.mjs';
import { openWork, readChapter } from './library.mjs';

const LIMIT = { bible: 20_000, note: 800, notes: 12_000, before: 10_000, after: 1_500, selection: 6_000, whole: 60_000, question: 2_000, prevTail: 6_000, instruction: 2_000, revise: 20_000 };

const str = (v, max) => (typeof v === 'string' ? v : '').slice(0, max);
const strTail = (v, max) => (typeof v === 'string' ? v : '').slice(-max); // 커서 앞 원고는 커서에 가까운 뒤쪽을 남긴다
const tailOf = (s, n) => (s.length > n ? `…${s.slice(-n)}` : s);
const headOf = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
// 설정집은 앞(기본 설정)과 뒤(나중에 덧붙인 최신 설정)를 모두 남긴다.
const headTail = (s, n) => (s.length > n ? `${s.slice(0, Math.floor(n * 0.6))}\n…(중략)…\n${s.slice(-Math.floor(n * 0.4))}` : s);

/** 장 메모 목록. 전체가 길면 기준 장에 가까운 메모부터 남기고, 빠진 수를 밝힌다. */
function noteList(chapters, start, { nearEnd }) {
  const lines = chapters.map((c, i) => `${start + i + 1}. ${c.title || '제목 없음'}${c.note ? ` — ${headOf(c.note.trim(), LIMIT.note)}` : ''}`);
  const order = nearEnd ? [...lines].reverse() : lines;
  const kept = [];
  let total = 0;
  for (const l of order) { if (total + l.length > LIMIT.notes) break; kept.push(l); total += l.length + 1; }
  const dropped = lines.length - kept.length;
  if (nearEnd) return [...(dropped ? [`(앞의 ${dropped}개 장 메모는 생략)`] : []), ...kept.reverse()];
  return [...kept, ...(dropped ? [`(뒤의 ${dropped}개 장 메모는 생략)`] : [])];
}

export class AiError extends Error {}

const BASE = `당신은 한국어로 소설을 쓰는 작가 곁에서 일하는 공동 작가이자 편집자입니다.
- 작가의 문체, 시점, 시제, 인물의 말투와 설정을 존중합니다.
- 설정집과 앞 장 메모에 어긋나는 내용을 만들지 않습니다.
- 요청받은 것만 하고, 묻지 않은 설명이나 인사말을 덧붙이지 않습니다.`;

const PROSE_RULES = `출력 규칙: 소설 본문만 출력합니다. 제목, 머리말, 따옴표로 감싸기, 마크다운 기호, 작가에게 하는 말은 쓰지 않습니다. 문단은 빈 줄로 구분합니다.`;

async function loadContext(dir, chapterId) {
  if (!dir) return null;
  const { work, bible } = await openWork(dir);
  const index = chapterId ? work.chapters.findIndex((c) => c.id === chapterId) : -1;
  return { work, bible, index, chapter: index >= 0 ? work.chapters[index] : null };
}

function contextBlock(ctx, { includeChapter = true, includeLater = false } = {}) {
  if (!ctx) return '';
  const { work, bible, index, chapter } = ctx;
  const parts = [];
  const info = [`제목: ${work.title}`, work.logline && `소개: ${work.logline}`, work.genre && `장르: ${work.genre}`, work.tone && `문체: ${work.tone}`].filter(Boolean);
  parts.push(`<작품>\n${info.join('\n')}\n</작품>`);
  if (bible.trim()) parts.push(`<설정집>\n${headTail(bible.trim(), LIMIT.bible)}\n</설정집>`);
  const prior = noteList(work.chapters.slice(0, Math.max(index, 0)), 0, { nearEnd: true });
  if (prior.length) parts.push(`<앞 장들의 메모>\n${prior.join('\n')}\n</앞 장들의 메모>`);
  const later = includeLater && index >= 0 ? noteList(work.chapters.slice(index + 1), index + 1, { nearEnd: false }) : [];
  if (later.length) parts.push(`<뒤 장들의 메모>\n${later.join('\n')}\n</뒤 장들의 메모>`);
  if (includeChapter && chapter) {
    parts.push(`<이 장>\n순서: ${index + 1}장 / 전체 ${work.chapters.length}장\n제목: ${chapter.title || '제목 없음'}${chapter.note ? `\n메모: ${headOf(chapter.note.trim(), LIMIT.note * 2)}` : ''}\n</이 장>`);
  }
  return parts.join('\n\n');
}

const join = (...parts) => parts.filter(Boolean).join('\n\n');

const OUTLINE_SCHEMA = (n) => ({
  type: 'object',
  properties: {
    title: { type: 'string', description: '소설 제목' },
    logline: { type: 'string', description: '한두 문장의 소개' },
    setting: { type: 'string', description: '배경과 세계관 정리 (설정집에 들어감)' },
    characters: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          role: { type: 'string' },
          description: { type: 'string', description: '외모·성격·말투·욕망·비밀 등 일관성 유지에 필요한 정보' },
        },
        required: ['name', 'role', 'description'],
      },
    },
    chapters: {
      type: 'array', minItems: n, maxItems: n,
      items: {
        type: 'object',
        properties: { title: { type: 'string', description: '장 제목 (번호 없이)' }, summary: { type: 'string', description: '이 장에서 일어나는 사건, 감정 변화, 끝맺음' } },
        required: ['title', 'summary'],
      },
    },
  },
  required: ['title', 'logline', 'setting', 'characters', 'chapters'],
});

const CHECK_SCHEMA = {
  type: 'object',
  properties: {
    issues: {
      type: 'array', maxItems: 12,
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['설정 충돌', '개연성', '시점·시제', '반복·어색함', '기타'] },
          quote: { type: 'string', description: '문제가 있는 원고 부분을 한 글자도 바꾸지 않고 그대로 복사 (60자 이내)' },
          problem: { type: 'string' },
          suggestion: { type: 'string' },
        },
        required: ['kind', 'quote', 'problem', 'suggestion'],
      },
    },
  },
  required: ['issues'],
};

const SUMMARY_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: '이 장의 줄거리 3~5문장. 다음 장을 쓸 때 참고할 사건과 감정 변화 중심' },
    bibleAdditions: { type: 'array', maxItems: 8, items: { type: 'string' }, description: '설정집에 아직 없는데 이 장에서 새로 정해진 사실 (새 인물, 관계, 장소, 규칙 등). 없으면 빈 배열' },
  },
  required: ['summary', 'bibleAdditions'],
};

const CONTINUE_LENGTH = { short: '한두 문단(300~600자)', long: '여러 문단(1,500~2,000자)' };
const DRAFT_LENGTH = { short: '2,000~3,000자', medium: '3,000~4,000자', long: '5,000~6,000자' };

/**
 * 기능 정의. kind: 'stream'(글자 단위로 흘려보냄) | 'json'(구조화된 결과)
 * needsWork: 열린 작품의 맥락이 필요한지
 */
export const TASKS = {
  continue: {
    kind: 'stream', effort: 'medium', needsWork: true,
    system: `${BASE}\n\n작가가 쓰던 원고를 커서 위치에서 이어 씁니다.\n- 커서 앞 문장이 끝나지 않았다면 그 문장을 자연스럽게 이어 완성하는 것부터 시작합니다.\n- 이미 쓴 내용을 되풀이하거나 요약하지 않습니다.\n- 커서 뒤에 원고가 있으면 그 내용으로 자연스럽게 넘어가도록, 그 앞까지만 씁니다.\n${PROSE_RULES}`,
    build(p, ctx) {
      const before = strTail(p.before, LIMIT.before * 2);
      const after = str(p.after, LIMIT.after * 2);
      return join(
        contextBlock(ctx),
        `<커서 앞 원고>\n${tailOf(before, LIMIT.before) || '(이 장은 아직 비어 있음)'}\n</커서 앞 원고>`,
        after.trim() && `<커서 뒤 원고>\n${headOf(after, LIMIT.after)}\n</커서 뒤 원고>`,
        `요청: 커서 위치에서 ${CONTINUE_LENGTH[p.length] || CONTINUE_LENGTH.short} 이어 써 주세요.${p.guidance ? `\n작가의 방향 지시: ${str(p.guidance, LIMIT.instruction)}` : ''}`,
      );
    },
  },
  rewrite: {
    kind: 'stream', effort: 'low', needsWork: true,
    system: `${BASE}\n\n작가가 선택한 구절을 지시에 따라 다시 씁니다.\n- 바꿔 쓴 구절만 출력합니다. 앞뒤 원고는 출력하지 않습니다.\n- 앞뒤 문맥과 자연스럽게 이어지게 씁니다.\n- 지시가 없는 한 누가 무엇을 했는지 같은 사건 내용은 바꾸지 않습니다.\n${PROSE_RULES}`,
    build(p, ctx) {
      const selection = str(p.selection, LIMIT.selection);
      if (!selection.trim()) throw new AiError('다시 쓸 부분을 먼저 선택해 주세요.');
      return join(
        contextBlock(ctx),
        `<앞 문맥>\n${tailOf(strTail(p.before, LIMIT.before), 2_000)}\n</앞 문맥>`,
        `<다시 쓸 구절>\n${selection}\n</다시 쓸 구절>`,
        `<뒤 문맥>\n${headOf(str(p.after, LIMIT.after * 2), 1_000)}\n</뒤 문맥>`,
        `지시: ${str(p.instruction, LIMIT.instruction) || '문장을 더 자연스럽고 읽기 좋게 다듬어 주세요.'}`,
      );
    },
  },
  ask: {
    kind: 'stream', effort: 'medium', needsWork: true,
    system: `${BASE}\n\n작가의 질문에 편집자로서 답합니다.\n- 이 작품의 설정과 원고에 근거해 구체적으로 답합니다.\n- 짧은 문단과 목록으로 답하고, 필요하면 예시 문장을 보여 줍니다. 마크다운 제목(#)은 쓰지 않습니다.`,
    build(p, ctx) {
      const q = str(p.question, LIMIT.question).trim();
      if (!q) throw new AiError('질문을 입력해 주세요.');
      return join(
        contextBlock(ctx),
        strTail(p.before, LIMIT.before * 2).trim() && `<현재 원고 (커서 앞 일부)>\n${tailOf(strTail(p.before, LIMIT.before * 2), 6_000)}\n</현재 원고>`,
        str(p.selection, LIMIT.selection).trim() && `<작가가 선택한 부분>\n${str(p.selection, LIMIT.selection)}\n</작가가 선택한 부분>`,
        `질문: ${q}`,
      );
    },
  },
  check: {
    kind: 'json', effort: 'high', needsWork: true, schema: () => CHECK_SCHEMA,
    system: `${BASE}\n\n현재 장 원고를 설정집과 앞 장 메모에 비추어 점검합니다.\n- 확실한 문제만 고릅니다. 취향 차이나 사소한 문체 선호는 넣지 않습니다. 문제가 없으면 빈 목록을 돌려줍니다.\n- quote에는 원고의 해당 부분을 한 글자도 바꾸지 않고 그대로 복사합니다.`,
    build(p, ctx) {
      const text = str(p.text, LIMIT.whole * 2);
      if (!text.trim()) throw new AiError('점검할 원고가 없습니다.');
      return join(contextBlock(ctx), `<점검할 원고>\n${headOf(text, LIMIT.whole)}\n</점검할 원고>`, '위 원고에서 설정 충돌, 개연성 문제, 시점·시제 흔들림, 눈에 띄는 반복이나 어색한 문장을 찾아 주세요.');
    },
  },
  summarize: {
    kind: 'json', effort: 'low', needsWork: true, schema: () => SUMMARY_SCHEMA,
    system: `${BASE}\n\n현재 장을 다음 장 집필에 참고할 수 있게 요약하고, 설정집에 추가할 만한 새 사실을 뽑습니다. 이미 설정집에 있는 내용은 뽑지 않습니다.`,
    build(p, ctx) {
      const text = str(p.text, LIMIT.whole * 2);
      if (!text.trim()) throw new AiError('요약할 원고가 없습니다.');
      return join(contextBlock(ctx), `<요약할 원고>\n${headOf(text, LIMIT.whole)}\n</요약할 원고>`);
    },
  },
  draft: {
    kind: 'stream', effort: 'medium', needsWork: true,
    system: `${BASE}\n\n작품 설계와 장 메모에 따라 이 장의 초안을 씁니다.\n- 설명보다 장면과 대사로 보여 줍니다.\n- 앞 장의 흐름을 이어받고, 장 메모에 없는 다음 장의 사건을 미리 끌어오지 않습니다.\n${PROSE_RULES}`,
    async build(p, ctx, dir) {
      if (!ctx.chapter) throw new AiError('초안을 쓸 장을 먼저 선택해 주세요.');
      let prevTail = '';
      if (ctx.index > 0) {
        const prev = ctx.work.chapters[ctx.index - 1];
        prevTail = tailOf((await readChapter(dir, prev.id)).trim(), LIMIT.prevTail);
      }
      const existing = strTail(p.before, LIMIT.before * 2).trim();
      return join(
        contextBlock(ctx, { includeLater: true }), // 앞 장 메모 + 이 장 + 뒤 장 메모 = 전체 장 구성

        prevTail && `<앞 장의 끝부분>\n${prevTail}\n</앞 장의 끝부분>`,
        existing && `<이 장에 이미 쓴 원고>\n${tailOf(existing, LIMIT.before)}\n</이 장에 이미 쓴 원고>`,
        `요청: ${existing ? '이미 쓴 원고 뒤를 이어 이 장을 끝까지' : '이 장의 초안을'} ${DRAFT_LENGTH[p.length] || DRAFT_LENGTH.medium} 분량으로 써 주세요.${p.finale === true ? ' 마지막 장이므로 이야기를 완결해 주세요.' : p.finale === false && ctx.index === ctx.work.chapters.length - 1 ? ' 이야기가 앞으로도 이어질 수 있게, 완전히 끝맺지는 말아 주세요.' : ''}${p.guidance ? `\n작가의 방향 지시: ${str(p.guidance, LIMIT.instruction)}` : ''}`,
      );
    },
  },
  revise: {
    kind: 'stream', effort: 'medium', needsWork: true,
    system: `${BASE}\n\n작가의 지시에 따라 이 장 전체를 고쳐 씁니다.\n- 지시와 관계없는 부분은 원래 문장과 문단을 최대한 그대로 살립니다.\n- 고친 장 전체를 처음부터 끝까지 출력합니다. 바뀐 부분만 출력하거나 「…」 「(중략)」 같은 생략 표시를 쓰지 않습니다.\n- 뒤 장들의 메모와 어긋나지 않게 고칩니다.\n${PROSE_RULES}`,
    build(p, ctx) {
      if (!ctx.chapter) throw new AiError('고쳐 쓸 장을 먼저 선택해 주세요.');
      const text = str(p.text, LIMIT.revise + 1);
      if (!text.trim()) throw new AiError('고쳐 쓸 원고가 없습니다. 「이 장 초안」으로 먼저 초안을 받아 보세요.');
      if (text.length > LIMIT.revise) throw new AiError(`장 전체 고치기는 ${LIMIT.revise.toLocaleString('ko-KR')}자까지 됩니다. 고칠 부분을 선택해 「선택 부분 고치기」를 쓰세요.`);
      const instruction = str(p.instruction, LIMIT.instruction).trim();
      if (!instruction) throw new AiError('어떻게 고칠지 적어 주세요. 예) 결말을 반전으로 바꿔 줘');
      return join(contextBlock(ctx, { includeLater: true }), `<고칠 장 원고>\n${text}\n</고칠 장 원고>`, `지시: ${instruction}`);
    },
  },
  plan: {
    kind: 'json', effort: 'high', needsWork: false,
    schema: (p) => OUTLINE_SCHEMA(chapterCount(p)),
    system: `${BASE}\n\n작가가 준 설정으로 완결성 있는 소설의 설계도를 만듭니다.\n- 작가가 정한 주인공 이름과 핵심 설정은 반드시 그대로 지킵니다.\n- 장 요약마다 그 장의 구체적인 사건, 인물의 감정 변화, 다음 장으로 넘어가게 하는 끝맺음을 담습니다.\n- 마지막 장에서 중심 갈등이 해소되도록 설계합니다.`,
    build(p) {
      const protagonist = str(p.protagonist, 40).trim();
      const synopsis = str(p.synopsis, 3000).trim();
      if (!protagonist) throw new AiError('주인공 이름을 입력해 주세요.');
      if (!synopsis) throw new AiError('줄거리나 아이디어를 입력해 주세요.');
      const n = chapterCount(p);
      return `다음 설정으로 ${n}장짜리 소설의 설계도를 만들어 주세요. 장은 정확히 ${n}개입니다.

<설정>
${str(p.title, 100).trim() ? `원하는 제목: ${str(p.title, 100).trim()}\n` : ''}주인공 이름: ${protagonist}
장르: ${str(p.genre, 40).trim() || '자유'}
배경: ${str(p.setting, 300).trim() || '자유'}
분위기·문체: ${str(p.tone, 120).trim() || '자유'}
줄거리 아이디어:
${synopsis}
</설정>`;
    },
  },
};

function chapterCount(p) {
  const n = Number(p?.chapters);
  return [3, 5, 8, 12].includes(n) ? n : 5;
}

/**
 * 기능 하나를 실행한다.
 * @param {string} name TASKS의 키
 * @param {object} params 화면이 보낸 값
 * @param {{dir?:string, chapterId?:string, model?:string, signal?:AbortSignal, emit:(ev:object)=>void}} opts
 * @returns {Promise<{text?:string, data?:any, costUsd?:number}>}
 */
export async function runTask(name, params, { dir, chapterId, model, signal, emit }) {
  const task = Object.hasOwn(TASKS, name) ? TASKS[name] : null;
  if (!task) throw new AiError('알 수 없는 기능입니다.');
  const ctx = task.needsWork ? await loadContext(dir, chapterId) : null;
  if (task.needsWork && !ctx) throw new AiError('작품을 먼저 열어 주세요.');
  const prompt = await task.build(params || {}, ctx, dir);
  const opts = { system: task.system, model: model || undefined, effort: task.effort, signal };
  if (task.kind === 'json') {
    const r = await runJson(prompt, { ...opts, schema: task.schema(params) });
    return { data: r.structured, costUsd: r.costUsd };
  }
  const r = await runStream(prompt, {
    ...opts,
    onText: (text) => emit({ type: 'delta', text }),
    onReset: () => emit({ type: 'reset' }),
    onRateLimit: (info) => emit({ type: 'rate_limit', info }),
  });
  return { text: r.text, costUsd: r.costUsd };
}

/** plan 결과로 새 작품의 초기값(설정집·장 목록)을 만든다. */
export function workFromOutline(outline, params = {}) {
  const chars = (outline.characters || []).map((c) => `## ${c.name}${c.role ? ` (${c.role})` : ''}\n${c.description || ''}`).join('\n\n');
  const bible = [
    '# 등장인물', chars || '(아직 없음)',
    '# 배경', outline.setting || str(params.setting, 300) || '(아직 없음)',
    '# 문체', str(params.tone, 120) || '(자유)',
    '# 처음 아이디어', str(params.synopsis, 3000),
  ].join('\n\n');
  return {
    title: outline.title,
    logline: outline.logline,
    genre: str(params.genre, 40),
    tone: str(params.tone, 120),
    bible: `${bible}\n`,
    chapters: (outline.chapters || []).map((c) => ({ title: c.title, note: c.summary })),
  };
}
