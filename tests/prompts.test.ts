import test from 'node:test';
import assert from 'node:assert/strict';
import {DREAM_SYSTEM_PROMPT, HARVEST_INSTRUCTIONS} from '../src/anamnesis/prompts.js';
import {
  composeBaseSystemPrompt,
  PROMPT_CACHE_BOUNDARY,
  SHARED_EXECUTION_RULES,
  ROUND_SYNOPSIS_CONTRACT,
  collaborationFor,
} from '../src/prompts/index.js';
import {readFileSync} from 'node:fs';
import {ACTOR_DESCRIPTION, BRIEF_CHECK_SYSTEM_PROMPT} from '../src/tools/orchestration/ActorTool/prompt.js';
import {PLAN_DESCRIPTION} from '../src/tools/coordination/PlanTool/prompt.js';
import {SHELL_DESCRIPTION} from '../src/tools/ShellTool/prompt.js';
import {toolDefinitions} from '../src/tools/index.js';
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

test('desk actions stay inline in conversation and out of work turns and reports', () => {
  assert.match(SHARED_EXECUTION_RULES, /It is rare, under six words and physical only[\s\S]*inline after the first sentence of a conversational reply, and never in work turns, task reports or tool payloads/);
  assert.match(SHARED_EXECUTION_RULES, /Plain voice: no filler openers or closers[\s\S]*no mechanical First\/Second\/Finally scaffolding/);
  for (const id of ['logox', 'techne', 'kalon', 'aletheia']) {
    const persona = profile(id, 'persona.md');
    assert.match(persona, /Micro-Actions/, id);
    assert.doesNotMatch(persona, /Default Blank|under six words|never as the first line/, id + ': shared desk-action limits live in the charter');
    assert.doesNotMatch(persona, /["“]（/, id + ': examples must not open with the flourish');
  }
});

test('brief and ownership rules live in their role-specific layers', () => {
  assert.match(SHARED_EXECUTION_RULES, /Quote measured figures only/);
  const companion = collaborationFor('techne');
  assert.match(companion, /A `Brief` block lists what you own and the acceptance checks/);
  assert.match(companion, /outside your `You own` list only after telling their owner/);
  assert.doesNotMatch(collaborationFor('logox'), /A `Brief` block lists what you own/);
  const director = profile('logox', 'collaboration.md');
  for (const needle of ['Split by artifact', 'no file-count or build-attempt quotas', 'Accept on the record', 'runtime record']) {
    assert.ok(director.includes(needle), needle);
  }
  assert.match(profile('techne', 'execution.md'), /Edit, Never Rewrite/);
  assert.match(profile('aletheia', 'execution.md'), /Use targeted source reads to locate observed defects/);
  assert.match(profile('kalon', 'execution.md'), /Artifacts, Not Specs.*exact colors, proportions and paths/);
});

test('explain changes of direction without requiring a status marker or per-call narration', () => {
  assert.match(SHARED_EXECUTION_RULES, /Explain meaningful changes of direction when the goal is not obvious from the tools/);
  assert.match(SHARED_EXECUTION_RULES, /Skip routine narration/);
  assert.doesNotMatch(SHARED_EXECUTION_RULES, /⏵|## Status line|At the start of each step|One per reply/i);
  const everywhere = [collaborationFor('logox'), collaborationFor('techne'), ...['logox', 'techne', 'kalon', 'aletheia'].flatMap(id => ['persona.md', 'execution.md', 'collaboration.md'].map(f => profile(id, f)))].join('\n');
  assert.ok(!everywhere.includes('⏵'), 'no other layer restates the stage rule');
});

test('final reports separate unverified checks and known risks under one shared guide', () => {
  assert.match(SHARED_EXECUTION_RULES, /report the result and remaining risks/);
  assert.match(SHARED_EXECUTION_RULES, /Say what you verified, inferred or did not run/);
  assert.doesNotMatch(collaborationFor('techne'), /Verify incrementally/);
  assert.doesNotMatch(collaborationFor('logox'), /Verify incrementally/);
  assert.match(profile('logox', 'collaboration.md'), /Accept on the record.*Say what you relied on and what you could not check/);
});

test('the empty-reply reminder is one static constant', () => {
  assert.equal(EMPTY_REPLY_REMINDER, 'Your previous reply was empty. Continue the task: call a tool or give your answer.');
});

test('Director sets after for dependent work and accepts reports against the runtime record', () => {
  const director = profile('logox', 'collaboration.md');
  assert.ok(director.includes('Full reports arrive at your next step, or in one wake if idle'));
  assert.ok(director.includes('Check every requested user-visible outcome against that evidence'));
  assert.ok(director.includes('Close it with a synopsis once you accept the reports'));
  assert.match(ACTOR_DESCRIPTION, /this call first, then your latest use in this session, including rework/);
  assert.match(ACTOR_DESCRIPTION, /`#position` in this call or an activity ID from an earlier receipt/);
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
  assert.match(collaborationFor('techne'), /Ask Logox with about: "work".*An inform never wakes it.*Reports join its next step; an idle Logox wakes once for the batch/);
  assert.match(collaborationFor('techne'), /found something urgent that changes the plan; never message it for status/);
  assert.match(ROUND_SYNOPSIS_CONTRACT, /End the reply that finishes your work with a synopsis block/);
  assert.doesNotMatch(ROUND_SYNOPSIS_CONTRACT, /_FinishRound/);
});

test('browser guidance opens static pages with file:// and keeps any HTTP server private to the task', () => {
  const skill = readFileSync(new URL('../src/resources/builtin-skills/public/browser-screenshot.md', import.meta.url), 'utf8');
  assert.ok(skill.includes('Open static pages with `file://`. Start a local HTTP server only when the page needs a real origin (fetch, ES modules, service workers); start your own inside your own task and never share one across actors.'));
  assert.doesNotMatch(skill, /Start the HTTP preview for local files/);
});

test('every actor is told the workspace persists, what it may shape and what stays with the user', () => {
  const section = SHARED_EXECUTION_RULES.split('## Your workspace\n')[1]!;
  assert.match(section, /^This workspace is persistent\./);
  assert.match(section, /`\.logox\/` skills, programs and notes are yours to shape/);
  assert.match(section, /user's task your whole attention; improve the workspace after it is delivered/);
  assert.match(section, /No need to keep watch for this: when you are idle, Anamnesis reviews the session/);
  for (const text of [HARVEST_INSTRUCTIONS['memory+skills']!, DREAM_SYSTEM_PROMPT]) assert.match(text, /an environment trap that kept recurring/, 'the promise is kept by the review');
  assert.match(section, /LOGOX itself, permissions and user settings are the user's to decide/);
  const skill = readFileSync(new URL('../src/resources/builtin-skills/public/extend-logox.reference.md', import.meta.url), 'utf8');
  assert.match(skill, /^name: extend-logox$/m, 'the skill the prompt names is shipped');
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

test('Least footprint is verbatim before Verify proportionally and appears once in each fixed prefix', () => {
  const rule = '- Least footprint: prefer the smallest reversible change that meets the request. Irreversible or out-of-scope actions (history rewrites, force-pushes, data deletion, global or user config) need a go-ahead: propose the action and ask; if no one can answer, take the reversible route. Undo side effects of your own checks unless the result needs them.';
  const lines = SHARED_EXECUTION_RULES.split('\n');
  assert.equal(lines[lines.findIndex(line => line.startsWith('- Verify proportionally:')) - 1], rule);

  const previousWording = /hand irreversible changes|Do what the assignment asks and nothing more|Clean up temporary probes|Add no features the user did not ask for|Make surgical edits/;
  for (const id of ['logox', 'techne', 'kalon', 'aletheia']) {
    const {system} = composeBaseSystemPrompt({cwd: '/workspace/project', ownerId: id, builtinPrompt: profile(id, 'persona.md'),
      execution: profile(id, 'execution.md'), collaboration: profile(id, 'collaboration.md'), memoryFocus: profile(id, 'compression.md')});
    const [prefix] = system.split(PROMPT_CACHE_BOUNDARY);
    assert.equal(prefix!.split(rule).length - 1, 1, id);
    assert.equal(system.split(rule).length - 1, 1, id);
    assert.doesNotMatch(system, previousWording, id);
  }
  for (const {name, description} of toolDefinitions) {
    assert.doesNotMatch(description, /Least footprint:|smallest reversible change/, name);
    assert.doesNotMatch(description, previousWording, name);
  }
});

test('shared verification checks the change once and closes when the request is met', () => {
  assert.match(SHARED_EXECUTION_RULES, /use the narrowest check that covers your change, and the full suite when no narrower check covers it/);
  assert.match(SHARED_EXECUTION_RULES, /Reuse passing checks, including a teammate's, while the work they cover is unchanged/);
  assert.match(SHARED_EXECUTION_RULES, /representative screenshots at normal size.*When the request is met, report the result and remaining risks, then finish/);
  assert.match(SHARED_EXECUTION_RULES, /claim completion only with evidence.*verified, inferred or did not run.*measured figures only, and fetch missing output/);
  assert.match(SHARED_EXECUTION_RULES, /Survey first: list the working directory and inspect the supplied inputs/);
  assert.ok(SHARED_EXECUTION_RULES.includes('- Build early, then refine in place: put a runnable version of the requested deliverable at its intended path and improve that file. Scratch copies are for experiments; promote each verified improvement into place before you continue. Work that exists only in scratch files, notes or reasoning has not been delivered. Thinking aims at the next concrete action. Keep code, data and long derivations in files.'));
  assert.match(SHARED_EXECUTION_RULES, /Thinking aims at the next concrete action/);
  const standardUse = '- When the request names a tool, library or model, start with its standard documented use on the real input. ' +
    'Customize (extra prompts, tiling or data-specific tuning) only if requested or if a measured problem with the standard result requires it. ' +
    'Compare the customized result against that baseline.';
  assert.equal(SHARED_EXECUTION_RULES.split('\n').filter(line => line === standardUse).length, 1);
  assert.match(SHARED_EXECUTION_RULES, /Extend the same measurement script as you iterate/);
  assert.match(SHARED_EXECUTION_RULES, /the project root stays clean/);
  assert.match(SHARED_EXECUTION_RULES, /Verify proportionally:.*Keep added features, hardening and checks within the requested scope\./);
  assert.match(SHARED_EXECUTION_RULES, /After two failures of the same approach, list likely causes/);
  assert.equal(SHARED_EXECUTION_RULES.split('Verify proportionally:').length - 1, 1);

  const otherLayers = [
    collaborationFor('logox'),
    collaborationFor('techne'),
    ACTOR_DESCRIPTION,
    ...['logox', 'techne', 'kalon', 'aletheia'].flatMap(id => ['persona.md', 'execution.md', 'collaboration.md'].map(f => profile(id, f))),
  ].join('\n');
  assert.doesNotMatch(otherLayers, /Verify proportionally:|exhaustive phase sampling|long drift runs|representative screenshots at normal size/);

  const directorCollab = profile('logox', 'collaboration.md');
  assert.match(directorCollab, /acceptance as user-visible outcomes/);
  assert.match(directorCollab, /do not dispatch read-only prep or analysis legs before the real work when a companion can just do the work/);
  assert.match(directorCollab, /Run your own checks only where there is concrete doubt or an unchecked integration boundary/);
  assert.match(directorCollab, /One review pass is normally enough before delivering/);
  assert.match(directorCollab, /issues the user would not notice, list them as known minor points in the delivery reply and close the review/);
  assert.doesNotMatch(directorCollab, /treat what you could not verify as not done|after integration the artifact's owner reviews the rendered result/);
  assert.doesNotMatch(profile('logox', 'persona.md'), /verify everyone's conclusions yourself/);

  const aletheiaExec = profile('aletheia', 'execution.md');
  assert.match(aletheiaExec, /Give the deliverable a fresh look.*limit initial reads to focused ranges of large files/);
  assert.match(aletheiaExec, /Reuse the brief's verified checks and evidence from teammates unless you have concrete reason to doubt them/);
  assert.match(aletheiaExec, /Flag real defects.*Keep minor or sub-perceptual findings brief or omit them.*Measure only what matters to a user outcome/);
  assert.doesNotMatch(aletheiaExec, /critical skepticism|Prove the code works/);
  assert.doesNotMatch(profile('aletheia', 'persona.md'), /detail-obsessed \*\*Perception\*\* that lets nothing slip/);

  const kalonExec = profile('kalon', 'execution.md');
  assert.match(kalonExec, /Strong Baseline, Judicious Polish.*Polish what visibly improves/);
  assert.match(kalonExec, /Draw and write the requested SVG, assets and styles yourself.*Deliver working assets alongside any specs/);
  assert.match(kalonExec, /semantic IDs, meaningful layer names and a clear structure/);
  assert.match(kalonExec, /When reviewing the rendered result, report or fix what a viewer would notice/);
  assert.doesNotMatch(kalonExec, /execute pixel-level refinement/);
  assert.doesNotMatch(profile('kalon', 'persona.md'), /Criticize work ruthlessly|delivering flawless work/);

  const directorExec = profile('logox', 'execution.md');
  assert.match(directorExec, /See the Whole Board Before Moving.*Verify current state and root causes before acting/);
  assert.ok(directorExec.includes("- **Think Ahead, Don't Overbuild**: Flag expansion boundaries, but write code only for confirmed requirements. No speculative abstraction layers or empty scaffolding."));
  assert.match(directorExec, /Completion in Clarity.*Summarize the exact changes and remaining work/);
  assert.match(directorExec, /Send runners on exploration when you only need conclusions.*acceptance evidence beyond the companion's existing verification/);
});

test('tool-call batching rule lives once in SHARED_EXECUTION_RULES and Shell covers command chaining without duplicating it', () => {
  assert.match(SHARED_EXECUTION_RULES, /Batch tool calls in the same response. Send every needed call whose arguments you already know, even across tools/);
  assert.match(SHARED_EXECUTION_RULES, /Wait for a result only when it determines the next call's arguments\. Prefer one check that answers several questions/);
  assert.equal(SHARED_EXECUTION_RULES.split('Batch tool calls in the same response').length - 1, 1);

  const otherLayers = [
    collaborationFor('logox'),
    collaborationFor('techne'),
    ACTOR_DESCRIPTION,
    ...['logox', 'techne', 'kalon', 'aletheia'].flatMap(id => ['persona.md', 'execution.md', 'collaboration.md'].map(f => profile(id, f))),
  ].join('\n');
  assert.doesNotMatch(otherLayers, /Batch tool calls in the same response|one call per question/);

  assert.ok(SHELL_DESCRIPTION.includes('Chain dependent steps so failure stops the rest (`a && b` in sh, `a; if ($?) { b }` in PowerShell 5.1)'));
  assert.match(SHELL_DESCRIPTION, /PowerShell has no Bash heredocs.*scratchpad and run the file/);
  assert.match(SHELL_DESCRIPTION, /Select-Object -First.*`head`.*kill the producer.*nonzero exit.*capped and offloaded/);
  assert.doesNotMatch(SHELL_DESCRIPTION, /Batch tool calls in the same response|independent commands|one call per question/);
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
