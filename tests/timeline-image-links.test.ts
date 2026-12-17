import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {pastedImageDir} from '../src/kernel/scratchpad.js';
import {palette} from '../src/tui/appearance/theme.js';
import {actionAt, createBuilder, hoveredCardAt, type SceneRow} from '../src/tui/timeline/scene.js';
import {hoverImageLink, pushImageProse} from '../src/tui/timeline/image-links.js';
import {overlayView, STICKY_ID} from '../src/tui/timeline/timeline-overlay.js';
import {clickTimeline} from '../src/tui/timeline/timeline-click.js';
import {turnHeaderId} from '../src/tui/timeline/fold-id.js';
import {displayWidth} from '../src/tui/terminal/text.js';

function layout(width: number, text: string, start: number) {
  const b = createBuilder(width, null);
  b.pushTurnHeader(turnHeaderId('u'), 'user', undefined, undefined, undefined, true);
  pushImageProse(b, 'u', text, [{number: 2, start}, {number: 4, start: 0}], palette.user);
  b.pushProse('reply', 'answer\n'.repeat(12), palette.fg);
  const sticky = overlayView({rows: b.rows, width, height: 4, anchor: null}).rows[0] as SceneRow;
  return {rows: b.rows.filter(r => r.messageId === 'u'), sticky};
}

test('a real attachment links once in the prompt and overrides sticky navigation only on its own cells', async () => {
  const text = '图 [Image #2]  vs [Image #2] ...';
  const {rows, sticky} = layout(84, text, text.lastIndexOf('['));
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.text, text);
  assert.equal(sticky.messageId, STICKY_ID);
  const sessionId = randomUUID(), dir = pastedImageDir(process.cwd(), sessionId), file = join(dir, 'image-2.png');
  const opened: string[] = [];
  const ctx = {sessionId, imageDir: dir, surfaces: {openImage: (path: string) => opened.push(path)}};
  await mkdir(dir, {recursive: true});
  try {
    await writeFile(file, 'stub'); // created after layout: rendering must not need the file
    for (const row of [rows[0]!, sticky]) {
      const shown = row.segments!.map(s => s.text).join('');
      const col = (offset: number) => row.gutterCols + displayWidth(shown.slice(0, offset));
      const x = col(shown.lastIndexOf('['));
      assert.equal(actionAt(row, col(shown.indexOf('[')))?.kind, row === sticky ? 'jump_message' : undefined);
      assert.equal(actionAt(row, x + 10)?.kind, row === sticky ? 'jump_message' : undefined);
      const action = actionAt(row, x)!;
      assert.equal(action.kind, 'open_image');
      assert.equal(action.imageNumber, 2);
      assert.equal(actionAt(row, x + 9), action);
      assert.equal(hoveredCardAt(row, x), action.foldId);
      const link = row.segments!.find(s => s.imageLink)!;
      assert.equal(link.text, '[Image #2]');
      assert.equal(link.color, palette.link);
      assert.ok(!link.underline);
      const lit = hoverImageLink(row, action.foldId).segments!.find(s => s.imageLink)!;
      assert.equal(lit.bg, row.segments![0]!.bg);
      assert.equal(lit.underline, true);
      clickTimeline(ctx as never, action, row, {} as never);
    }
    assert.deepEqual(opened, [file, file]);
  } finally {await rm(dir, {recursive: true, force: true});}
});

test('hard and soft wraps, tabs, combining marks and CRLF preserve link boundaries', () => {
  const text = 'e\u0301界\t\r\n🎨 [Image #2][Image #2]';
  for (const width of [8, 13, 18, 25, 64]) {
    const {rows} = layout(width, text, text.lastIndexOf('['));
    assert.equal(rows.flatMap(row => row.segments?.filter(s => s.imageLink).map(s => s.text) ?? []).join(''), '[Image #2]');
    assert.equal(rows.flatMap(row => row.hits ?? []).reduce((sum, hit) => sum + hit.endCol - hit.startCol, 0), 10);
  }
});
