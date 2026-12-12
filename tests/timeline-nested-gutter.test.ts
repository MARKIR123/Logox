import test from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeStore} from '../src/runtime/store.js';
import {Steps} from '../src/runtime/steps.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {appendActorCard, appendAnamnesisCard, createBuilder, resolveRailColor, type SceneRow} from '../src/tui/timeline/scene.js';
import {presentedSegments} from '../src/tui/timeline/row-presentation.js';
import {cells, contentColumns, contentPoint, selectionRange, type ContentSelection} from '../src/tui/timeline/selection.js';
import {extractSelection, rowSelectionBounds} from '../src/tui/timeline/viewport.js';
import {encodeRow} from '../src/tui/terminal/terminal-plane.js';
import {palette} from '../src/tui/appearance/theme.js';
import {quietRail} from '../src/tui/appearance/colors.js';
import {applyThemePreset, loadThemePresets} from '../src/config/theme-presets.js';
import {cast} from '../src/actors/ensemble.js';

loadThemePresets();

test('copy inside a nested actor card at depths 1–3 excludes all gutter glyphs and indents while keeping CJK, emoji, code blocks, and tables intact', () => {
  applyThemePreset('logox-dark');
  const b = createBuilder(100, null, cast, palette.accent);

  appendActorCard(b, {
    id: 'depth1',
    owner: 'kalon',
    task: 'Depth 1 actor',
    status: 'Completed',
    open: true,
    renderBody(d1) {
      b.pushMarkdown('d1-md', [
        'Depth one prose with 中文🙂 wrapping.',
        '',
        '```ts',
        'const n = 1;',
        '```',
        '',
        '| Key | Val |',
        '| --- | --- |',
        '| alpha | 10 |',
      ].join('\n'), b.surfaceColor, d1, cast.kalon!.color);

      // Depth 2: nested inline actor timeline inside Kalon's card
      appendActorCard(b, {
        id: 'depth2',
        owner: 'techne',
        task: 'Depth 2 nested actor',
        status: 'Completed',
        open: true,
        parentFrame: d1,
        renderBody(d2) {
          b.pushProse('d2-prose', 'Depth two prose line.', b.surfaceColor, 'body', d2);

          // Depth 3: nested inline actor timeline inside Techne's card
          appendActorCard(b, {
            id: 'depth3',
            owner: 'aletheia',
            task: 'Depth 3 nested actor',
            status: 'Completed',
            open: true,
            parentFrame: d2,
            renderBody(d3) {
              b.pushProse('d3-prose', 'Depth three leaf with 中文✨.', b.surfaceColor, 'body', d3);
              b.pushOrdinaryCard({
                id: 'd3-tool',
                ownerId: 'aletheia',
                kind: 'Tool',
                title: 'Read(deep.ts)',
                bodyLines: ['export const deep = true;'],
                open: true,
                railColor: b.surfaceColor,
                parentFrame: d3,
              });
            },
          });
        },
      });
    },
  });

  const rows = b.rows;
  const d1Row = rows.find(r => r.messageId === 'd1-md' && r.text.includes('Depth one prose'))!;
  const d2Row = rows.find(r => r.messageId === 'd2-prose')!;
  const d3Row = rows.find(r => r.messageId === 'd3-prose')!;
  const d3ToolBody = rows.find(r => r.messageId === 'd3-tool-body-0')!;
  assert.equal(contentColumns(d1Row), 4, 'depth 1: outer rail (2) + Kalon gutter (2)');
  assert.equal(contentColumns(d2Row), 6, 'depth 2: outer (2) + Kalon (2) + Techne (2)');
  assert.equal(contentColumns(d3Row), 8, 'depth 3: outer (2) + Kalon (2) + Techne (2) + Aletheia (2)');
  assert.equal(contentColumns(d3ToolBody), 10, 'depth 3 tool body: +2 body indent');

  // Dragging strictly across gutter columns yields empty selection and no highlighted gutter cells.
  for (const row of [d1Row, d2Row, d3Row, d3ToolBody]) {
    const idx = rows.indexOf(row);
    const gutterDrag = {anchor: {x: 0, y: idx}, focus: {x: row.gutterCols - 1, y: idx}};
    assert.equal(rowSelectionBounds(row, idx, gutterDrag), null, 'gutter columns are never selectable');
    assert.equal(extractSelection(rows, gutterDrag), '', 'gutter columns never copy');
  }

  // Dragging from column 0 across each individual nested row strips every │ / ▌ / indent glyph.
  for (const [row, expected] of [
    [d1Row, 'Depth one prose with 中文🙂 wrapping.'],
    [d2Row, 'Depth two prose line.'],
    [d3Row, 'Depth three leaf with 中文✨.'],
    [d3ToolBody, 'export const deep = true;'],
  ] as const) {
    const idx = rows.indexOf(row);
    const fullDrag = {anchor: {x: 0, y: idx}, focus: {x: 99, y: idx}};
    const copied = extractSelection(rows, fullDrag);
    assert.equal(copied, expected);
    assert.ok(!/^[│▌ ]/.test(copied), 'no leading rail or indent leaked: ' + JSON.stringify(copied));
    // Visual highlight never paints selectionBg onto any gutter cell.
    const painted = presentedSegments(row, idx, fullDrag);
    const gutterSegs = painted.filter(s => s.text.includes('│'));
    for (const seg of gutterSegs) {
      assert.notEqual(seg.bg, palette.selectionBg, 'nested rail glyph never takes selection background');
    }
  }

  // Multi-row drag across depth 1 -> depth 2 -> depth 3 (including code block and table).
  const startIdx = rows.indexOf(d1Row);
  const endIdx = rows.indexOf(d3ToolBody);
  const crossSel: ContentSelection = {
    anchor: contentPoint(rows, startIdx, 0),
    focus: contentPoint(rows, endIdx, 99),
  };
  const crossCopied = extractSelection(rows, selectionRange(rows, crossSel));
  assert.ok(crossCopied.includes('Depth one prose with 中文🙂 wrapping.'));
  assert.ok(crossCopied.includes('const n = 1;'));
  assert.ok(crossCopied.includes('alpha') && crossCopied.includes('10'), 'table content preserved');
  assert.ok(crossCopied.includes('Depth two prose line.'));
  assert.ok(crossCopied.includes('Depth three leaf with 中文✨.'));
  assert.ok(crossCopied.includes('export const deep = true;'));
  for (const line of crossCopied.split('\n')) {
    // Non-table lines must never start with a timeline rail glyph `│` or `▌`.
    if (!line.includes('alpha') && !line.includes('Key') && !line.includes('──')) {
      assert.ok(!line.startsWith('│') && !line.startsWith('▌'), 'no gutter glyph leaked onto copied line: ' + JSON.stringify(line));
    }
  }

  // Every nested row's level-0 outer rail equals the root timeline's surface colour (Logox accent).
  for (const row of rows) {
    if (row.gutterCols > 0) assert.equal(row.railColor, palette.accent, 'outer rail stays root owner on: ' + row.messageId);
  }
  // And each nested level's own gutter carries its level's owner colour.
  assert.equal(d1Row.prefixSegments?.[0]?.color, quietRail(cast.kalon!.color));
  assert.equal(d2Row.prefixSegments?.[0]?.color, quietRail(cast.kalon!.color));
  assert.equal(d2Row.prefixSegments?.[1]?.color, quietRail(cast.techne!.color));
  assert.equal(d3Row.prefixSegments?.[0]?.color, quietRail(cast.kalon!.color));
  assert.equal(d3Row.prefixSegments?.[1]?.color, quietRail(cast.techne!.color));
  assert.equal(d3Row.prefixSegments?.[2]?.color, quietRail(cast.aletheia!.color));
});

test('rail colour of a peer message in an actor window is the sender colour; so is the Director assignment rail', () => {
  applyThemePreset('logox-dark');
  const store = new RuntimeStore();
  const sessionId = 'rail-owner';
  const kalonColor = cast.kalon!.color;
  assert.notEqual(kalonColor, palette.accent, 'Kalon colour differs from Logox accent');
  assert.notEqual(kalonColor, cast.techne!.color, 'Kalon colour differs from Techne colour');

  store.activities.create({
    sessionId, activityId: 'k1', ownerId: 'kalon', kind: 'actor',
    title: 'Design palette', taskTitle: 'Design palette', status: 'running', stage: 'Working', detail: '',
    inputKind: 'director',
  });
  // Director assignment inside Kalon's window (`Logox · Design palette`)
  const assignId = store.message(sessionId, 'kalon', 'user', 'Build the colour palette and spacing tokens.\nVerify light and dark themes.', {
    activityId: 'k1', inputKind: 'director', source: 'logox', time: 1000,
  });
  // Collaboration message from Techne inside Kalon's window (`Message from Techne`)
  const msgId = store.message(sessionId, 'kalon', 'user', '[Message from techne · Layout ready]\nHero skeleton is complete.\nReady for styling.', {
    activityId: 'k1', inputKind: 'collaboration', source: 'techne', time: 2000,
  });
  store.message(sessionId, 'kalon', 'assistant', 'Applying final palette refinements.', {activityId: 'k1', time: 3000});

  const rows = buildStageRows(store.getSnapshot(), sessionId, 'kalon', 90, {[msgId + '-more']: true, [assignId + '-more']: true}, null);

  // `Logox · Design palette` is the Director's block: its header and every body row carry the Director's rail colour.
  const assignHeader = rows.find(r => r.messageId === assignId)!;
  const assignBody = rows.filter(r => r.messageId === assignId + '-body');
  assert.ok(assignHeader, 'Logox · Design palette header present');
  assert.ok(assignBody.length >= 2, 'assignment body rows present');
  assert.equal(assignHeader.railColor, cast.logox!.color, 'Logox · Design palette header rail is the Director colour');
  for (const row of assignBody) {
    assert.equal(row.railColor, cast.logox!.color, 'Logox · Design palette body rail is the Director colour');
  }

  // A peer message is drawn like a speaker's turn: header and body rows carry the SENDER's (Techne) rail colour.
  const techneColor = cast.techne!.color;
  const msgHeader = rows.find(r => r.messageId === msgId)!;
  const msgBody = rows.filter(r => r.messageId === msgId + '-body');
  assert.ok(msgHeader && msgBody.length > 0, 'peer message header and body present');
  assert.equal(msgHeader.railColor, techneColor, 'peer message header rail equals the sender (Techne)');
  assert.equal(msgHeader.railGlyph, cast.techne!.symbol);
  for (const row of msgBody) assert.equal(row.railColor, techneColor, 'peer message body rail equals the sender (Techne)');
});

test('open actor card and Anamnesis card on Director timeline keep Logox outer rail on every row (including Message from and errors)', () => {
  applyThemePreset('logox-dark');
  const store = new RuntimeStore();
  const sessionId = 'dir-owner';
  store.activities.create({sessionId, activityId: 'd1', ownerId: 'logox', kind: 'director', title: 'Main', status: 'running', stage: 'x', detail: ''});
  store.message(sessionId, 'logox', 'user', 'Run checks.', {activityId: 'd1', inputKind: 'human', time: 1000});
  store.activities.create({
    sessionId, activityId: 'k1', ownerId: 'kalon', kind: 'actor',
    title: 'Polish UI', taskTitle: 'Polish UI', status: 'failed', stage: 'Failed', detail: 'Snapshot mismatch on line 12',
    parentActivityId: 'd1', rootActivityId: 'd1', inputKind: 'director',
  });
  store.message(sessionId, 'kalon', 'user', 'Polish UI', {activityId: 'k1', inputKind: 'director', source: 'logox', time: 1100});
  const collabId = store.message(sessionId, 'kalon', 'user', '[Message from techne · Assets]\nSVG exported.', {activityId: 'k1', inputKind: 'collaboration', source: 'techne', time: 1200});
  const steps = new Steps(store, {sessionId, activityId: 'k1', ownerId: 'kalon'});
  const toolId = steps.tool({id: 'r1', name: 'Read', arguments: JSON.stringify({file_path: 'src/a.ts'})});
  steps.start(toolId);
  steps.finish(toolId, 'completed', 'Read\n1: const ok = true;\n');

  const rows = buildStageRows(store.getSnapshot(), sessionId, 'logox', 100, {k1: true, [collabId + '-more']: true, [toolId]: true}, null);
  const start = rows.findIndex(r => r.messageId === 'k1');
  assert.ok(start >= 0);
  const cardRows = rows.slice(start).filter(r => r.gutterCols > 0);
  assert.ok(cardRows.length >= 6);
  for (const row of cardRows) {
    assert.equal(row.railColor, palette.accent, 'outer rail stays Director accent on every row of failed/collab actor card: ' + row.messageId);
  }

  // Drag-selecting across the entire open actor card on Director timeline produces zero `│` rail glyphs.
  const copied = extractSelection(rows, {anchor: {x: 0, y: start + 1}, focus: {x: 99, y: rows.length - 1}});
  assert.ok(copied.includes('SVG exported.'), 'collaboration body copied');
  assert.ok(copied.includes('Snapshot mismatch on line 12'), 'error body copied');
  for (const line of copied.split('\n')) {
    assert.ok(!line.startsWith('│') && !line.startsWith('▌'), 'no inner rail glyph copied: ' + JSON.stringify(line));
  }

  // Anamnesis card keeps Director outer rail on header AND body rows, with Anamnesis inner gutter.
  const ab = createBuilder(80, null, cast, palette.accent);
  appendAnamnesisCard(ab, {
    id: 'anam-1',
    title: 'Harvested memory',
    status: 'Completed',
    bodyLines: ["Remembered in this project's memory", '• timeline-gutter — never copy rails'],
    open: true,
  });
  for (const row of ab.rows) {
    assert.equal(row.railColor, palette.accent, 'Anamnesis outer rail stays Director accent on: ' + row.messageId);
  }
  const anamBody = ab.rows.find(r => r.messageId.includes('-link-'))!;
  assert.equal(anamBody.segments?.[0]?.color, quietRail(palette.anamnesis), 'Anamnesis inner gutter uses palette.anamnesis');
});

test('lazy selectionCells stay on prototype getter and exclude gutter columns', () => {
  const b = createBuilder(80, null, cast, palette.accent);
  appendActorCard(b, {
    id: 'k-lazy',
    owner: 'kalon',
    task: 'Lazy check',
    status: 'Completed',
    open: true,
    renderBody(inline) {
      b.pushFramedLine('framed-inner', b.surfaceColor, [{text: 'Inner framed text', color: palette.fg}], inline);
    },
  });
  const row = b.rows.find(r => r.messageId === 'framed-inner') as SceneRow;
  assert.ok(row);
  assert.equal(Object.getOwnPropertyDescriptor(row, 'selectionCells'), undefined, 'selectionCells stays lazy prototype getter');
  const contentOffset = row.gutterCols - 2; // 4 - 2 = 2
  const mapped = cells(row);
  assert.ok(mapped.length > 0);
  assert.equal(mapped[0]!.column, contentOffset, 'first content cell starts after nested gutter');
  assert.ok(mapped.every(c => c.column >= contentOffset), 'no gutter cell in selectionCells');
  assert.equal(resolveRailColor(cast.kalon!.color, 'error', true), cast.kalon!.color, 'nested rail always stays host surface');
  assert.equal(resolveRailColor(cast.kalon!.color, 'user', false), palette.user, 'root human rail uses palette.user');
  assert.ok(encodeRow(row, 0, null, 80).includes('Inner framed text'));
});
