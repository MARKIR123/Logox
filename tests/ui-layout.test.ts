import {expandedTint} from '../src/tui/appearance/colors.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import stringWidth from 'string-width';
import {cursorAt, emptyDraft, erase, graphemes, inputViewport, insert, layoutInput, move, moveToLineEdge, moveVertical} from '../src/tui/input/editor.js';
import {buildDemoSceneRows, demoRoles, initialDemoSceneState, type DemoSceneState} from '../src/demo/scene.js';
import {hoveredCardAt} from '../src/tui/timeline/scene.js';
import {ownerSurface} from '../src/tui/appearance/actor-style.js';
import {palette} from '../src/tui/appearance/theme.js';
import {cast} from '../src/actors/ensemble.js';
import {extractSelection} from '../src/tui/timeline/viewport.js';
import {parseSgrMouse} from '../src/tui/terminal/mouse.js';

test('视觉折行保留草稿原文与完整字形，行尾光标不制造额外空行', () => {
  const text = '中文🙂ab\n👨‍👩‍👧‍👦é尾\n';
  const draft = insert(emptyDraft, text);
  const layout = layoutInput(draft, 6);
  assert.equal(draft.text, text);
  assert.equal(layout.cursorRow, layout.lines.length - 1);
  assert.equal(layout.cursorColumn, 0);
  assert.equal(layout.lines.at(-1)!.text, '');
  assert.ok(layout.lines.some(line => line.text.includes('👨‍👩‍👧‍👦')));
  for (const line of layout.lines) {
    assert.ok(stringWidth(line.text) <= 6);
    assert.equal(line.text, graphemes(text).slice(line.start, line.end).join(''));
  }
  const full = layoutInput(insert(emptyDraft, '中文ab'), 6);
  assert.equal(full.lines.length, 1);
  assert.equal(full.cursorColumn, 6);
  const combined = insert(insert(emptyDraft, 'e'), '\u0301');
  assert.equal(combined.cursor, 1);
  assert.equal(erase(combined, true).text, '');
  assert.equal(insert(emptyDraft, '一\r\n二\r三').text, '一\n二\n三');
});

test('折行落在单词之间：放不下的空格留在上一行，标点不落单，每个光标位置都在窗内且能点回来', () => {
  const rows = (text: string, columns: number) => layoutInput({text, cursor: 0}, columns).lines.map(line => line.text);
  assert.deepEqual(rows('the last message ends here', 9), ['the last ', 'message ', 'ends here']);
  assert.deepEqual(rows('one   two', 4), ['one', 'two']);
  assert.deepEqual(rows('supercalifragilistic a', 8), ['supercal', 'ifragili', 'stic a']);
  assert.deepEqual(rows('结论写成一段话，不要列表。', 14), ['结论写成一段', '话，不要列表。']);
  assert.deepEqual(rows('see PR #12', 8), ['see ', 'PR #12']);
  for (const text of ['the last message ends   here ', '中文 mixed，with words。and a_very_long_identifier  \n  indented line here', 'a '.repeat(30)]) for (const columns of [1, 2, 5, 8, 13, 40]) {
    const parts = graphemes(text), {lines} = layoutInput({text, cursor: 0}, columns);
    assert.equal(lines[0]!.start, 0); assert.equal(lines.at(-1)!.end, parts.length);
    for (const [index, line] of lines.entries()) {
      assert.ok(stringWidth(line.text) <= Math.max(2, columns));
      assert.ok(parts.slice(line.start, line.end).join('').startsWith(line.text));
      assert.equal(parts.slice(line.start + graphemes(line.text).length, line.end).join('').trim(), '', 'only spaces go unseen');
      const next = lines[index + 1]; if (next) assert.ok(next.start === line.end || next.start === line.end + 1 && parts[line.end] === '\n');
    }
    for (let cursor = 0; cursor <= parts.length; cursor++) {
      const layout = layoutInput({text, cursor}, columns), line = layout.lines[layout.cursorRow]!;
      assert.ok(layout.cursorColumn <= columns);
      if (columns > 1 && cursor - line.start < graphemes(line.text).length) assert.equal(cursorAt(layout, layout.cursorRow, layout.cursorColumn), cursor);
    }
  }
});

test('上下按视觉行移动，穿过短行后恢复理想列，Home/End 停在当前视觉行', () => {
  const original = {text: 'abcdef\nx\nuvwxyz', cursor: 3};
  const short = moveVertical(original, 1, 10);
  assert.equal(short.cursor, 8);
  const long = moveVertical(short, 1, 10);
  assert.equal(long.cursor, 12);
  assert.equal(moveVertical(moveVertical(long, -1, 10), -1, 10).cursor, 3);
  const wrapped = {text: '一二三四五六', cursor: 4};
  const layout = layoutInput(wrapped, 6);
  assert.equal(layout.cursorRow, 1);
  assert.equal(layout.cursorColumn, 2);
  assert.equal(moveToLineEdge(wrapped, false, 6).cursor, 3);
  assert.equal(moveToLineEdge(wrapped, true, 6).cursor, 6);
  assert.equal(cursorAt(layout, 0, 2), 1);
});

test('输入视口仅在光标越界时滚动；草稿缩短和终端缩放后仍包含光标', () => {
  const draft = insert(emptyDraft, '一\n二\n三\n四\n五\n六\n七');
  const last = layoutInput(draft, 20);
  const view = inputViewport(last, 5);
  assert.equal(view.start, 2);
  assert.equal(view.lines.length, 5);
  const first = inputViewport(layoutInput(move(draft, -Infinity), 20), 5, view.start);
  assert.equal(first.start, 0);
  const inside = inputViewport(layoutInput({...draft, cursor: 6}, 20), 5, 1);
  assert.equal(inside.start, 1);
  const resized = inputViewport(layoutInput(insert(emptyDraft, '中文🙂重复中文🙂重复中文🙂'), 4), 3, 4);
  assert.equal(resized.lines.length, 3);
  assert.equal(inputViewport(layoutInput(emptyDraft, 10), 5, 20).start, 0);
});

test('窄屏保留完整任务与状态；嵌套正文复制只过滤左侧轨道', () => {
  const task = '检查首页的中文标题、emoji 🙂 与 src/components/ProjectCard.tsx 的完整展示，保留全部任务描述。';
  const state: DemoSceneState = {
    ...initialDemoSceneState,
    folds: {'main-aletheia': true, 'main-aletheia-reads': true},
    events: [{id: 1, type: 'dispatch', actor: 'kalon', text: '@kalon ' + task, direction: '（记录任务）', reply: '收到。'}],
  };
  for (const width of [20, 40, 80, 120]) {
    const rows = buildDemoSceneRows(state, width);
    for (const row of rows) {
      const displayed = row.segments ? row.segments.map(s => s.text).join('') :
        (row.prefixSegments?.map(s => s.text).join('') ?? '') + row.text + (row.suffixSegments?.map(s => s.text).join('') ?? '');
      assert.ok(stringWidth(displayed) + (row.railColor ? 2 : 0) <= width, displayed);
    }
    const titleRows = rows.filter(row => row.messageId === 'dispatch-1-task');
    if (titleRows.length) assert.equal(titleRows.map(row => row.text).join(''), task);
    const descriptionRows = rows.filter(row => row.messageId === 'main-aletheia-reads-body-0');
    assert.ok(descriptionRows.every(row => row.gutterCols >= 4));
    const copied = extractSelection(descriptionRows, {anchor: {x: 0, y: 0}, focus: {x: width, y: descriptionRows.length - 1}});
    assert.equal(copied, 'src/pages/index.tsx:18             hero title, tag group and button share one weight; focus is scattered');
    const status = rows.filter(row => row.messageId.startsWith('dispatch-1')).map(row => row.text).join('');
    assert.ok(status.includes('Task received'));
  }
});


test('卡片使用透亮烟熏色与白日梦雾白灰；收起内联工具透出父色，展开独立灰底；选中项只改变标识和文字', () => {
  const denyRows = buildDemoSceneRows(initialDemoSceneState, 99);
  const allowRows = buildDemoSceneRows({...initialDemoSceneState, permissionChoice: 'allow'}, 99);
  const closed = ownerSurface('aletheia', false), open = ownerSurface('aletheia', true);
  assert.ok(closed && open && closed !== open, '角色底色由角色配置推导');
  for (const hex of ['aletheia', 'techne', 'kalon'].map(id => ownerSurface(id, false)!)) {
    const channels = hex.slice(1).match(/../g)!.map(c => Number.parseInt(c, 16));
    assert.ok(channels.every(c => c >= 35 && c <= 130), hex);
  }
  for (const id of ['main-techne-perm-allow', 'main-techne-perm-deny']) {
    const before = denyRows.find(r => r.messageId === id)!;
    const after = allowRows.find(r => r.messageId === id)!;
    assert.equal(before.bg, expandedTint(demoRoles.techne.color));
    assert.equal(after.bg, before.bg);
    assert.deepEqual(before.prefixSegments, after.prefixSegments);
    assert.equal(before.gutterCols, 4);
    const selected = id.endsWith('deny') ? before : after;
    const unselected = selected === before ? after : before;
    assert.ok(selected.text.startsWith('❯ '));
    assert.ok(unselected.text.startsWith('  '));
    assert.equal(selected.segments!.find(s => s.text.includes(id.endsWith('deny') ? 'Deny' : 'Allow'))!.color, demoRoles.techne.color);
    const description = (id.endsWith('deny') ? denyRows : allowRows).find(r => r.messageId === id + '-description')!;
    assert.equal(description.gutterCols, selected.gutterCols + 6);
    assert.equal(description.color, demoRoles.techne.color);
  }
  const question = buildDemoSceneRows({...initialDemoSceneState, permission: 'deny'}, 99);
  const kalonSelection = question.find(r => r.messageId === 'main-kalon-style-minimal')!;
  assert.ok(kalonSelection.text.startsWith('❯ '));
  assert.equal(kalonSelection.segments!.find(s => s.text.includes('Restrained'))!.color, demoRoles.kalon.color);
  const nested = buildDemoSceneRows({...initialDemoSceneState, folds: {'main-aletheia': true}}, 99);
  assert.equal(nested.find(r => r.messageId === 'main-aletheia-reads')!.bg, expandedTint(demoRoles.aletheia.color), 'Actor 内联工具调用不画灰底，直接透出 Actor 底色');
});

test('悬停统一逻辑：默认次要色、悬停主题色、移出恢复，Actor 底色与内层灰底独立', () => {
  const base = buildDemoSceneRows(initialDemoSceneState, 40);
  for (const id of ['main-aletheia', 'main-kalon']) {
    const hovered = buildDemoSceneRows(initialDemoSceneState, 40, id);
    // Hovering only fills the reserved fold-mark cells (` ▸`): the layout and every other cell stay as they were.
    const unmarked = (text: string) => text.replace(/ [▸▾]/g, '  ');
    assert.deepEqual(hovered.map(r => [r.messageId, unmarked(r.text), r.gutterCols, r.action]), base.map(r => [r.messageId, unmarked(r.text), r.gutterCols, r.action]));
    const card = hovered.filter(r => r.hover?.foldId === id);
    assert.equal(card.length, 2, '40 列下折叠卡片无上下封边，仅两行完整标题');
    const roleKey = id === 'main-aletheia' ? 'aletheia' : 'kalon';
    assert.equal(card.find(r => r.messageId === id)!.bg, undefined, '折叠卡片背景完全透明');
    const taskSeg = card.find(r => r.messageId === id + '-task')!.segments!.find(s => s.text.includes('homepage'))!;
    assert.equal(taskSeg.color, cast[roleKey].color);
    assert.equal(taskSeg.bold, true, '悬停统一为窗口色加粗（hoverStyle），不改背景与布局');
    const wideCard = buildDemoSceneRows(initialDemoSceneState, 99, id).filter(r => r.hover?.foldId === id);
    assert.equal(wideCard.length, 1, '宽屏折叠卡片无上下封边，仅单行完整标题');
    assert.equal(wideCard[0]!.bg, undefined, '宽屏折叠卡片背景完全透明');
    for (const row of card) {
      assert.equal(hoveredCardAt(row, 2), id);
      assert.equal(hoveredCardAt(row, 0), null);
      assert.equal(hoveredCardAt(row, 40), null);
    }
    assert.deepEqual(buildDemoSceneRows(initialDemoSceneState, 40, null), base);
    const selection = {anchor: {x: 0, y: 0}, focus: {x: 40, y: base.length - 1}};
    assert.equal(unmarked(extractSelection(hovered, selection)), unmarked(extractSelection(base, selection)));
  }
  for (const id of ['main-thinking', 'main-tool']) {
    const idleRow = base.find(r => r.messageId === id)!;
    assert.equal(hoveredCardAt(idleRow, idleRow.gutterCols), id, '无底色折叠卡同样支持鼠标悬停命中');
    assert.equal(idleRow.segments!.find(s => s.selectionKey?.endsWith(':title'))!.color, palette.muted);
    for (const open of [false, true]) {
      const rows = buildDemoSceneRows({...initialDemoSceneState, folds: {[id]: open}}, 40, id).filter(r => r.messageId.startsWith(id));
      assert.ok(rows.length >= 1);
      if (open) assert.ok(rows.every(r => r.bg === expandedTint(palette.accent)));
      else assert.ok(rows.every(r => !r.bg));
      const headerRow = rows.find(r => r.messageId === id)!;
      assert.equal(headerRow.action?.kind, 'toggle_fold');
      const labelSeg = headerRow.segments!.find(s => s.selectionKey?.endsWith(':title'))!;
      assert.equal(labelSeg.color, palette.accent, '悬停标题使用所属角色主题色');
      const unhovered = buildDemoSceneRows({...initialDemoSceneState, folds: {[id]: open}}, 40, null).find(r => r.messageId === id)!;
      assert.equal(unhovered.segments!.find(s => s.selectionKey?.endsWith(':title'))!.color, open ? palette.fg : palette.muted, '移出后恢复：折叠次要色，展开为正常前景色，不永久高亮');
      assert.equal(labelSeg.bold, true, '无底色卡悬停同样是窗口色加粗');
    }
  }
  const memory = buildDemoSceneRows({...initialDemoSceneState, style: '克制', folds: {'main-memory': true}}, 99);
  // Anamnesis is an ordinary actor card: the actor's own tint when open, its colour on the name, normal text on the body.
  const memoryHead = memory.find(r => r.messageId === 'main-memory')!;
  assert.equal(memoryHead.bg, expandedTint(palette.anamnesis));
  assert.equal(memoryHead.segments!.find(s => s.text.includes('Anamnesis'))!.color, palette.anamnesis);
  assert.equal(memoryHead.action?.kind, 'toggle_fold', 'Anamnesis has no window to switch to, so the card only folds');
  const memoryRows = memory.filter(r => r.messageId.startsWith('main-memory'));
  assert.ok(memoryRows.some(r => r.messageId === 'main-memory-body-0' && (!r.color || r.color === palette.fg)), 'body text keeps the default foreground');
  assert.ok(memoryRows.every(r => !r.segments?.some(s => s.color === '#22262E' || s.bg === '#E4EAF5')), 'no light dream card colours');
  assert.equal(memoryHead.segments!.find(s => s.text.includes('Pending review'))!.color, palette.warning, 'Pending review reads as a warning');
  assert.equal(hoveredCardAt(base.find(r => r.messageId === 'main-techne'), 4), 'main-techne', 'an open card header lights where it clicks');
  assert.ok(parseSgrMouse('\x1b[<16;8;12M\x1b[<16;8;12m').every(event => event.ctrl && event.button === 0));
  assert.deepEqual(parseSgrMouse('\x1b[<35;8;12M\x1b[<32;9;13M').map(e => e.action), ['move', 'drag']);
});
