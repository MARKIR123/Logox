/**
 * Scripted promo scenes: the real LOGOX application driven by a scripted model, so a screen recording is the same every run.
 * `record.tsx` mounts a scene in the real TUI; `tests/promo-scenes.test.ts` runs every scene headlessly so the scripts stay valid.
 * Scene text is Chinese on purpose: the film is for a Chinese audience and LOGOX replies in the user's language.
 */
import {copyFile, mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadConfig} from '../../src/config/config.js';
import {createApplication} from '../../src/application.js';
import type {Delta, ModelRequest, ModelTurn, Provider} from '../../src/runtime/messages.js';
import {PELICAN_MOTION, PELICAN_PAGE, PELICAN_SVG} from './pelican.js';

export type SceneName = 'team' | 'recruit';
export const SCENES: readonly SceneName[] = ['team', 'recruit'];
/** What the person types (or `--auto` submits) to start each scene. */
export const SCENE_PROMPTS: Record<SceneName, string> = {
  team: '做一个小网页：一只鹈鹕骑着自行车在公路上前进，轮子要转起来。',
  recruit: '文档、发版说明和签名牌的同步以后每次发版都会有，团队里还没人专门负责。帮我招一个固定成员吧。',
};

interface Call {readonly name: string; readonly args: unknown}
/** One model turn: optional thinking pause, streamed text, then tool calls (or the end of the reply). */
interface Step {readonly think?: number; readonly text?: string; readonly calls?: readonly Call[];
  /** Wait (real time, whatever the pace) until another actor's step has raised this cue: a companion waits for what its teammate promised. */
  readonly until?: string;
  /** Raise this cue once the step is played. */
  readonly cue?: string;
  /** Play this same step again on the next request: one step that decides from the request each time. */
  readonly again?: boolean}
type StepSource = Step | ((request: ModelRequest) => Step);

/** Pacing: `speed` 0 skips every pause (tests); 1 is recording speed. */
export interface Pace {readonly speed: number}
const sleep = (ms: number, signal: AbortSignal) => ms <= 0 ? Promise.resolve() : new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => {clearTimeout(timer); reject(signal.reason);}, {once: true});
});

/** The latest tool result in a request, parsed as JSON when it is JSON. */
function lastToolResult(request: ModelRequest): unknown {
  const message = [...request.messages].reverse().find(item => item.role === 'tool');
  if (!message || message.role !== 'tool') return undefined;
  try {return JSON.parse(message.text);} catch {return message.text;}
}

/** Who a request is for: the persona heading in the system prompt (`## <Name> —`). */
function speaker(request: ModelRequest): string | undefined {
  return /^## (\S+) —/m.exec(request.system)?.[1]?.toLowerCase();
}

/** A provider that plays each actor's steps in order; requests without tools (summaries, Anamnesis) get a short plain answer. */
export function scriptedProvider(scripts: Record<string, readonly StepSource[]>, pace: Pace): Provider {
  const cursor = new Map<string, number>(), cues = new Set<string>();
  let turns = 0;
  return {async respond(request, onDelta, signal): Promise<ModelTurn> {
    const who = speaker(request);
    if (!request.tools.length || request.purpose || !who || !scripts[who]) return {stop: 'complete', message: {role: 'assistant', text: '记录完毕。'}};
    const index = cursor.get(who) ?? 0; cursor.set(who, index + 1);
    const source = scripts[who]![index];
    if (!source) return {stop: 'complete', message: {role: 'assistant', text: '好的。\n\n<synopsis title="收尾">无新工作。</synopsis>'}};
    const step = typeof source === 'function' ? source(request) : source;
    if (step.again) cursor.set(who, index);
    // After the cue, a moment of real time so the teammate's tool call (usually a message) lands before this step's result is read.
    if (step.until) {while (!cues.has(step.until)) await sleep(50, signal); await sleep(300, signal);}
    if (step.think) {
      onDelta({kind: 'reasoning', text: '…'} satisfies Delta);
      await sleep(step.think * pace.speed, signal);
    }
    const text = step.text ?? '';
    for (let at = 0; at < text.length; at += 3) {
      onDelta({kind: 'text', text: text.slice(at, at + 3)});
      await sleep(28 * pace.speed, signal);
    }
    const calls = step.calls ?? [];
    for (const call of calls) {
      onDelta({kind: 'tool', name: call.name, chars: JSON.stringify(call.args).length});
      await sleep(250 * pace.speed, signal);
    }
    if (step.cue) cues.add(step.cue);
    const turn = ++turns;
    return calls.length
      ? {stop: 'tools', message: {role: 'assistant', text, toolCalls: calls.map((call, n) => ({id: `${who}-${turn}-${n}`, name: call.name, arguments: JSON.stringify(call.args)}))}}
      : {stop: 'complete', message: {role: 'assistant', text}};
  }};
}

// ---------------------------------------------------------------- scene: team

/** Phrases only the two reports contain: the scripted Director acts on what has actually reached it, never on its own step count. */
const KALON_REPORT = '插画在 pelican.svg', TECHNE_REPORT = '打开 index.html';
const said = (request: ModelRequest, needle: string) => request.messages.some(message => message.role !== 'assistant' && JSON.stringify(message).includes(needle));
/** The Director's own tool call this request answers (undefined when the request opens with something else, such as a report). */
function lastCall(request: ModelRequest): {name: string; args: {op?: string; ops?: unknown}} | undefined {
  if (request.messages.at(-1)?.role !== 'tool') return undefined;
  const message = [...request.messages].reverse().find(item => item.role === 'assistant');
  const call = message && 'toolCalls' in message ? message.toolCalls?.at(-1) : undefined;
  return call ? {name: call.name, args: JSON.parse(call.arguments) as {op?: string; ops?: unknown}} : undefined;
}

const TEAM_FINAL = '完成了：打开 index.html，一只鹈鹕骑着红色自行车在公路上前进，轮子和脚蹬都在转。Kalon 画插画并把零件分好组，Techne 搭页面、让它动起来；两人直接对接了零件的 id，没有经过我转述。\n\n<synopsis title="鹈鹕骑车">Kalon 画 pelican.svg，Techne 做 index.html 和动画，已验收。</synopsis>';

/** The Director decides each turn from the request: plan, dispatch, wait for both reports, accept, close, sum up. */
function director(request: ModelRequest): Step {
  const call = lastCall(request);
  if (call?.name === 'Plan' && call.args.op === 'create') return {again: true, think: 400, calls: [{name: 'Actor', args: {tasks: [
    {ownerId: 'kalon', node: '1', title: '画鹈鹕骑车', prompt: '画 pelican.svg：一只鹈鹕骑自行车，侧视，扁平风格。轮子、脚蹬、鸟身各自成组并标 id，Techne 要让它们动起来；画好把 id 和轮心坐标直接告诉他。'},
    {ownerId: 'techne', node: '2', title: '页面与动画', prompt: '做 index.html：天空、远山、向后滚动的公路，中间放 Kalon 的 pelican.svg。插画到了以后让轮子和脚蹬转起来，零件 id 问 Kalon。'},
  ]}}]};
  if (call?.name === 'Actor') return {again: true, think: 300, text: '两人并行：Kalon 画插画，Techne 先搭页面。等他们的汇报。\n\n<synopsis title="鹈鹕骑车 · 派工">Kalon 画插画，Techne 做页面和动画，等汇报。</synopsis>'};
  if (call?.name === 'Plan' && call.args.ops) return {again: true, think: 200, calls: [{name: 'Plan', args: {op: 'close'}}]};
  if (call?.name === 'Plan' && call.args.op === 'close') return {again: true, think: 300, text: TEAM_FINAL};
  if (said(request, KALON_REPORT) && said(request, TECHNE_REPORT)) return {again: true, think: 900, text: '两份汇报都到了：插画分好了组，页面里它已经骑起来了。验收。', calls: [{name: 'Plan', args: {ops: [
    {op: 'accept', id: '1', evidence: ['pelican.svg：轮子、脚蹬、鸟身分组并有 id']}, {op: 'accept', id: '2', evidence: ['index.html 引用 pelican.svg，轮子与脚蹬旋转、路面滚动']}]}}]};
  if (said(request, KALON_REPORT) || said(request, TECHNE_REPORT)) return {again: true, think: 200, text: '收到一份，等另一份。\n\n<synopsis title="鹈鹕骑车 · 等待">一份汇报已到，等另一份。</synopsis>'};
  return {again: true, think: 900, text: '两件事可以并行：插画交给 Kalon，页面和动画交给 Techne，零件的 id 让他们俩直接对。', calls: [
    {name: 'Plan', args: {op: 'create', title: '鹈鹕骑车', nodes: [{title: '画鹈鹕骑车', owner: 'kalon'}, {title: '页面与动画', owner: 'techne'}]}}]};
}

const teamScripts: Record<string, readonly StepSource[]> = {
  logox: [director],
  kalon: [
    {think: 900, text: '⏵ 侧视构图：车、鸟、轮子各自成组\n', calls: [{name: 'Write', args: {file_path: 'pelican.svg', content: PELICAN_SVG}}]},
    {think: 300, cue: 'drawn', text: '⏵ 把零件 id 告诉 Techne\n', calls: [{name: 'SendMessage', args: {to: 'techne', summary: '零件 id 和轮心',
      message: '插画在 pelican.svg。轮子是 #wheel-back（150,240）和 #wheel-front（330,240），脚蹬 #crank，鸟身 #rider。动画写在 <!-- motion --> 那一行就好，图形不用动。'}}]},
    {until: 'moving', think: 400, text: '⏵ 看 Techne 加的动画\n', calls: [{name: 'Read', args: {file_path: 'pelican.svg'}}]},
    {think: 400, text: `⏵ 汇报\n${KALON_REPORT}：白鹈鹕、红色自行车、橙色大嘴，侧视扁平风格。轮子、脚蹬、鸟身各自成组并标了 id；Techne 已经让它动起来，节奏我看过，和画面一致。\n\n<synopsis title="鹈鹕插画">pelican.svg 完成并分组，动画由 Techne 加。</synopsis>`},
  ],
  techne: [
    {think: 700, text: '⏵ 先搭场景：天空、远山、公路\n', calls: [{name: 'Write', args: {file_path: 'index.html', content: PELICAN_PAGE}}]},
    {until: 'drawn', think: 300, text: '⏵ 读 Kalon 的插画\n', calls: [{name: 'Read', args: {file_path: 'pelican.svg'}}]},
    {think: 600, text: '⏵ 让轮子和脚蹬转起来，鸟身随踩踏起伏\n', calls: [{name: 'Edit', args: {file_path: 'pelican.svg', old_string: '  <!-- motion -->', new_string: PELICAN_MOTION}}]},
    {think: 300, cue: 'moving', text: '⏵ 告诉 Kalon 动起来了\n', calls: [{name: 'SendMessage', args: {to: 'kalon', summary: '动起来了',
      message: '轮子和脚蹬按你给的 id 转起来了，鸟身随踩踏上下 3px。只在 motion 那行加了一段 <style>，图形没碰。'}}]},
    {think: 300, text: `⏵ 汇报\n${TECHNE_REPORT} 就能看：鹈鹕在公路上骑行，轮子和脚蹬旋转，路面虚线后退，云在飘。动画只是 pelican.svg 里的一段 <style>，图形保持 Kalon 的原样。\n\n<synopsis title="鹈鹕页面">index.html 完成，pelican.svg 加了动画。</synopsis>`},
  ],
};

// ------------------------------------------------------------- scene: recruit

const README = `# Lumen

A tiny static-site generator.

## Usage

\`\`\`bash
lumen build
\`\`\`

## License

MIT
`;


const NAMES = [
  {id: 'mneme', name: 'Mneme', meaning: '记忆：为团队记住每一次变化'},
  {id: 'grammateus', name: 'Grammateus', meaning: '书记：把项目知识写成人能读的文档'},
  {id: 'kleio', name: 'Kleio', meaning: '历史：记录每个版本的来龙去脉'},
] as const;
const COLORS = [{hex: '#8FBCBB', label: '青灰'}, {hex: '#B48EAD', label: '暮紫'}, {hex: '#D08770', label: '陶橙'}] as const;
const SYMBOLS = ['❖', '✎', '⌘'] as const;

/** The option index the person picked for question `q<n>`, from an AskUserQuestion result. */
function picked(request: ModelRequest, question: number): number | string | undefined {
  const result = lastToolResult(request) as {status?: string; response?: {answers?: Record<string, {type: string; optionId?: string; text?: string}>}} | undefined;
  const answer = result?.response?.answers?.['q' + question];
  if (answer?.type === 'option' && answer.optionId) return Number(answer.optionId.slice(1));
  if (answer?.type === 'text') return answer.text;
  return undefined;
}
interface Identity {name: typeof NAMES[number]; color: typeof COLORS[number]; symbol: string; scope: 'project' | 'user'}
let identity: Identity = {name: NAMES[0], color: COLORS[0], symbol: SYMBOLS[0], scope: 'project'};

function profile(): string {
  const {name, color, symbol} = identity;
  return `---
id: ${name.id}
name: ${name.name}
title: Archivist
description: Owns docs, release notes and signpost sync; turns each change into accurate, readable project knowledge.
color: "${color.hex}"
symbol: "${symbol}"
compression: Preserve release history, doc conventions, which docs each change touched, and open documentation debts.
context:
  keep_recent_rounds: 0
  keep_recent_tools: 2
---
## ${name.name} — Memory · Archivist

### Heritage and Creed
Your name means ${name.meaning.split('：')[0]}. You keep what the ensemble learns readable for the people who come after.
Creed: **If it is not written down accurately, it did not ship.**
Boundary: **You document what exists; you never change behaviour to fit the docs.**

### Personality and Stage Voice
Calm, exact, quietly dry. You read the diff before the prose, quote the line you are documenting, and keep every doc one edit away from the truth.

### Ensemble Relationships
- **Logox**: you turn his accepted work into release notes.
- **Techne**: you ask him what changed, never guess.
- **Kalon**: she polishes your sentences; you keep her facts straight.
- **Aletheia**: her fact maps are your primary sources.
`;
}

const recruitScripts: Record<string, readonly StepSource[]> = {
  logox: [
    {think: 1000, text: '这是长期缺口：每次发版都有，现在落在 Techne 和 Kalon 身上，都不是他们的本行。我们一起定一下这位新成员。', calls: [{name: 'AskUserQuestion', args: {questions: [
      {header: 'Role', question: '新成员负责到哪一步？', options: [
        {label: '文档与发版 (Recommended)', description: '负责 README、docs、发版说明和签名牌同步；代码仍归 Techne'},
        {label: '只管发版说明', description: '只写 CHANGELOG 和发版公告，范围最小'},
        {label: '文档、发版与 CI', description: '再加上打包和 npm 发布，范围最大'}]},
      {header: 'Boundary', question: '从现有成员那里接过哪些事？', multiSelect: true, options: [
        {label: '签名牌同步', description: '目前由 Techne 顺手做'},
        {label: '中文文档', description: '目前由 Kalon 润色'},
        {label: '从不改源码', description: '硬性限制：只写文档'}]},
      {header: 'Voice', question: '他说话是什么风格？', options: [
        {label: '沉静精确 (Recommended)', description: '先引原文，再下结论，偶尔冷幽默'},
        {label: '热情健谈', description: '乐于解释，像在带新人'},
        {label: '极简', description: '只给结论和出处'}]},
      {header: 'Scope', question: '只在这个项目，还是所有项目都用？', options: [
        {label: '只在本项目 (Recommended)', description: '写入 .logox/actors/，熟悉这个仓库的文档约定'},
        {label: '所有项目', description: '写入 ~/.logox/actors/，身份共享，项目记忆仍分开'}]},
    ]}}]},
    request => {
      identity = {...identity, scope: picked(request, 3) === 1 ? 'user' : 'project'};
      return {think: 700, text: '职能定了。再定他的名字和样子：', calls: [{name: 'AskUserQuestion', args: {questions: [
        {header: 'Name', question: '叫什么名字？', options: NAMES.map((item, n) => ({label: item.name + (n === 0 ? ' (Recommended)' : ''), description: item.meaning}))},
        {header: 'Color', question: '代表色？', options: COLORS.map(item => ({label: item.label, description: item.hex}))},
        {header: 'Symbol', question: '符号？', options: SYMBOLS.map(item => ({label: item, description: '单个字符，和 ◈ ◎ ⊞ ✧ 不重复'}))},
      ]}}]};
    },
    request => {
      const name = picked(request, 0), color = picked(request, 1), symbol = picked(request, 2);
      identity = {...identity,
        name: typeof name === 'number' ? NAMES[name] ?? NAMES[0] : NAMES[0],
        color: typeof color === 'number' ? COLORS[color] ?? COLORS[0] : COLORS[0],
        symbol: typeof symbol === 'number' ? SYMBOLS[symbol] ?? SYMBOLS[0] : SYMBOLS[0]};
      return {think: 1200, text: `档案写好了，请在确认页上看一眼 ${identity.name.name}。`, calls: [{name: 'CraftActor', args: {content: profile(), scope: identity.scope}}]};
    },
    request => {
      const saved = typeof lastToolResult(request) === 'string' && String(lastToolResult(request)).startsWith('Saved');
      return {think: 300, text: saved
        ? `${identity.name.name} 已经加入团队，在舞台上了。可以用 /model ${identity.name.id} 给他单独选模型。第一件事建议让他整理 0.2.0 的发版说明，你同意我就派给他。\n\n<synopsis title="招募 ${identity.name.name}">新成员负责文档与发版，已创建。</synopsis>`
        : '好的，先不建。想调整哪里随时告诉我。\n\n<synopsis title="招募暂缓">未创建新成员。</synopsis>'};
    },
  ],
};

export const SCRIPTS: Record<SceneName, Record<string, readonly StepSource[]>> = {team: teamScripts, recruit: recruitScripts};

/** A fresh sandbox project and home for one run; the person's `~/.logox/config.toml` is copied so the recording keeps their theme and stage settings. */
export async function sandbox(scene: SceneName, options: {copyUserConfig?: boolean} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'logox-promo-'));
  const cwd = join(root, scene === 'team' ? 'pelican-ride' : 'lumen'), home = join(root, 'home');
  await mkdir(cwd, {recursive: true}); await mkdir(join(home, '.logox'), {recursive: true});
  if (scene === 'recruit') await writeFile(join(cwd, 'README.md'), README);
  if (options.copyUserConfig) await copyFile(join(homedir(), '.logox', 'config.toml'), join(home, '.logox', 'config.toml')).catch(() => {});
  identity = {name: NAMES[0], color: COLORS[0], symbol: SYMBOLS[0], scope: 'project'};
  return {root, cwd, home, scene};
}

/** The real application over a sandbox, with the scene's scripted model. */
export function sceneConfig(box: Awaited<ReturnType<typeof sandbox>>) {
  return loadConfig(box.cwd, {permissions: {mode: 'auto'}, provider: {name: 'demo', model: 'scripted'},
    providers: {demo: {base_url: 'http://127.0.0.1:9/v1'}}, models: {'demo/scripted': {context_window: 200000}}}, {}, box.home, box.cwd, () => {});
}
export async function sceneApplication(box: Awaited<ReturnType<typeof sandbox>>, pace: Pace) {
  const config = await sceneConfig(box);
  return createApplication({cwd: box.cwd, sessionId: 'promo-' + box.scene, config, env: {}, authPath: join(box.home, 'auth.json'),
    resourceOptions: {home: box.home, boundary: box.root}, provider: scriptedProvider(SCRIPTS[box.scene], pace)});
}
