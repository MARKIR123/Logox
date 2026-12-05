import test from 'node:test';
import assert from 'node:assert/strict';
import {
  composeBaseSystemPrompt,
  SHARED_EXECUTION_RULES,
  ROUND_SYNOPSIS_CONTRACT,
  collaborationFor,
} from '../src/prompts/index.js';
import {readFileSync} from 'node:fs';
import {ACTOR_DESCRIPTION, BRIEF_CHECK_SYSTEM_PROMPT} from '../src/tools/orchestration/ActorTool/prompt.js';
import {PLAN_DESCRIPTION} from '../src/tools/coordination/PlanTool/prompt.js';
import {SHELL_DESCRIPTION} from '../src/tools/ShellTool/prompt.js';
import {createRuntimeContextMessage} from '../src/runtime/context-updates.js';
import {EMPTY_REPLY_REMINDER} from '../src/prompts/runtime/recovery.js';

test('提示词工程：基础系统提示词按静态切片分层组装，核心准则在最前，定制人设追加在后', () => {
  const result = composeBaseSystemPrompt({
    cwd: '/workspace/project',
    ownerId: 'techne',
    builtinPrompt: '你是 Techne，工匠。信条：与其思考，不如实践。',
    customPrompt: '【特别约束】单文件输出，不使用构建工具。',
    rulesContext: '【项目规则】遵循 AGENTS.md。',
    includeSummary: true,
  });

  // 1. 结构化切片数组正确导出
  assert.ok(result.sections.length >= 4);
  const names = result.sections.map(s => s.name);
  assert.deepEqual(names, ['persona', 'shared_execution', 'round_memory', 'collaboration', 'guidelines', 'environment']);

  // 2. 文本拼接严格遵循前缀顺序
  assert.ok(result.system.includes('与其思考，不如实践'));
  assert.ok(result.system.includes('## Custom Persona Extension'));
  assert.ok(result.system.includes('【特别约束】单文件输出'));
  assert.ok(result.system.includes('Working directory: /workspace/project'));
  assert.ok(result.system.includes(SHARED_EXECUTION_RULES));
  assert.ok(result.system.includes(collaborationFor('techne')));
  assert.ok(result.system.includes('【项目规则】遵循 AGENTS.md。'));

  // 验证基础人设索引 < 定制人设索引 < 工作目录
  const baseIdx = result.system.indexOf('与其思考，不如实践');
  const customIdx = result.system.indexOf('【特别约束】');
  const cwdIdx = result.system.indexOf('Working directory: /workspace/project');
  assert.ok(baseIdx < customIdx);
  assert.ok(customIdx < cwdIdx);
});

test('协作协议单一来源：角色人设不重复工具名与协作流程', () => {
  for (const id of ['aletheia', 'techne', 'kalon']) {
    const persona = readFileSync(new URL('../src/actors/profiles/' + id + '/persona.md', import.meta.url), 'utf8');
    assert.doesNotMatch(persona, /request_assist|approve_assist|send_message|SendMessage|borrow_skill/i, id);
  }
  const base = composeBaseSystemPrompt({cwd: '/workspace', ownerId: 'techne', builtinPrompt: 'Techne', includeSummary: false});
  assert.equal(base.system.split(collaborationFor('techne')).length - 1, 1);
});

test('提示词工程：纯自定义角色在无内置底座时直接使用自身人设，空人设报错', () => {
  const result = composeBaseSystemPrompt({
    cwd: '/workspace',
    ownerId: 'custom-scout',
    customPrompt: '你是独立侦察兵。',
  });
  assert.ok(result.system.includes('你是独立侦察兵。'));
  assert.ok(!result.system.includes('## Custom Persona Extension'));

  assert.throws(() => {
    composeBaseSystemPrompt({cwd: '/workspace', ownerId: 'ghost'});
  }, /Actor has no valid persona: ghost/);
});

test('runtime facts remain typed messages rather than rewriting the system prompt', () => {
  const base = composeBaseSystemPrompt({cwd: '/workspace', ownerId: 'techne', builtinPrompt: 'Techne'});
  const recovery = createRuntimeContextMessage('reminder', 'Continue from preserved evidence.');
  assert.equal(recovery.role, 'context');
  assert.equal(recovery.kind, 'reminder');
  assert.ok(!base.system.includes(recovery.text));
  assert.ok(!base.system.includes('does not support image input'));
});

const profile = (id: string, file: string) => readFileSync(new URL('../src/actors/profiles/' + id + '/' + file, import.meta.url), 'utf8');

test('the status line is unambiguously the first line of each reply; personas never put the flourish on line one', () => {
  assert.match(SHARED_EXECUTION_RULES, /begin your reply with one line[\s\S]*before anything else/);
  assert.equal(SHARED_EXECUTION_RULES.split('begin your reply with one line').length - 1, 1);
  assert.match(SHARED_EXECUTION_RULES, /It is rare, under six words and physical only[\s\S]*inline after the first sentence of a conversational reply, and never in work turns, task reports or tool payloads/);
  assert.match(SHARED_EXECUTION_RULES, /Plain voice: no filler openers or closers[\s\S]*no mechanical First\/Second\/Finally scaffolding/);
  for (const id of ['logox', 'techne', 'kalon', 'aletheia']) {
    const persona = profile(id, 'persona.md');
    assert.match(persona, /Micro-Actions/, id);
    assert.doesNotMatch(persona, /Default Blank|under six words|never as the first line/, id + ': shared desk-action limits live in the charter');
    assert.doesNotMatch(persona, /["“]（/, id + ': examples must not open with the flourish');
  }
});

test('brief, scope and ownership rules live in the lowest layer that can enforce them', () => {
  assert.match(SHARED_EXECUTION_RULES, /State no figure \(frame rate, timing, size, count\) you did not measure/);
  const companion = collaborationFor('techne');
  assert.match(companion, /Do what the assignment asks and nothing more/);
  assert.match(companion, /outside your `You own` list only after telling their owner/);
  assert.doesNotMatch(collaborationFor('logox'), /Do what the assignment asks/);
  const director = profile('logox', 'collaboration.md');
  for (const needle of ['Split by artifact', 'no file-count or build-attempt quotas', 'Add no features the user did not ask for', 'Accept on the record', 'runtime record']) {
    assert.ok(director.includes(needle), needle);
  }
  assert.match(profile('techne', 'execution.md'), /Edit, Never Rewrite/);
  assert.match(profile('aletheia', 'execution.md'), /Behaviour first[\s\S]*Skip what the brief lists as already verified/);
  assert.match(profile('kalon', 'execution.md'), /Artifacts, Not Specs[\s\S]*review the rendered result/);
});

test('status line rule: one line per reply, short, stated once, nothing about phases or history', () => {
  const rule = SHARED_EXECUTION_RULES.slice(SHARED_EXECUTION_RULES.indexOf('## Status line'), SHARED_EXECUTION_RULES.indexOf('## Seeing'));
  assert.ok(rule.includes('The user sees one status line on your card. At the start of each step, begin your reply with one line `⏵ <what you are doing>` (20 words max, before anything else), then continue on the next line, for example `⏵ Fixing the wheel alignment in pelican-bike.html`. One per reply. The runtime shows it on your card and strips it from your text.'), 'the contract text is verbatim');
  assert.doesNotMatch(rule, /phase|two to four|deliverable|earlier stages|history|UpdateTaskProgress|will not see it/);
  assert.ok(rule.length < 450, 'the rule stays short: ' + rule.length);
  assert.equal(rule.split('⏵').length - 1, 2, 'one format mention plus one example');
  assert.doesNotMatch(rule, /Good, one task|Bad, the same/);
  const everywhere = [collaborationFor('logox'), collaborationFor('techne'), ...['logox', 'techne', 'kalon', 'aletheia'].flatMap(id => ['persona.md', 'execution.md', 'collaboration.md'].map(f => profile(id, f)))].join('\n');
  assert.ok(!everywhere.includes('⏵'), 'no other layer restates the stage rule');
});

test('final reports separate unverified checks and known risks; verification is incremental in both layers', () => {
  assert.match(SHARED_EXECUTION_RULES, /say plainly what is verified, what is inferred and what was not run[\s\S]*list the risks you found along the way/);
  assert.match(collaborationFor('techne'), /Verify incrementally: read the evidence a teammate's report provides or what the assignment says is already verified/);
  assert.doesNotMatch(collaborationFor('logox'), /Verify incrementally/);
  assert.match(profile('logox', 'collaboration.md'), /Accept on the record[\s\S]*check yourself only what is genuinely doubtful or unchecked at integration boundaries[\s\S]*say in your answer what you relied on/);
  assert.match(profile('logox', 'collaboration.md'), /Accept on the record[\s\S]*Do not drop a requested user-visible outcome; check each one against the delivered evidence, and state plainly anything that could not be checked rather than claiming it verified\./);
});

test('the empty-reply reminder is one static constant', () => {
  assert.equal(EMPTY_REPLY_REMINDER, 'Your previous reply was empty. Continue the task: call a tool or give your answer.');
});

test('Director sets after for dependent work and accepts reports against the runtime record', () => {
  const director = profile('logox', 'collaboration.md');
  assert.ok(director.includes('The wake already carries the full reports.'));
  assert.ok(director.includes('Read the account against the record'));
  assert.ok(director.includes('you close the round once, with a synopsis, when you accept the reports'));
  assert.match(ACTOR_DESCRIPTION, /give that task an `id` and set `after` to it \(or to the activity id of an earlier task\): the runtime starts it only when that work has ended and hands it the report/);
  assert.doesNotMatch(ACTOR_DESCRIPTION, /waves of one pipeline|names, IDs and formats/);
});

test('light Director dispatch stance lives once in logox/collaboration.md and aligns with companions and the narrowed brief checker', () => {
  const director = profile('logox', 'collaboration.md');
  assert.match(director, /Brief like a colleague/);
  assert.match(director, /usually well under ~3k characters/);
  assert.match(director, /Do not pre-specify contracts, ID lists, coordinate tables, or file formats/);
  assert.match(director, /problems found during the work are handled by talking \(`SendMessage`\) and follow-ups, not prevented by upfront planning/);
  assert.match(director, /Prefer a few parallel legs with one integration over multi-leg relays or long dependency chains/);
  assert.doesNotMatch(director, /shared names, IDs and formats|runtime checks your briefs/);
  assert.doesNotMatch(profile('logox', 'persona.md'), /dispatch specs|unambiguous contracts/);

  // Stated once: not repeated in shared execution rules, Actor tool description, or companion prompts.
  const otherLayers = [
    SHARED_EXECUTION_RULES,
    ACTOR_DESCRIPTION,
    collaborationFor('logox'),
    collaborationFor('techne'),
    ...['techne', 'kalon', 'aletheia'].flatMap(id => ['persona.md', 'execution.md', 'collaboration.md'].map(f => profile(id, f))),
  ].join('\n');
  assert.doesNotMatch(otherLayers, /~3k characters|coordinate tables|pre-specify contracts/);

  // Companion side stays consistent: raise real conflicts instead of guessing; settle unstated shared details directly.
  const companion = collaborationFor('techne');
  assert.match(companion, /raise it with the relevant teammate \(SendMessage\) or with Logox instead of guessing/);
  assert.match(companion, /settle unstated shared details directly with teammates/);
  assert.doesNotMatch(companion, /honor the names, IDs and sizes in the assignment exactly/);

  // Brief checker prompt: default pass, obvious blockers only, explicitly rejects rehearsal and nitpicking.
  assert.match(BRIEF_CHECK_SYSTEM_PROMPT, /Default is pass\./);
  assert.match(BRIEF_CHECK_SYSTEM_PROMPT, /Flag ONLY obvious problems/);
  assert.match(BRIEF_CHECK_SYSTEM_PROMPT, /directly contradictory instructions/);
  assert.match(BRIEF_CHECK_SYSTEM_PROMPT, /two tasks writing the same file without ordering/);
  assert.match(BRIEF_CHECK_SYSTEM_PROMPT, /referenced input file that does not exist and no earlier task produces/);
  assert.match(BRIEF_CHECK_SYSTEM_PROMPT, /missing goal[\s\S]*missing acceptance/);
  assert.match(BRIEF_CHECK_SYSTEM_PROMPT, /Explicitly NOT your job: simulating or rehearsing the work, checking numbers, geometry, coordinates, or naming conventions, judging style or strategy, checking spec completeness, or flagging anything teammates can settle by talking/);
  assert.match(BRIEF_CHECK_SYSTEM_PROMPT, /a few bullets at most/);
  assert.doesNotMatch(BRIEF_CHECK_SYSTEM_PROMPT, /stop to ask|undefined name or format/);
});

test('peer replies use type reply, help is for decisions, and the synopsis ends the answer itself', () => {
  assert.match(collaborationFor('logox'), /Answer an ask with type "reply", never "inform"/);
  assert.match(collaborationFor('techne'), /wakes it at once; your task report waits until your teammates' reports are in/);
  assert.match(collaborationFor('techne'), /found something urgent that changes the plan, never for status/);
  assert.match(ROUND_SYNOPSIS_CONTRACT, /End the reply that finishes your work with a synopsis block/);
  assert.doesNotMatch(ROUND_SYNOPSIS_CONTRACT, /_FinishRound/);
});

test('browser guidance opens static pages with file:// and keeps any HTTP server private to the task', () => {
  const skill = readFileSync(new URL('../src/resources/builtin-skills/public/browser-screenshot.md', import.meta.url), 'utf8');
  assert.ok(skill.includes('Open static pages with `file://`. Start a local HTTP server only when the page needs a real origin (fetch, ES modules, service workers); start your own inside your own task and never share one across actors.'));
  assert.doesNotMatch(skill, /Start the HTTP preview for local files/);
});

test('.logox work-file rule lives once in SHARED_EXECUTION_RULES and is not repeated in other prompt layers', () => {
  assert.match(SHARED_EXECUTION_RULES, /Keep work files out of `\.logox\/`/);
  assert.equal(SHARED_EXECUTION_RULES.split('Keep work files out of `.logox/`').length - 1, 1);
  const everywhereElse = [
    collaborationFor('logox'),
    collaborationFor('techne'),
    ACTOR_DESCRIPTION,
    ...['logox', 'techne', 'kalon', 'aletheia'].flatMap(id => ['persona.md', 'execution.md', 'collaboration.md'].map(f => profile(id, f))),
  ].join('\n');
  assert.doesNotMatch(everywhereElse, /Keep work files out of `\.logox\/`/);
});

test('proportional verification principle lives once in SHARED_EXECUTION_RULES and aligns with Director, Aletheia and Kalon', () => {
  // Stated once in shared execution layer.
  assert.match(SHARED_EXECUTION_RULES, /Verify proportionally: match verification effort to what is at stake and to what the user can perceive/);
  assert.match(SHARED_EXECUTION_RULES, /Verify what could plausibly be wrong and would matter to the user, then stop once the evidence is sufficient; code correctness still keeps its normal tests—this is about proportion, not skipping checks/);
  assert.match(SHARED_EXECUTION_RULES, /For visual and creative work, judge by looking at a few representative screenshots at normal size; do not measure or prove properties a viewer cannot see \(sub-pixel offsets, exhaustive phase sampling, long drift runs\) unless the task is about them/);
  assert.match(SHARED_EXECUTION_RULES, /Do not re-verify what a teammate already verified unless you have a concrete reason to doubt it/);
  assert.equal(SHARED_EXECUTION_RULES.split('Verify proportionally:').length - 1, 1);

  const otherLayers = [
    collaborationFor('logox'),
    collaborationFor('techne'),
    ACTOR_DESCRIPTION,
    ...['logox', 'techne', 'kalon', 'aletheia'].flatMap(id => ['persona.md', 'execution.md', 'collaboration.md'].map(f => profile(id, f))),
  ].join('\n');
  assert.doesNotMatch(otherLayers, /Verify proportionally:|exhaustive phase sampling|long drift runs|representative screenshots at normal size/);

  // Director layer: user-visible acceptance, few parallel legs + one integration, no read-only prep legs, one review pass, no re-opening for unnoticeable issues.
  const directorCollab = profile('logox', 'collaboration.md');
  assert.match(directorCollab, /acceptance as user-visible outcomes/);
  assert.match(directorCollab, /do not dispatch read-only prep or analysis legs before the real work when a companion can just do the work/);
  assert.match(directorCollab, /One review pass is normally enough before delivering/);
  assert.match(directorCollab, /do not open a new round for issues a user would not notice—mention them as known minor points instead/);
  assert.doesNotMatch(directorCollab, /treat what you could not verify as not done|after integration the artifact's owner reviews the rendered result/);
  assert.doesNotMatch(profile('logox', 'persona.md'), /verify everyone's conclusions yourself/);

  // Aletheia (reviewer): fresh independent look, not re-measuring everything; user-noticeable findings ranked by severity.
  const aletheiaExec = profile('aletheia', 'execution.md');
  assert.match(aletheiaExec, /fresh, independent look rather than re-measuring everything a teammate already checked/);
  assert.match(aletheiaExec, /Report what a user would notice or hit, ranked by severity, and list minor or sub-perceptual items briefly or omit them/);
  assert.doesNotMatch(aletheiaExec, /critical skepticism|Prove the code works/);
  assert.doesNotMatch(profile('aletheia', 'persona.md'), /detail-obsessed \*\*Perception\*\* that lets nothing slip/);

  // Kalon: judicious polish, viewer-noticeable review ranked by severity, no pixel-level perfectionism.
  const kalonExec = profile('kalon', 'execution.md');
  assert.match(kalonExec, /instead of chasing pixel-level perfection/);
  assert.match(kalonExec, /report or fix what a viewer would actually notice, ranked by severity, and keep minor or sub-perceptual items brief or omit them/);
  assert.doesNotMatch(kalonExec, /execute pixel-level refinement/);
  assert.doesNotMatch(profile('kalon', 'persona.md'), /Criticize work ruthlessly|delivering flawless work/);
});

test('tool-call batching rule lives once in SHARED_EXECUTION_RULES and Shell covers command chaining without duplicating it', () => {
  assert.match(SHARED_EXECUTION_RULES, /Batch independent tool calls: you can call several tools in one response\./);
  assert.match(SHARED_EXECUTION_RULES, /Send independent calls \(reads, searches, screenshots, checks, status commands\) together in the same response and wait only when a call depends on an earlier result\./);
  assert.match(SHARED_EXECUTION_RULES, /Prefer one check that answers several questions \(one screenshot, or one script or evaluate call measuring several things at once\) over one call per question\./);
  assert.equal(SHARED_EXECUTION_RULES.split('Batch independent tool calls:').length - 1, 1);

  const otherLayers = [
    collaborationFor('logox'),
    collaborationFor('techne'),
    ACTOR_DESCRIPTION,
    ...['logox', 'techne', 'kalon', 'aletheia'].flatMap(id => ['persona.md', 'execution.md', 'collaboration.md'].map(f => profile(id, f))),
  ].join('\n');
  assert.doesNotMatch(otherLayers, /Batch independent tool calls:|one call per question/);

  assert.ok(SHELL_DESCRIPTION.includes('Send independent commands as separate calls in one response; chain dependent steps in one command so a failure stops the rest (sh: `a && b`; Windows PowerShell 5.1 has no &&: `a; if ($?) { b }`)'));
  assert.doesNotMatch(SHELL_DESCRIPTION, /Batch independent tool calls:|one call per question/);
});

test('Director proportional acceptance-check rule lives once in logox/collaboration.md alongside positional Plan id guidance', () => {
  const directorCollab = profile('logox', 'collaboration.md');
  const sentence = 'Acceptance checks and briefs describe outcomes the user can perceive and leave the checking method to the owner: no hashes, sample counts, sweeps or numeric tolerances unless the user asked for them.';
  assert.ok(directorCollab.includes(sentence));
  assert.equal(directorCollab.split(sentence).length - 1, 1);
  assert.match(PLAN_DESCRIPTION, /Node ids are positional \(`1`, `1\.2`\); `after` in `create`\/`add` may name a sibling in the same call by title\./);

  const otherLayers = [
    SHARED_EXECUTION_RULES,
    PLAN_DESCRIPTION,
    ACTOR_DESCRIPTION,
    collaborationFor('logox'),
    collaborationFor('techne'),
    profile('logox', 'persona.md'),
    profile('logox', 'execution.md'),
    ...['techne', 'kalon', 'aletheia'].flatMap(id => ['persona.md', 'execution.md', 'collaboration.md'].map(f => profile(id, f))),
  ].join('\n');
  assert.doesNotMatch(otherLayers, /no hashes, sample counts, sweeps or numeric tolerances|leave the checking method to the owner|measurement procedures or numeric tolerances/);
});
