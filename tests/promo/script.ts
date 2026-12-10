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

export type SceneName = 'team' | 'recruit';
export const SCENES: readonly SceneName[] = ['team', 'recruit'];
/** What the person types (or `--auto` submits) to start each scene. */
export const SCENE_PROMPTS: Record<SceneName, string> = {
  team: '准备对外宣传了：给 README 加一节常见问题，同时把 /help 的说明文案润色一下。',
  recruit: '文档、发版说明和签名牌的同步以后每次发版都会有，团队里还没人专门负责。帮我招一个固定成员吧。',
};

interface Call {readonly name: string; readonly args: unknown}
/** One model turn: optional thinking pause, streamed text, then tool calls (or the end of the reply). */
interface Step {readonly think?: number; readonly text?: string; readonly calls?: readonly Call[];
  /** Real milliseconds to wait whatever the pace: lets runtime bookkeeping settle (a companion's activity is still "running" for a moment after its report reaches the Director). */
  readonly hold?: number;
  /** Play this same step again on the next request (a retry the runtime asked for). */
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
  const cursor = new Map<string, number>();
  return {async respond(request, onDelta, signal): Promise<ModelTurn> {
    const who = speaker(request);
    if (!request.tools.length || request.purpose || !who || !scripts[who]) return {stop: 'complete', message: {role: 'assistant', text: '记录完毕。'}};
    const index = cursor.get(who) ?? 0; cursor.set(who, index + 1);
    const source = scripts[who]![index];
    if (!source) return {stop: 'complete', message: {role: 'assistant', text: '好的。\n\n<synopsis title="收尾">无新工作。</synopsis>'}};
    const step = typeof source === 'function' ? source(request) : source;
    if (step.again) cursor.set(who, index);
    if (step.hold) await sleep(step.hold, signal);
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
    return calls.length
      ? {stop: 'tools', message: {role: 'assistant', text, toolCalls: calls.map((call, n) => ({id: `${who}-${index}-${n}`, name: call.name, arguments: JSON.stringify(call.args)}))}}
      : {stop: 'complete', message: {role: 'assistant', text}};
  }};
}

// ---------------------------------------------------------------- scene: team

const README = `# Lumen

A tiny static-site generator.

## Usage

\`\`\`bash
lumen build
\`\`\`

## License

MIT
`;
const HELP = `export const HELP = [
  'lumen build   build site',
  'lumen serve   serve site',
  'lumen clean   remove output',
].join('\\n');
`;
const FAQ = `## FAQ

**Where does the output go?** Into \`dist/\`; \`lumen clean\` removes it.

**Can I preview before publishing?** Yes: \`lumen serve\` rebuilds on every save.

## License`;
const HELP_POLISHED = `export const HELP = [
  'lumen build   Build the site into dist/',
  'lumen serve   Preview locally, rebuilding on save',
  'lumen clean   Remove the dist/ folder',
].join('\\n');
`;

const TEAM_FINAL = '完成了：README 新增「FAQ」一节，回答产物位置和本地预览；/help 的三条说明改写得更具体。两处都由各自负责的成员改完并自查过。\n\n<synopsis title="宣传前的文档整理">README 加 FAQ（Techne），/help 文案润色（Kalon），已验收。</synopsis>';

const teamScripts: Record<string, readonly StepSource[]> = {
  logox: [
    {think: 900, text: '两件事互不依赖，可以并行：Techne 写常见问题，Kalon 润色 /help。', calls: [
      {name: 'Plan', args: {op: 'create', title: '宣传前的文档整理', nodes: [
        {title: 'README 常见问题', owner: 'techne'}, {title: '润色 /help 文案', owner: 'kalon'}]}},
    ]},
    {think: 400, calls: [{name: 'Actor', args: {tasks: [
      {ownerId: 'techne', node: '1', title: 'README 常见问题', prompt: '给 README.md 在 License 之前加一节 FAQ，回答两个新用户最常问的问题：输出在哪、能否本地预览。只改 README。'},
      {ownerId: 'kalon', node: '2', title: '润色 /help 文案', prompt: '把 src/help.ts 里三条命令说明改得更清楚：说明产物位置和预览方式，语气简洁。只改这个文件。'},
    ]}}]},
    {think: 900, text: '两份汇报都到了，验收。', calls: [{name: 'Plan', args: {ops: [{op: 'accept', id: '1', evidence: ['README.md 新增 FAQ，Techne 已复读确认']}, {op: 'accept', id: '2', evidence: ['src/help.ts 三条说明已改写']}]}}]},
    {hold: 600, think: 200, calls: [{name: 'Plan', args: {op: 'close'}}]},
    // A companion's activity can read "running" for a moment after its report arrives; the close is refused then, so wait and close again.
    request => String(lastToolResult(request)).includes('cannot close') ? {hold: 600, again: true, calls: [{name: 'Plan', args: {op: 'close'}}]} : {think: 300, text: TEAM_FINAL},

  ],
  techne: [
    {think: 600, text: '⏵ 读 README 的结构\n', calls: [{name: 'Read', args: {file_path: 'README.md'}}]},
    {think: 700, text: '⏵ 在 License 之前加 FAQ\n', calls: [{name: 'Edit', args: {file_path: 'README.md', old_string: '## License', new_string: FAQ}}]},
    {think: 300, text: '⏵ 告诉 Kalon 新段落的位置\n', calls: [{name: 'SendMessage', args: {to: 'kalon', message: 'README 新加了 FAQ 一节（在 License 之前），措辞你顺手看一眼。', summary: 'FAQ 已加'}}]},
    {think: 300, text: '⏵ 汇报\nREADME.md 在 License 前新增 FAQ，两问两答：产物在 dist/、lumen serve 可本地预览。已重新读取文件确认格式。\n\n<synopsis title="README FAQ">新增 FAQ 一节。</synopsis>'},
  ],
  kalon: [
    {think: 700, text: '⏵ 读 /help 的现有文案\n', calls: [{name: 'Read', args: {file_path: 'src/help.ts'}}]},
    {think: 900, text: '⏵ 让每条说明讲清结果\n', calls: [{name: 'Edit', args: {file_path: 'src/help.ts', old_string: HELP, new_string: HELP_POLISHED}}]},
    {think: 300, text: '⏵ 回复 Techne\n', calls: [{name: 'SendMessage', args: {to: 'techne', message: 'FAQ 读起来很顺。和 /help 一样都写成「结果在哪、怎么预览」，两边口径一致了。', summary: 'FAQ 措辞 OK'}}]},
    {think: 300, text: '⏵ 汇报\nsrc/help.ts 三条说明改为结果导向：产物位置、预览方式、清理范围；对齐了列宽。\n\n<synopsis title="/help 文案">三条说明改写。</synopsis>'},
  ],
};

// ------------------------------------------------------------- scene: recruit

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
  const cwd = join(root, 'lumen'), home = join(root, 'home');
  await mkdir(join(cwd, 'src'), {recursive: true}); await mkdir(join(home, '.logox'), {recursive: true});
  await writeFile(join(cwd, 'README.md'), README); await writeFile(join(cwd, 'src', 'help.ts'), HELP);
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
