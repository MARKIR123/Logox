import {searchFacts} from './tool-fixture.js';
import {recordEdit, recordWrite} from '../src/tools/WriteTool/record.js';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import pngjs from 'pngjs';
import type {ScriptCall} from '../src/runtime/contracts.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import type {SessionViewState} from '../src/tui/app.js';
import {scriptChildId, toolRunFoldId} from '../src/tui/timeline/fold-id.js';

export const cases = ['script', 'timeline', 'approval', 'flows'] as const;
export type CaseName = typeof cases[number];
export const hint = '1 Script · 2 Timeline · 3 Approval · 4 Flows · r Reset · q Quit ↵';
export function caseName(input: string): CaseName | undefined {
  return cases.find((name, i) => input === name || input === String(i + 1));
}

/** A local raster for the real thumbnail and lightbox. No browser or service. */
export async function casePicture(root: string) {
  const png = new pngjs.PNG({width: 96, height: 48});
  for (let y = 0; y < png.height; y++) for (let x = 0; x < png.width; x++) {
    const bar = x % 16 < 12 && y >= [26, 14, 29, 5, 10, 21][Math.floor(x / 16)]!;
    png.data.set(bar ? [52, 162, 130, 255] : [24, 33, 48, 255], 4 * (y * png.width + x));
  }
  const path = join(root, 'chart.png');
  await writeFile(path, pngjs.PNG.sync.write(png));
  return path;
}

function receipt(id: string, name: string, wave: number, args: object, text: string, fields: Partial<ScriptCall> = {}): ScriptCall {
  return {call: {id, name, arguments: JSON.stringify(args)}, wave, text, elapsedMs: 32, state: 'completed', ...fields};
}

/** Each invocation owns only an in-memory store. Even an approved operation
 * settles a synthetic receipt, never a dispatcher, process or permission rule. */
export function createUiCase(name: CaseName, picture: string) {
  const sessionId = randomUUID(), activityId = 'main', ownerId = 'logox';
  const identity = {sessionId, activityId, ownerId};
  const store = new RuntimeStore(), steps = new Steps(store, identity);
  const folds: Record<string, boolean> = {};
  // Follow the live permission card on resize. Completed cases start at the first task.
  const savedView: SessionViewState = {folds, anchors: {logox: name === 'approval' ? null : {messageId: '__top__', line: 0}}};
  store.activities.create({...identity, kind: 'director', title: 'UI cases', status: 'running', stage: '', detail: ''});
  const say = (text: string) => store.message(sessionId, ownerId, 'assistant', text, {activityId});
  const task = (text: string) => {
    store.message(sessionId, 'user', 'user', text, {activityId, inputKind: 'human'});
    say(hint);
  };
  let count = 0;
  const start = (name: string, args: object) => {
    const id = steps.tool({id: 'call-' + ++count, name, arguments: JSON.stringify(args)});
    steps.start(id);
    return id;
  };
  const script = (description: string, code: string, rows: ScriptCall[], output: string, open = true) => {
    const id = start('Script', {description, code});
    steps.script(id, rows);
    steps.finish(id, 'completed', 'Script\n' + output);
    // Keep the example visible when consecutive read-only Scripts share a concise run.
    if (open) folds[toolRunFoldId(id)] = folds[id] = true;
    return id;
  };
  const complete = () => store.activities.update(sessionId, activityId, {status: 'completed'});
  let cancel = (id: string) => store.interactions.cancelActivity(sessionId, id);
  const files = ['axis.ts', 'bars.ts', 'legend.ts', 'scale.ts'];
  const read = (file_path: string, i: number, wave: number, source?: string) =>
    receipt('read-' + i, 'Read', wave, {file_path}, '1: export const width = ' + (10 + i) + ';', {facts: {read: {kind: 'text', offset: 1, lines: 1}}, ...(source ? {dependsOn: [source]} : {})});
  if (name === 'script') {
    task('Review chart rendering and update the labels.');
    script('Read the chart modules', 'const files = await tools.Glob({pattern:"*.ts"});\nawait Promise.all(files.data.paths.map(file_path => tools.Read({file_path})));\nreturn files.data.paths;',
      [receipt('glob', 'Glob', 0, {pattern: '*.ts'}, files.join('\n'), {facts: searchFacts('glob', files.length)}), ...files.map((file, i) => read(file, i, 1, 'glob'))],
      'returned · ' + JSON.stringify(files));
    const serial = script('Check layout rules in order', 'await tools.Read({file_path:"styles.css"});\nawait tools.Grep({pattern:"gap",output_mode:"content"});\nawait tools.Glob({pattern:"*.css"});',
      [read('styles.css', 0, 0), receipt('grep', 'Grep', 1, {pattern: 'gap', output_mode: 'content'}, 'styles.css:3: gap: 4px;', {facts: searchFacts('content', 1)}),
        receipt('list', 'Glob', 2, {pattern: '*.css'}, 'styles.css', {facts: searchFacts('glob', 1)})], 'returned · undefined');
    folds[scriptChildId(serial, 1)] = true;
    const edits = Array.from({length: 12}, (_, i) => {
      const failed = i === 3 || i === 9;
      return receipt('edit-' + i, 'Edit', i, {file_path: 'labels.ts', old_string: 'label' + i, new_string: 'caption' + i},
        failed ? 'No unique match.\nCheck the current labels.' : 'Updated labels.ts',
        failed ? {state: 'failed', disposition: 'error'} : {auto: {decision: 'approved', reason: 'Local edit'},
          facts: {file: recordEdit('labels.ts', 'label' + i, [{start: 0, end: ('label' + i).length}], 'caption' + i)}});
    });
    script('Rename the chart labels', 'for (let i = 0; i < 12; i++) {\n  try { await tools.Edit({file_path:"labels.ts", old_string:"label"+i, new_string:"caption"+i}); }\n  catch (error) { log(i, error.reason); }\n}',
      edits, '3 No unique match.\n9 No unique match.');
    script('Review theme files', 'await Promise.all(Array.from({length:8}, (_,i) => tools.Read({file_path:"theme-"+i+".css"})));',
      Array.from({length: 8}, (_, i) => read('theme-' + i + '.css', i, 0)), 'returned · undefined', false);
    script('Inspect the saved chart', 'const shot = await tools.call("browser_take_screenshot", {});\nawait tools.Grep({pattern:"chart"});\nimage(await tools.Read({file_path:shot.images[0].path}));',
      [receipt('shot', 'mcp', 0, {server: 'playwright', action: 'call', tool: 'browser_take_screenshot', arguments: {}}, '[Image: image/png]', {images: [picture]}),
        receipt('scan', 'Grep', 1, {pattern: 'chart'}, 'chart.ts'),
        receipt('picture', 'Read', 2, {file_path: picture}, '[Image file: chart.png, format: image/png]', {images: [picture], dependsOn: ['shot']})],
      'returned · undefined');
    complete();
  } else if (name === 'flows') {
    say(hint);
    for (const example of flowExamples(picture)) script(example.title, example.code, example.calls, 'returned · undefined');
    complete();
  } else if (name === 'timeline') {
    task('修复图表在窄窗口里的换行，并检查英文和中文标签。');
    say('## Chart labels\nCompare **中文** and `English` at 36 and 88 columns.\n\n| Width | Mode |\n|---|---|\n| 36 | Wrap |\n| 88 | Inline |');
    for (const row of [receipt('glob', 'Glob', 0, {pattern: '*.ts'}, files.join('\n'), {facts: searchFacts('glob', files.length)}), ...files.map((f, i) => read(f, i, 1))]) {
      steps.finish(start(row.call.name, JSON.parse(row.call.arguments)), 'completed', row.call.name + '\n' + row.text);
    }
    say('The label width includes the padding.\n\n```ts\nconst available = width - padding;\n```');
    const editArgs = {file_path: 'packages/charts/src/components/legend/compact/labels/measure-visible-width.ts',
      old_string: 'return width;', new_string: 'const available = width - padding;\nreturn Math.max(0, available);'};
    const edit = start('Edit', editArgs);
    steps.finish(edit, 'completed', 'Edit\nApplied.', undefined, undefined, undefined,
      {file: recordEdit(editArgs.file_path, editArgs.old_string, [{start: 0, end: editArgs.old_string.length}], editArgs.new_string)});
    folds[edit] = true;
    say('Run the width matrix.');
    const check = start('Shell', {command: 'npm test -- chart-labels', description: 'Check chart labels'});
    const lines = Array.from({length: 18}, (_, i) => 'PASS label at ' + (40 + i) + ' columns');
    steps.finish(check, 'failed', ['Shell', 'Exit code: 1', ...lines, 'Error: label overflow at 36 columns', 'Expected 32, received 34'].join('\n'), 'error',
      undefined, undefined, {command: {state: 'exited', exitCode: 1, outputStart: 13}});
    folds[check] = true;
    say('One narrow layout still fails. The Chinese label needs two more cells.');
    complete();
  } else {
    say('Esc → ' + hint);
    const peer = {sessionId, ownerId: 'techne', activityId: 'review'};
    store.activities.create({...peer, kind: 'actor', title: 'Review the chart', taskTitle: 'Review the chart',
      inputKind: 'director', status: 'running', stage: 'Checking the axes', detail: ''});
    store.message(sessionId, peer.ownerId, 'user', 'Check axis labels.', {activityId: peer.activityId, inputKind: 'director'});
    const review = new Steps(store, peer);
    const inspect = review.tool({id: 'axis', name: 'Read', arguments: '{"file_path":"axis.ts"}'});
    review.start(inspect);
    const endReview = (state: 'completed' | 'cancelled') => {
      if (review.get(inspect).state !== 'running') return;
      review.finish(inspect, state, state === 'completed' ? 'Read\n1: export const width = 10;' : 'Read\nCancelled');
      store.activities.update(sessionId, peer.activityId, {status: state});
    };
    cancel = id => id === peer.activityId ? endReview('cancelled') : store.interactions.cancelActivity(sessionId, id);
    const args = {file_path: 'reports/chart.md', content: '# Chart review', description: 'Save the chart report'};
    const check = read('chart.ts', 0, 0);
    const write = receipt('save', 'Write', 1, args, '', {state: 'waiting', waiting: 'Awaiting permission'});
    const id = start('Script', {description: 'Prepare a chart report', code: 'await tools.Read({file_path:"chart.ts"});\nawait tools.Write(' + JSON.stringify(args) + ');'});
    steps.script(id, [check, write]);
    const resume = steps.wait(id, 'Awaiting permission');
    const ticket = store.interactions.open({...identity, scriptCallId: write.call.id, kind: 'permission', title: 'Save report',
      tool: 'Write', arguments: args, reason: 'Offline preview only', mode: 'default'});
    void ticket.result.then(outcome => {
      const cancelled = outcome.status !== 'answered';
      const allowed = !cancelled && outcome.response.kind === 'permission' && outcome.response.decision !== 'deny';
      const state = cancelled ? 'cancelled' : allowed ? 'completed' : 'failed';
      const text = cancelled ? 'Cancelled' : allowed ? 'Report approved' : 'Report denied';
      store.batch(() => {
        endReview('completed');
        resume();
        steps.script(id, [check, {...write, waiting: undefined, text, state,
          ...(allowed ? {facts: {file: recordWrite(args.file_path, args.content, null)}} : {}), disposition: state === 'failed' ? 'denied' : undefined}]);
        steps.finish(id, state, 'Script\n' + text, state === 'failed' ? 'denied' : undefined);
        say(text + ' · Type r and press Enter to try another decision.');
        complete();
      });
    });
  }
  return {name, sessionId, store, savedView, cancel};
}

// Only test code executes these examples. The terminal uses the supplied receipts.
export function flowExamples(picture: string) {
  const glob = (pattern: string, ...paths: string[]) => receipt('files', 'Glob', 0, {pattern}, paths.join('\n'));
  const grep = (pattern: string, path: string, wave = 0) => receipt('hits', 'Grep', wave, {pattern}, path);
  const read = (file_path: string, source: string, wave = 1) => receipt('read-' + file_path, 'Read', wave, {file_path},
    '1: // ' + file_path, {dependsOn: [source]});
  const shot = receipt('shot', 'mcp', 0, {server: 'playwright', action: 'call', tool: 'browser_take_screenshot', arguments: {}},
    '[Image: image/png]', {images: [picture]});
  const preview = receipt('preview', 'Read', 1, {file_path: picture}, '[Image file: chart.png, format: image/png]',
    {images: [picture], dependsOn: ['shot']});
  const locales = ['de', 'en', 'es', 'fr', 'ja', 'zh'].map(lang => 'locales/' + lang + '.ts');
  return [
    {title: 'Review the chart labels', code: `const [shot, files] = await Promise.all([
  tools.call("browser_take_screenshot", {}),
  tools.Glob({pattern:"charts/*.css"})
]);
const paths = [shot.images[0].path, ...files.data.paths];
await Promise.all(paths.map(file_path => tools.Read({file_path})));`,
      calls: [shot, glob('charts/*.css', 'charts/axis.css', 'charts/legend.css'), preview,
        read('charts/axis.css', 'files'), read('charts/legend.css', 'files')]},
    {title: 'Check timeout defaults', code: `const [files, hits] = await Promise.all([
  tools.Glob({pattern:"config/*.ts"}),
  tools.Grep({pattern:"DEFAULT_TIMEOUT"})
]);
await Promise.all([
  tools.Read({file_path:files.data.paths[0]}),
  tools.Read({file_path:hits.data.rows[0].path})
]);`,
      calls: [glob('config/*.ts', 'config/base.ts'), grep('DEFAULT_TIMEOUT', 'net.ts'),
        read('config/base.ts', 'files'), read('net.ts', 'hits')]},
    {title: 'Inspect dark mode', code: `const files = await tools.Glob({pattern:"themes/*.css"});
const [a, b, hits] = await Promise.all([
  ...files.data.paths.map(file_path => tools.Read({file_path})),
  tools.Grep({pattern:"contrastRatio"})
]);
await tools.Read({file_path:hits.data.rows[0].path});`,
      calls: [glob('themes/*.css', 'themes/dark.css', 'themes/dim.css'), read('themes/dark.css', 'files'),
        read('themes/dim.css', 'files'), grep('contrastRatio', 'contrast.ts', 1), read('contrast.ts', 'hits', 2)]},
    {title: 'Check release notes', code: `const files = await tools.Glob({pattern:"notes/*.md"});
try { await tools.Read({file_path:"draft.md"}); } catch {}
await tools.Grep({pattern:"TODO"});
await tools.Read({file_path:files.data.paths[0]});`,
      calls: [glob('notes/*.md', 'notes/release.md'),
        receipt('draft', 'Read', 1, {file_path: 'draft.md'}, 'File not found: draft.md', {state: 'failed', disposition: 'error'}),
        grep('TODO', 'tasks.ts', 2), read('notes/release.md', 'files', 3)]},
    {title: 'Review translations', code: `const [shot, files] = await Promise.all([
  tools.call("browser_take_screenshot", {}),
  tools.Glob({pattern:"locales/*.ts"})
]);
await Promise.all([
  tools.Read({file_path:shot.images[0].path}),
  ...files.data.paths.map(file_path => tools.Read({file_path}))
]);`, calls: [shot, glob('locales/*.ts', ...locales), preview, ...locales.map(path => read(path, 'files'))]},
    {title: 'Verify the export styles', code: `const [shot, files, hits] = await Promise.all([
  tools.call("browser_take_screenshot", {}),
  tools.Glob({pattern:"print/*.css"}),
  tools.Grep({pattern:"downloadChart"})
]);
const paths = [shot.images[0].path, files.data.paths[0], hits.data.rows[0].path];
await Promise.all(paths.map(file_path => tools.Read({file_path})));`,
      calls: [shot, glob('print/*.css', 'print/page.css'), grep('downloadChart', 'export.ts'), preview,
        read('print/page.css', 'files'), read('export.ts', 'hits')]},
    {title: 'Investigate sign-in errors', code: `const [files, hits] = await Promise.all([
  tools.Glob({pattern:"auth/*.ts"}),
  tools.Grep({pattern:"SESSION_EXPIRED"})
]);
await Promise.all([
  tools.Read({file_path:hits.data.rows[0].path}),
  tools.Read({file_path:files.data.paths[0]})
]);`,
      calls: [glob('auth/*.ts', 'auth/login.ts'), grep('SESSION_EXPIRED', 'errors.ts'),
        read('errors.ts', 'hits'), read('auth/login.ts', 'files')]},
  ];
}
