#!/usr/bin/env node
/**
 * Dev script: seeds a REAL Logox session so the Inbox (the pending list above the composer) can be looked at in the real app, with no provider call.
 *
 *   node scripts/seed-inbox-sample.mjs [<project dir>] [--force] [--home <dir>]
 *   cd <project dir> && node G:\hz\codes\Logox\dist\src\cli.js --resume
 *
 * `<project dir>` defaults to G:\hz\codes\pellican-ride\logox\inbox-sample (created when missing). A non-empty directory is refused unless `--force`, which
 * empties it and drops the sample's own project data (`<home>/.logox/projects/<key>/state`) first. `--home` redirects the data folder (tests use a temp home);
 * by default it is the real `~/.logox`. Needs a build (`npm run build`): everything is written through the built modules in `dist/`: the `Journal` ledgers
 * and task checkpoints, the `DeliveryQueue` (held reports, a passive inform), the `PlanBoard` (the plan file under `<project>/.logox/plans/`), the held
 * message list and the session catalog. Times are fixed, ids are fixed, so every run writes the same session.
 *
 * What `--resume` shows afterwards:
 *   - an open plan with three nodes: 1 Kalon (SVG art), 2 Techne (engine), 3 Aletheia (review);
 *   - one Director round that dispatched Kalon and Techne (real actor cards with tool calls: Read, Edit, Shell, Browser with a screenshot);
 *   - Techne finished, its report held in the inbox; Kalon finished twice on node 1 (the rig, then the leg-pivot rework: two rows, each titled by its own task);
 *   - Aletheia's review dispatch still open (restored paused), so the inbox rule reads `auto-sends when Aletheia finishes`;
 *   - one passive inform from Kalon to Logox (a `message` row) and one queued message of the user (it comes back as `Restored · Send`).
 * After a restart the held reports of a root with open work stay held (Aletheia's review was paused by the restart and counts as open), so the Inbox reads `auto-sends when Aletheia finishes`.
 */
import {existsSync, readdirSync} from 'node:fs';
import {mkdir, realpath, rm, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {deflateSync} from 'node:zlib';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const load = async path => import(pathToFileURL(join(root, 'dist', 'src', path)).href);

const DEFAULT_DIR = 'G:\\hz\\codes\\pellican-ride\\logox\\inbox-sample';
export const SAMPLE_SESSION = '5eed1b0c-0000-4000-8000-000000000001';
const ID = {
  director: 'd1000000-0000-4000-8000-000000000001', kalon: 'a1000000-0000-4000-8000-000000000001', kalonAgain: 'a1000000-0000-4000-8000-000000000002',
  techne: 'a2000000-0000-4000-8000-000000000001', aletheia: 'a3000000-0000-4000-8000-000000000001',
  batch1: 'b1000000-0000-4000-8000-000000000001', batch2: 'b1000000-0000-4000-8000-000000000002', batch3: 'b1000000-0000-4000-8000-000000000003',
};
const BASE = Date.parse('2026-12-10T09:00:00Z');
const at = seconds => BASE + Math.round(seconds * 1000);

// ---------------------------------------------------------------------------------------------------------------------------------- a tiny PNG
function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {crc ^= byte; for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;}
  return ~crc >>> 0;
}
function chunk(type, data) {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(type, 4, 'latin1');
  const tail = Buffer.alloc(4); tail.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])), 0);
  return Buffer.concat([head, data, tail]);
}
/** A 192x108 sunset with a road, a wheel and a body blob: deterministic, a few KB. */
function screenshot() {
  const w = 192, h = 108, raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      let rgb = y < 78 ? [255 - Math.round(y * 1.2), 170 - Math.round(y * 0.9), 110 + Math.round(y * 0.9)] : [60, 50 + (y - 78), 70];
      const wheel = Math.hypot(x - 70, y - 82) < 16 && Math.hypot(x - 70, y - 82) > 13, wheel2 = Math.hypot(x - 122, y - 82) < 16 && Math.hypot(x - 122, y - 82) > 13;
      const body = Math.hypot((x - 98) / 22, (y - 52) / 16) < 1, beak = x > 112 && x < 142 && y > 49 && y < 54 + (x - 112) / 8;
      if (wheel || wheel2) rgb = [20, 20, 28]; else if (body) rgb = [250, 246, 238]; else if (beak) rgb = [240, 150, 40];
      raw.set(rgb, y * (w * 3 + 1) + 1 + x * 3);
    }
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(w, 0); header.writeUInt32BE(h, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw, {level: 9})), chunk('IEND', Buffer.alloc(0))]);
}

// ---------------------------------------------------------------------------------------------------------------------------------- ledger helpers
const callIds = new Map();
const nextCall = owner => {const n = (callIds.get(owner) ?? 0) + 1; callIds.set(owner, n); return `call_${owner}_${String(n).padStart(3, '0')}`;};
const json = value => JSON.stringify(value);

/** Entries of one tool use: the assistant turn that called it (with the `⏵` stage line when given) and the tool result. */
function toolEntries({sessionId, ownerId, activityId, time, stage, name, args, title, result, elapsedMs = 300, isError = false, images}) {
  const id = nextCall(ownerId), call = {id, name, arguments: json(args)};
  return [
    {version: 1, sessionId, ownerId, role: 'assistant', text: '', time, activityId,
      message: {role: 'assistant', text: '', ...(stage ? {stage} : {}), toolCalls: [call]}},
    {version: 1, sessionId, ownerId, role: 'tool', text: result, time: time + 1, activityId,
      message: {role: 'tool', text: result, callId: id, name, isError, ...(images ? {images} : {})},
      step: {title, callId: id, call, terminalVisibility: 'card', state: isError ? 'failed' : 'completed', elapsedMs}},
  ];
}
const userEntry = ({sessionId, ownerId, activityId, time, text, source, inputKind}) =>
  ({version: 1, sessionId, ownerId, role: 'user', text, time, activityId, source, inputKind, message: {role: 'user', text}});
const replyEntry = ({sessionId, ownerId, activityId, time, text, stage}) =>
  ({version: 1, sessionId, ownerId, role: 'assistant', text, time, activityId, message: {role: 'assistant', text, ...(stage ? {stage} : {})}});

// ---------------------------------------------------------------------------------------------------------------------------------- content
const GOAL = 'Build a 2D animation page of a pelican riding a bicycle as inline SVG. Work with the team.';
const REPORTS = {
  techne: {title: 'Pelican ride animation engine', body: [
    'The motion layer is in `pelican-bike.html`: one file, no external assets, 0 console messages in a real browser run.',
    '',
    '**What changed**',
    '- `#wheel-rear` / `#wheel-front` spin from the timestamp (not the frame count); the crank and the pedals follow, pedals stay level.',
    '- The legs use a two-segment IK: hip, knee and ankle angles come from the crank angle, so the ankle stays on the pedal centre.',
    '- The road dashes scroll at wheel speed (`v = ω · r`), the ridge and the clouds drift slower for parallax.',
    '- `prefers-reduced-motion: reduce` freezes one composed frame.',
    '',
    '**Checked in the browser**',
    '1. Sampled the ankle-to-pedal distance over 600 frames: never above 1.4 px.',
    '2. Looped for 90 s: no jump at the seam.',
    '',
    '```js',
    'const phase = (t / 1000) * speed;          // frame-rate independent',
    'crank.setAttribute("transform", `rotate(${phase * 360})`);',
    '```',
  ].join('\n')},
  kalon: {title: 'SVG rig', body: [
    'The static art layer is drawn in `pelican-bike.html` and rigged for the motion layer.',
    '',
    '- Every moving part has an id and a local origin: `#wheel-rear`, `#wheel-front`, `#crank`, `#pedal-near`, `#pedal-far`, `#leg-near`, `#leg-far`, `#head`, `#beak`.',
    '- Palette: sunset gradient sky (`#FFB36B` to `#7A3E65`), dark road, cream pelican; the colours sit in `:root` custom properties.',
    '- A comment block at the top of the file lists every id with its anchor coordinates.',
  ].join('\n')},
  kalonAgain: {title: 'Split the leg pivots', body: [
    'After Techne asked for a pivot wrapper, the legs are now split into `.thigh` and `.shin` groups.',
    '',
    '- `#leg-near` and `#leg-far` each contain two groups with their pivots at the hip and the knee.',
    '- The artwork is unchanged; only the grouping moved.',
  ].join('\n')},
};
const INFORM = '[Message from kalon · Palette decision]\nI settled on the warm sunset palette (`#FFB36B` to `#7A3E65`). The colours are `:root` custom properties in `pelican-bike.html`, so the motion layer can read them without hard-coding.';
const QUEUED = 'When the review is done, also check the page at 800px wide.';

const FILE_BEFORE = '<svg id="scene" viewBox="0 0 1200 720">\n  <g id="wheel-rear"><circle r="96"/></g>\n  <g id="crank"></g>\n</svg>\n';

// ---------------------------------------------------------------------------------------------------------------------------------- seeding
/** Seeds the sample into `dir` (and the data folder under `home`); returns where everything went. */
export async function seedInboxSample({dir = DEFAULT_DIR, home = homedir(), force = false} = {}) {
  const [{Journal}, {SessionManager}, {DeliveryQueue}, {PlanBoard}, {projectDataDir}, {getActorScratchpadDir}] = await Promise.all([
    load('store/journal.js'), load('store/sessions.js'), load('actors/delivery-queue.js'), load('store/plans.js'), load('config/project-data.js'), load('kernel/scratchpad.js')]);
  const project = resolve(dir);
  if (existsSync(project) && readdirSync(project).length) {
    if (!force) throw new Error(`${project} is not empty; pass --force to empty it and reseed.`);
    await rm(project, {recursive: true, force: true});
  }
  await mkdir(project, {recursive: true});
  const cwd = await realpath(project);
  const dataDir = projectDataDir(cwd, home);
  if (force) await rm(join(dataDir, 'state'), {recursive: true, force: true});
  await writeFile(join(cwd, 'pelican-bike.html'), '<!DOCTYPE html>\n<title>Pelican ride</title>\n' + FILE_BEFORE.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"'));
  const sessionId = SAMPLE_SESSION, journal = new Journal(join(dataDir, 'state', 'sessions'));
  const base = {sessionId};
  const file = join(cwd, 'pelican-bike.html');

  // The screenshot Techne took lives in its scratchpad folder, as a real one would.
  const shotDir = getActorScratchpadDir(cwd, sessionId, 'techne'), shot = join(shotDir, 'shot-01.png'), png = screenshot();
  await mkdir(shotDir, {recursive: true}); await writeFile(shot, png);

  // ---- the plan (real board: writes <project>/.logox/plans/p1.md)
  const board = new PlanBoard({cwd, sessionId, work: () => [], knownOwners: () => ['logox', 'techne', 'kalon', 'aletheia', 'automa'], now: () => at(30)});
  const created = await board.apply([{op: 'create', title: 'Pelican on a bicycle: SVG animation page', nodes: [
    {title: 'Pelican and bicycle SVG art with a motion rig', owner: 'kalon', acceptance: ['A single self-contained HTML file', 'Every moving part has an id and a local origin']},
    {title: 'Ride animation engine: wheels, pedals, legs, road', owner: 'techne', after: ['1'], acceptance: ['The feet stay on the pedals', 'The road scrolls at wheel speed', 'No jump at the loop seam']},
    {title: 'Browser review and polish', owner: 'aletheia', after: ['2'], acceptance: ['Open the page in a real browser and check several frames', 'List every defect a viewer can see']},
  ]}], 'logox', {root: ID.director});
  if (!created.ok) throw new Error('Plan could not be created: ' + created.error);

  // ---- Director: the request and one round that plans and dispatches
  const dir_ = {...base, ownerId: 'logox', activityId: ID.director};
  const director = [
    userEntry({...dir_, time: at(0), text: GOAL, source: 'logox', inputKind: 'human'}),
    ...toolEntries({...dir_, time: at(8), stage: 'Plan the work and hand it to the team', name: 'Plan', title: 'Plan · create',
      args: {op: 'create', title: 'Pelican on a bicycle: SVG animation page', nodes: [{title: 'Pelican and bicycle SVG art with a motion rig', owner: 'kalon'}, {title: 'Ride animation engine: wheels, pedals, legs, road', owner: 'techne', after: ['1']}, {title: 'Browser review and polish', owner: 'aletheia', after: ['2']}]},
      result: 'Plan p1 created with 3 nodes:\n1 Pelican and bicycle SVG art with a motion rig [kalon]\n2 Ride animation engine: wheels, pedals, legs, road [techne] after 1\n3 Browser review and polish [aletheia] after 2', elapsedMs: 40}),
    ...toolEntries({...dir_, time: at(20), stage: 'Dispatch the art and the engine', name: 'Actor', title: 'Actor · Kalon, Techne',
      args: {tasks: [
        {ownerId: 'kalon', title: 'SVG rig', node: '1', prompt: 'Draw the pelican and the bicycle as inline SVG in pelican-bike.html and give every moving part an id and a local origin.', owns: ['pelican-bike.html']},
        {ownerId: 'techne', title: 'Pelican ride animation engine', node: '2', prompt: 'Add the motion layer to pelican-bike.html: wheels, crank, legs with IK, scrolling road.', owns: ['pelican-bike.html']}]},
      result: `Dispatched 2 tasks (batch ${ID.batch1}):\n- kalon ${ID.kalon} (node 1)\n- techne ${ID.techne} (node 2)`, elapsedMs: 60}),
    ...toolEntries({...dir_, time: at(1500), stage: 'Send Kalon back to split the legs', name: 'Actor', title: 'Actor · Kalon',
      args: {tasks: [{ownerId: 'kalon', title: 'Split the leg pivots', node: '1', prompt: 'Techne needs pivot groups: split each leg into .thigh and .shin groups with pivots at the hip and the knee.', owns: ['pelican-bike.html']}]},
      result: `Dispatched 1 task (batch ${ID.batch2}):\n- kalon ${ID.kalonAgain} (node 1)`, elapsedMs: 50}),
    ...toolEntries({...dir_, time: at(1620), stage: 'Queue the browser review', name: 'Actor', title: 'Actor · Aletheia',
      args: {tasks: [{ownerId: 'aletheia', title: 'Browser review', node: '3', prompt: 'Open pelican-bike.html in a real browser, check several frames and list every visible defect.'}]},
      result: `Dispatched 1 task (batch ${ID.batch3}):\n- aletheia ${ID.aletheia} (node 3)`, elapsedMs: 50}),
    replyEntry({...dir_, time: at(1640), text: 'Kalon and Techne are working on the art and the engine; the browser review is queued for Aletheia. I will collect the reports when everyone has finished.'}),
  ];

  // ---- Kalon: the first pass (node 1)
  const kalon1 = {...base, ownerId: 'kalon', activityId: ID.kalon};
  const kalonPrompt1 = 'Draw the pelican and the bicycle as inline SVG in pelican-bike.html and give every moving part an id and a local origin.';
  const kalonLedger1 = [
    userEntry({...kalon1, time: at(25), text: kalonPrompt1, source: 'logox', inputKind: 'director'}),
    ...toolEntries({...kalon1, time: at(40), stage: 'Look at the page the project starts with', name: 'Read', title: 'Read pelican-bike.html', args: {file_path: file},
      result: '1: <!DOCTYPE html>\n2: <title>Pelican ride</title>\n3: <svg xmlns="http://www.w3.org/2000/svg" id="scene" viewBox="0 0 1200 720">\n4:   <g id="wheel-rear"><circle r="96"/></g>\n5:   <g id="crank"></g>\n6: </svg>', elapsedMs: 40}),
    ...toolEntries({...kalon1, time: at(160), stage: 'Draw the pelican and the sunset', name: 'Edit', title: 'Edit pelican-bike.html',
      args: {file_path: file, old_string: '  <g id="crank"></g>\n', new_string: '  <g id="crank"></g>\n  <g id="pelican"><ellipse id="body" cx="600" cy="300" rx="110" ry="80" fill="#FAF6EE"/><path id="beak" d="M690 290 L790 312 L690 322 Z" fill="#F09628"/></g>\n  <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFB36B"/><stop offset="1" stop-color="#7A3E65"/></linearGradient>\n'},
      result: `Updated ${file}; use /undo to revert file changes from this round.`, elapsedMs: 55}),
    ...toolEntries({...kalon1, time: at(300), stage: 'Check that the SVG parses', name: 'Shell', title: 'Shell · Validate the SVG is well-formed (node -e "new DOMParser…")',
      args: {command: 'node -e "const s=require(\'fs\').readFileSync(\'pelican-bike.html\',\'utf8\'); console.log(s.split(\'<g id=\').length-1, \'groups\')"', description: 'Count the rig groups in the page'},
      result: 'Exit code: 0\n5 groups', elapsedMs: 410}),
    replyEntry({...kalon1, time: at(330), text: `Actor kalon activity ${ID.kalon} (completed)\n` + REPORTS.kalon.body}),
  ];
  // ---- Kalon: the rework on the same node (its own dispatch, card and report)
  const kalon2 = {...base, ownerId: 'kalon', activityId: ID.kalonAgain};
  const kalonLedger2 = [
    userEntry({...kalon2, time: at(1510), text: 'Techne needs pivot groups: split each leg into .thigh and .shin groups with pivots at the hip and the knee.', source: 'logox', inputKind: 'director'}),
    ...toolEntries({...kalon2, time: at(1530), stage: 'Wrap the legs in pivot groups', name: 'Edit', title: 'Edit pelican-bike.html',
      args: {file_path: file, old_string: '<g id="pelican">', new_string: '<g id="pelican"><g id="leg-near"><g class="thigh"/><g class="shin"/></g><g id="leg-far"><g class="thigh"/><g class="shin"/></g>'},
      result: `Updated ${file}; use /undo to revert file changes from this round.`, elapsedMs: 52}),
    replyEntry({...kalon2, time: at(1580), text: REPORTS.kalonAgain.body}),
  ];

  // ---- Techne: the engine (node 2), with a browser check and a screenshot
  const techne = {...base, ownerId: 'techne', activityId: ID.techne};
  const techneLedger = [
    userEntry({...techne, time: at(30), text: 'Add the motion layer to pelican-bike.html: wheels, crank, legs with IK, scrolling road.', source: 'logox', inputKind: 'director'}),
    ...toolEntries({...techne, time: at(60), stage: 'Read the art layer and its rig comment', name: 'Read', title: 'Read pelican-bike.html', args: {file_path: file, limit: 120},
      result: '1: <!DOCTYPE html>\n2: <title>Pelican ride</title>\n3: <svg xmlns="http://www.w3.org/2000/svg" id="scene" viewBox="0 0 1200 720">', elapsedMs: 38}),
    ...toolEntries({...techne, time: at(240), stage: 'Add the rAF loop: wheels, crank, pedals', name: 'Edit', title: 'Edit pelican-bike.html',
      args: {file_path: file, old_string: '</svg>\n', new_string: '</svg>\n<script>\n  const wheels = ["wheel-rear", "wheel-front"].map(id => document.getElementById(id));\n  const crank = document.getElementById("crank");\n  const speed = 1.4; // turns per second\n  function frame(t) {\n    const phase = (t / 1000) * speed;\n    for (const w of wheels) w?.setAttribute("transform", `rotate(${phase * 360})`);\n    crank?.setAttribute("transform", `rotate(${phase * 360})`);\n    requestAnimationFrame(frame);\n  }\n  requestAnimationFrame(frame);\n</script>\n'},
      result: `Updated ${file}; use /undo to revert file changes from this round.`, elapsedMs: 61}),
    ...toolEntries({...techne, time: at(420), stage: 'Syntax-check the script', name: 'Shell', title: 'Shell · Syntax-check the inline script (node --check)',
      args: {command: 'node --check script.js', description: 'Syntax-check the inline script'}, result: 'Exit code: 0', elapsedMs: 220}),
    ...toolEntries({...techne, time: at(560), stage: 'Open the page in a real browser', name: 'mcp', title: 'mcp browser_navigate',
      args: {action: 'call', server: 'playwright', tool: 'browser_navigate', arguments: {url: pathToFileURL(file).href}},
      result: `### Page\n- Page URL: ${pathToFileURL(file).href}\n- Page Title: Pelican ride`, elapsedMs: 1480}),
    ...toolEntries({...techne, time: at(600), stage: 'Take a screenshot to judge the frame', name: 'mcp', title: 'mcp browser_take_screenshot',
      args: {action: 'call', server: 'playwright', tool: 'browser_take_screenshot', arguments: {filename: shot, scale: 'css'}},
      result: `### Result\n- [Screenshot of viewport](${shot})`, elapsedMs: 344}),
    ...toolEntries({...techne, time: at(615), name: 'Read', title: 'Read ' + shot, args: {file_path: shot},
      result: `[Image file: ${shot}, size: ${png.length} bytes, format: image/png. Visual content presented to the model.]`, elapsedMs: 149,
      images: [{data: png.toString('base64'), mimeType: 'image/png', path: shot}]}),
    replyEntry({...techne, time: at(1000), text: `Actor techne activity ${ID.techne} (completed)\n` + REPORTS.techne.body}),
  ];
  // Aletheia's dispatch has no ledger yet: it is only a queued checkpoint.

  const entries = [...director, ...kalonLedger1, ...kalonLedger2, ...techneLedger].sort((a, b) => a.time - b.time);
  for (const entry of entries) await journal.append(entry);

  // ---- task checkpoints (the Director's request, then each dispatch)
  const origin = {parentActivityId: ID.director, rootActivityId: ID.director, inputKind: 'director', authorization: [GOAL]};
  const done = {status: 'completed', stopReason: 'completed'};
  await journal.checkpoint(sessionId, {activityId: ID.director, ownerId: 'logox', prompt: GOAL, source: 'logox', ...done, time: at(0), rootActivityId: ID.director, inputKind: 'human'});
  await journal.checkpoint(sessionId, {activityId: ID.kalon, ownerId: 'kalon', prompt: kalonPrompt1, source: 'logox', ...done, time: at(25), ...origin,
    batchId: ID.batch1, planNode: '1', taskTitle: 'SVG rig', ownedFiles: ['pelican-bike.html'], continueAct: true});
  await journal.checkpoint(sessionId, {activityId: ID.techne, ownerId: 'techne', prompt: 'Add the motion layer to pelican-bike.html: wheels, crank, legs with IK, scrolling road.', source: 'logox', ...done, time: at(30), ...origin,
    batchId: ID.batch1, planNode: '2', taskTitle: 'Pelican ride animation engine', ownedFiles: ['pelican-bike.html']});
  await journal.checkpoint(sessionId, {activityId: ID.kalonAgain, ownerId: 'kalon', prompt: 'Techne needs pivot groups: split each leg into .thigh and .shin groups with pivots at the hip and the knee.', source: 'logox', ...done, time: at(1510), ...origin,
    batchId: ID.batch2, planNode: '1', taskTitle: 'SVG rig', ownedFiles: ['pelican-bike.html']});
  await journal.checkpoint(sessionId, {activityId: ID.aletheia, ownerId: 'aletheia', prompt: 'Open pelican-bike.html in a real browser, check several frames and list every visible defect.', source: 'logox', status: 'queued', time: at(1620), ...origin,
    batchId: ID.batch3, planNode: '3', taskTitle: 'Browser review'});
  await journal.flush();

  // ---- the plan links (the board writes the file again)
  board.link('1', {activityId: ID.kalon}); board.link('1', {activityId: ID.kalonAgain}); board.link('2', {activityId: ID.techne}); board.link('3', {activityId: ID.aletheia});
  await board.flush();

  // ---- deliveries: three held reports and one passive inform, through the real queue
  const queue = new DeliveryQueue(sessionId, journal);
  const report = (key, owner, activity, node, time) => ({id: `terminal:${activity}:completed`, ownerId: 'logox', source: owner, sourceActivityId: activity, rootActivityId: ID.director,
    kind: 'report', inputKind: 'actor', time: at(time), title: REPORTS[key].title, planNode: node, hold: 'root',
    text: `Actor ${owner} activity ${activity} (completed)\nStop reason: completed\nTitle: ${REPORTS[key].title}\nReport:\n${REPORTS[key].body}`,
    origin: {parentActivityId: activity, rootActivityId: ID.director, dispatchDepth: 1, authorization: [GOAL]}});
  await queue.enqueue(report('kalon', 'kalon', ID.kalon, '1', 330));
  await queue.enqueue({id: 'inform:kalon:palette', ownerId: 'logox', source: 'kalon', sourceActivityId: ID.kalon, rootActivityId: ID.director, kind: 'collaboration', inputKind: 'collaboration', passive: true, time: at(1590), text: INFORM});
  await queue.enqueue(report('techne', 'techne', ID.techne, '2', 1000));
  await queue.enqueue(report('kalonAgain', 'kalon', ID.kalonAgain, '1', 1580));

  // ---- the user's queued message (held messages survive a restart and come back as `Restored · Send`)
  await journal.saveHeld(sessionId, [{id: 'held-0001', sessionId, ownerId: 'logox', windowId: 'logox', text: QUEUED, time: at(1700)}]);

  // ---- the catalog, so `--resume` finds the session
  const sessions = await SessionManager.open(cwd, {home});
  await sessions.touch(sessionId, GOAL);
  await sessions.remember(sessionId);
  return {project: cwd, dataDir, sessionId, planFile: join(cwd, '.logox', 'plans', 'p1.md')};
}

// ---------------------------------------------------------------------------------------------------------------------------------- command line
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2), force = args.includes('--force');
  const homeAt = args.indexOf('--home'), home = homeAt >= 0 ? resolve(args[homeAt + 1] ?? '') : undefined;
  const positional = args.filter((arg, index) => !arg.startsWith('--') && !(homeAt >= 0 && index === homeAt + 1));
  try {
    const result = await seedInboxSample({dir: positional[0] ?? DEFAULT_DIR, force, ...(home ? {home} : {})});
    console.log(`Seeded session ${result.sessionId}\n  project   ${result.project}\n  data      ${result.dataDir}\n  plan      ${result.planFile}\n`);
    console.log(`Open it:\n  cd ${result.project}\n  node ${join(root, 'dist', 'src', 'cli.js')} --resume${home ? '   (with HOME-like data under ' + home + ')' : ''}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
