import test from 'node:test';
import assert from 'node:assert/strict';
import stringWidth from 'string-width';
import {RuntimeStore} from '../src/runtime/store.js';
import {actionAt, hoveredCardAt, type SceneRow} from '../src/tui/timeline/scene.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {borderWithCopy, layoutMarkdown} from '../src/tui/timeline/markdown.js';
import {latexToUnicode} from '../src/tui/timeline/latex.js';
import {renderMermaid} from '../src/tui/timeline/mermaid.js';
import {clickTimeline} from '../src/tui/timeline/timeline-click.js';
import {rowSegments} from '../src/tui/timeline/row-presentation.js';
import {palette} from '../src/tui/appearance/theme.js';
import {viewport, type Anchor} from '../src/tui/timeline/viewport.js';
import type {ShellContext} from '../src/tui/input/shell-context.js';

const texts = (source: string, width: number, copy = true) => layoutMarkdown(source, width, copy).map(row => row.text);
const copyOf = (source: string, width: number) => layoutMarkdown(source, width, true).find(row => row.copy)?.copy;

test('plain history rows preserve source cells across resize and streaming markup', () => {
  const source = '新消息 12';
  const wide = layoutMarkdown(source, 20, true);
  assert.equal(wide.length, 1);
  assert.deepEqual(wide[0]!.cells[0], {column: 0, width: 2, start: 0, end: 1});
  const narrow = layoutMarkdown(source, 6, true);
  assert.equal(narrow.length, 2);
  assert.equal(narrow.at(-1)!.end, source.length);
  assert.equal(layoutMarkdown(source + ' **done**', 20, true)[0]!.pieces.at(-1)!.bold, true);
});

test('long mixed lines keep grapheme source offsets and the Copy hit area at different widths', () => {
  const code = '表格─┬，Ａ。e\u0301👩‍💻'.repeat(12);
  const opening = '```ts\n';
  const source = opening + code + '\n```';
  for (const width of [10, 17, 80, 137]) {
    const rows = layoutMarkdown(source, width, true);
    const rule = rows[0]!;
    assert.equal(stringWidth(rule.text), width);
    assert.equal(rule.copy?.startCol, stringWidth(rule.text.slice(0, -4)));
    assert.equal(rule.copy?.text, code);
    const lines = rows.slice(1, -1);
    assert.equal(lines.map(line => line.text).join(''), code);
    for (const line of lines) {
      let column = 0;
      for (const cell of line.cells) {
        assert.equal(cell.column, column);
        assert.equal(cell.width, stringWidth(source.slice(cell.start, cell.end)));
        column += cell.width;
      }
      assert.equal(column, stringWidth(line.text));
      assert.ok(column <= width);
    }
  }
});

test('a closed code fence gets a full-width top rule with Copy at its right end and copies the code without fences', () => {
  const rows = layoutMarkdown('before\n```ts\nconst a = 1;\nlet b;\n```\nafter', 30, true);
  assert.equal(rows[1]!.text, '── ts ' + '─'.repeat(20) + ' ⧉ ─');
  assert.equal(stringWidth(rows[1]!.text), 30);
  assert.deepEqual(rows[1]!.copy, {startCol: 26, endCol: 29, text: 'const a = 1;\nlet b;', label: 'ts', key: 7});
  assert.equal(rows[1]!.text.slice(26, 29), ' ⧉ ');
  assert.ok(rows[1]!.pieces.some(piece => piece.button && piece.text === ' ⧉ '));
  assert.equal(rows[4]!.text, '─'.repeat(30), 'the closing rule is a plain line');
  assert.equal(rows[4]!.copy, undefined);
  assert.equal(rows[4]!.noSelect, undefined);
  assert.equal(rows.filter(row => row.copy).length, 1, 'one Copy per block, on its top rule');
});

test('without the copy option, and while a fence is unclosed or empty, the rule has no Copy', () => {
  assert.equal(layoutMarkdown('```ts\nx\n```', 20)[0]!.text, '── ts ' + '─'.repeat(14));
  assert.equal(layoutMarkdown('```ts\nx\n```', 20)[0]!.copy, undefined);
  assert.equal(copyOf('```ts\nx = 1', 30), undefined);
  assert.equal(copyOf('```ts\n```', 30), undefined);
  assert.ok(copyOf('```ts\nx = 1\n```', 30));
});

test('a streamed fence gains Copy once it closes, identically to a cold layout', () => {
  const full = 'intro\n```js\nlet a = 1;\nlet b = 2;\n```\ntail';
  for (let length = 1; length <= full.length; length++) layoutMarkdown(full.slice(0, length), 40, true);
  const warm = JSON.parse(JSON.stringify(layoutMarkdown(full, 40, true)));
  for (let k = 0; k < 14; k++) layoutMarkdown('x', 100 + k, true);
  assert.deepEqual(warm, JSON.parse(JSON.stringify(layoutMarkdown(full, 40, true))));
  assert.equal(warm[1].copy.text, 'let a = 1;\nlet b = 2;');
});

test('the rule degrades: the label goes before Copy, and tiny widths carry no Copy', () => {
  const source = '```typescript-with-a-long-name\nx\n```';
  assert.equal(layoutMarkdown(source, 40, true)[0]!.text, '── typescript-with-a-long-name ' + '─'.repeat(5) + ' ⧉ ─');
  const narrow = layoutMarkdown(source, 20, true)[0]!;
  assert.equal(narrow.text, '─'.repeat(16) + ' ⧉ ─');
  assert.ok(narrow.copy);
  assert.equal(stringWidth(narrow.text), 20);
  for (const width of [9, 5, 1]) {
    const row = layoutMarkdown('```ts\nx\n```', width, true)[0]!;
    assert.equal(row.copy, undefined);
    assert.equal(stringWidth(row.text), width);
  }
  assert.ok(layoutMarkdown('```ts\nx\n```', 10, true)[0]!.copy);
});

test('a table has no rule rows: its top border hosts a persistent icon that yields the original Markdown source', () => {
  const table = '| Name | Count |\n| --- | --- |\n| apples | 12 |';
  const rows = layoutMarkdown('intro\n\n' + table + '\n\nend', 40, true);
  const bare = layoutMarkdown('intro\n\n' + table + '\n\nend', 40, false);
  assert.deepEqual(rows.map(row => row.text), bare.map(row => row.text), 'the table layout and selection are untouched');
  assert.equal(rows.filter(row => row.noSelect && row.text.includes('table')).length, 0);
  const top = rows.find(row => row.copy)!;
  assert.equal(top.pieces.map(piece => piece.text).join(''), '┌────────┬──── ⧉ ┐');
  assert.deepEqual(top.copy, {startCol: 14, endCol: 17, text: table, label: 'table', key: 7});
  assert.equal(borderWithCopy(top).map(piece => piece.text).join(''), '┌──────── Copy ⧉ ┐', 'Copy is drawn over the right end of the border');
  assert.equal(stringWidth(borderWithCopy(top).map(piece => piece.text).join('')), stringWidth(top.text));
  const tableRows = rows.filter(row => row.hoverKey === 7);
  assert.equal(tableRows.length, 5,'every row of the table is one hover region');
  assert.equal(rows.filter(row => row.copy).length, 1);
  const narrow = layoutMarkdown('| A | B |\n| --- | --- |\n| 1 | 2 |', 9, true);
  assert.equal(narrow.some(row => row.copy || row.hoverKey !== undefined), false, 'a border too narrow for Copy has none');
  assert.equal(layoutMarkdown(table, 40, false).some(row => row.copy || row.hoverKey !== undefined), false);
});

test('LaTeX converts to readable Unicode and unknown commands stay as source', () => {
  const cases: [string, string][] = [
    ['\\alpha + \\beta^2', 'α + β²'], ['x_i^2', 'xᵢ²'], ['\\sum_{i=1}^{n} x_i', '∑ᵢ₌₁ⁿ xᵢ'], ['\\int_0^1 f(x)\\,dx', '∫₀¹ f(x) dx'],
    ['\\frac{a}{b}', 'a/b'], ['\\frac{a+b}{c}', '(a+b)/c'], ['\\frac{N_{c}}{N_{f}}', 'N_c/N_f'], ['\\frac{30}{14}', '30/14'], ['\\frac{T-H}{\\lVert T-H\\rVert}', '(T-H)/‖T-H‖'],
    ['\\frac{x^2}{2d}', 'x²/2d'], ['\\frac{1}{a b}', '1/(a b)'], ['a^{abcq} + b_{\\text{wheel}}', 'a^abcq + b_wheel'], ['x_{a+b}', 'x_(a+b)'], ['\\hat{u}^{\\perp}', 'û^⊥'],
    ['\\lVert x\\rVert \\| y \\Vert \\lvert z \\rvert \\vert \\mid \\langle a, b \\rangle', '‖x‖ ‖ y ‖ |z| | | ⟨a, b⟩'], ['a\\qquad b\\quad c\\,d\\:e\\;f\\ g~h\\!i', 'a    b  c d e f g hi'],
    ['\\text{rad/s} \\mathrm{m} \\operatorname{tr} \\mathbf{v} \\boldsymbol{w}', 'rad/s m tr v w'], ['\\hat{u} \\bar{x} \\dot{y} \\tilde{z}', 'û x̄ ẏ z̃'],
    ['a\n+\nb', 'a + b'], ['a \\\\[4pt] b', 'a\nb'], ['\\begin{aligned} x &= 1 \\\\ yy &= 22 \\end{aligned}', ' x = 1\nyy = 22'],
    ['\\begin{cases} a & x>0 \\\\ b & x \\le 0 \\end{cases}', '⎧ a  x>0\n⎩ b  x ≤ 0'], ['\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}', '( 1  2 )\n( 3  4 )'],
    ['\\begin{gathered} a \\\\ bbb \\end{gathered}', ' a\nbbb'], ['\\begin{array}{cc} 1 & 2 \\end{array}', '1  2'], ['\\begin{foo} x \\end{foo}', '\\begin{foo} x \\end{foo}'], ['\\sqrt{x}', '√x'], ['\\sqrt{x^2+1}', '√(x²+1)'], ['\\sqrt[3]{x}', '³√x'],
    ['x \\le y \\ge z \\neq w', 'x ≤ y ≥ z ≠ w'], ['f: A \\to B', 'f: A → B'], ['a \\cdot b \\times c \\pm d', 'a · b × c ± d'],
    ['\\partial f \\nabla g', '∂ f ∇ g'], ['x \\in S, \\forall y \\exists z', 'x ∈ S, ∀ y ∃ z'], ['\\mathbb{R}', 'ℝ'], ['\\text{if } x > 0', 'if x > 0'],
    ['\\left( \\frac{1}{2} \\right)', '( 1/2 )'], ['\\prod_{k} a_k \\infty', '∏ₖ aₖ ∞'], ['a^{\\alpha}', 'a^α'], ['\\foo{x} \\alpha', '\\foo{x} α'],
    ['e^{i\\pi} + 1 = 0', 'eⁱπ + 1 = 0'.replace('eⁱπ', 'e^(iπ)')], ['a \\\\ b', 'a\nb'], ['\\vec{v}', 'v⃗'],
  ];
  for (const [input, expected] of cases) assert.equal(latexToUnicode(input).normalize('NFC'), expected.normalize('NFC'), input);
});

test('display math becomes a math block whose Copy yields the LaTeX; unclosed math stays plain until it closes', () => {
  const rows = layoutMarkdown('$$\n\\sum_{i=1}^n i = \\frac{n(n+1)}{2}\n$$', 50, true);
  assert.equal(rows[0]!.text, '── math ' + '─'.repeat(38) + ' ⧉ ─');
  assert.equal(rows[0]!.copy!.text, '\\sum_{i=1}^n i = \\frac{n(n+1)}{2}');
  assert.equal(rows[1]!.text, '∑ᵢ₌₁ⁿ i = n(n+1)/2');
  assert.equal(rows.at(-1)!.text, '─'.repeat(50), 'the closing rule is a plain line');
  assert.equal(rows.at(-1)!.copy, undefined);
  assert.equal(rows.at(-1)!.noSelect, true);
  assert.equal(layoutMarkdown('$$ E = mc^2 $$', 40, true)[1]!.text, 'E = mc²');
  assert.equal(layoutMarkdown('\\[ \\alpha \\]', 40, true)[1]!.text, 'α');
  assert.equal(layoutMarkdown('\\[\n\\beta\n\\]', 40, true)[0]!.copy!.text, '\\beta');
  assert.deepEqual(texts('$$\nx = 1', 40), ['$$', 'x = 1'], 'unclosed stays source');
  assert.deepEqual(texts('$$\nx = 1\n\nnext', 40), ['$$', 'x = 1', '', 'next'], 'a blank line ends the search');
  const full = 'a\n$$\nx^2\n$$\nb';
  for (let length = 1; length <= full.length; length++) layoutMarkdown(full.slice(0, length), 30, true);
  const warm = JSON.parse(JSON.stringify(layoutMarkdown(full, 30, true)));
  for (let k = 0; k < 14; k++) layoutMarkdown('x', 200 + k, true);
  assert.deepEqual(warm, JSON.parse(JSON.stringify(layoutMarkdown(full, 30, true))));
  assert.equal(warm[1].copy.text, 'x^2');
});

test('inline math renders inline and never triggers on prices or inside code', () => {
  assert.deepEqual(texts('Euler: $e^{i\\pi}+1=0$ done', 60), ['Euler: e^(iπ)+1=0 done']);
  assert.deepEqual(texts('Sum $\\alpha\\le\\beta$.', 60), ['Sum α≤β.']);
  assert.deepEqual(texts('\\(x^2\\) and $$y_1$$', 60), ['x² and y₁']);
  for (const plain of ['it costs $5 and $10 today', 'from $5 to $10', '$5 or $ 10', 'pay $5$6', 'a $ b $ c', 'cash \\$5 and \\$6', 'only $5']) assert.deepEqual(texts(plain, 80), [plain].map(text => text), plain);
  assert.deepEqual(texts('use `$x$` and `a $y$ b`', 60), ['use $x$ and a $y$ b']);
  assert.deepEqual(texts('```\n$x$\n```', 30, false).slice(1, 2), ['$x$']);
  assert.equal(layoutMarkdown('$x$', 30, true).some(row => row.copy), false);
});

test('mermaid renders flowcharts and sequence diagrams; failures and wide diagrams fall back to a code block', () => {
  const chart = 'graph LR\n A[Start] --> B[Done]';
  const rows = layoutMarkdown('```mermaid\n' + chart + '\n```', 60, true);
  assert.equal(rows[0]!.text.startsWith('── mermaid ─'), true);
  assert.ok(rows[0]!.text.endsWith(' ⧉ ─'));
  assert.equal(rows[0]!.copy!.text, chart);
  assert.ok(rows.some(row => row.text.includes('Start') && row.text.includes('Done')));
  assert.ok(rows.some(row => /[┌┐└┘│─]/.test(row.text)));
  assert.equal(rows.at(-1)!.text, '─'.repeat(60));
  assert.equal(rows.at(-1)!.copy, undefined);
  assert.ok(rows.every(row => stringWidth(row.text) <= 60));
  assert.ok(rows.slice(1, -1).every(row => row.sourceBlock && row.cells[0]!.start === 0), 'rows map to the whole block');
  const sequence = layoutMarkdown('```mermaid\nsequenceDiagram\n A->>B: hi\n```', 60, true);
  assert.ok(sequence.some(row => row.text.includes('hi')));
  for (const [source, width] of [['pie\n "a": 1', 60], [chart, 12], ['not a diagram at all', 60]] as const) {
    const fallback = layoutMarkdown('```mermaid\n' + source + '\n```', width, true);
    assert.equal(fallback[0]!.copy?.text ?? source, source);
    assert.equal(fallback[1]!.text, source.split('\n')[0], 'the source shows as code');
  }
  assert.equal(renderMermaid(chart, 60), renderMermaid(chart, 60), 'cached by source and width');
  assert.equal(renderMermaid(chart, 5), null);
  assert.deepEqual(texts('```mermaid\ngraph LR\n A --> B', 40).slice(1), ['graph LR', ' A --> B'], 'unclosed stays code while streaming');
});

function clickContext(): {ctx: ShellContext; written: string[]; flashed: string[]} {
  const written: string[] = [], flashed: string[] = [];
  const ctx = {stdout: {write: (text: string) => written.push(text)}, flash: (text: string) => flashed.push(text)} as unknown as ShellContext;
  return {ctx, written, flashed};
}

test('the Copy button is one hit region on the rule: hover highlights it, click copies through OSC 52 and flashes a notice', () => {
  const store = new RuntimeStore();
  const id = store.message('s', 'logox', 'assistant', 'Look:\n```ts\nconst a = 1;\n```\n\n| A | B |\n| --- | --- |\n| 1 | 2 |');
  const build = (hovered: string | null) => buildStageRows(store.getSnapshot(), 's', 'logox', 60, {}, hovered).filter(row => row.messageId === id) as SceneRow[];
  const rows = build(null);
  const rule = rows.find(row => row.hits?.some(hit => hit.action.kind === 'copy_text'))!;
  const hit = rule.hits![0]!;
  assert.ok(rule.text.includes(' ⧉ ─'));
  assert.equal(actionAt(rule, hit.startCol)?.kind, 'copy_text');
  assert.equal(actionAt(rule, hit.endCol - 1)?.kind, 'copy_text');
  assert.equal(actionAt(rule, hit.startCol - 1), undefined);
  assert.equal(actionAt(rule, hit.endCol), undefined);
  assert.equal(hoveredCardAt(rule, hit.startCol + 1), rule.hover!.foldId);
  assert.equal(hoveredCardAt(rule, rule.gutterCols), null);
  const colour = (list: SceneRow[]) => list.find(row => row.hover?.foldId === rule.hover!.foldId)!.segments!.find(segment => segment.text.includes('⧉'))!;
  const rest = colour(rows), over = colour(build(rule.hover!.foldId));
  assert.notEqual(rest.color, over.color);
  assert.equal(over.bold, true);
  const {ctx, written, flashed} = clickContext();
  clickTimeline(ctx, actionAt(rule, hit.startCol)!, rule, {x: hit.startCol, y: 0} as never);
  assert.equal(written.length, 1);
  assert.equal(written[0], `\u001b]52;c;${Buffer.from('const a = 1;').toString('base64')}\u0007`);
  assert.deepEqual(flashed, ['Copied code to clipboard']);
});

const TABLE = '| Name | Count |\n| --- | --- |\n| apples | 12 |';
const tableStore = () => {
  const store = new RuntimeStore();
  const id = store.message('s', 'logox', 'assistant', 'Look:\n\n' + TABLE + '\n\nend');
  return (hovered: string | null, width = 60) => ({id, rows: buildStageRows(store.getSnapshot(), 's', 'logox', width, {}, hovered).filter(row => row.messageId === id) as SceneRow[]});
};

test('a table shows Copy on its top border only while hovered anywhere over it; clicking elsewhere on the table copies nothing', () => {
  const tableScene = tableStore();
  const rest = tableScene(null);
  assert.equal(rest.rows.some(row => row.hits?.some(hit => hit.action.kind === 'copy_text')), true, 'one-click even before a hover redraw');
  assert.equal(rest.rows.some(row => row.text.includes('Copy')), false);
  const tableRows = rest.rows.filter(row => row.hover);
  assert.equal(tableRows.length, 5, 'every table row is one hover region');
  const id = tableRows[0]!.hover!.foldId;
  assert.ok(tableRows.every(row => row.hover!.foldId === id && row.hover!.startCol === row.gutterCols && row.hover!.endCol === row.gutterCols + stringWidth(row.text)));
  const middle = tableRows[3]!;
  assert.equal(hoveredCardAt(middle, middle.gutterCols + 3), id);
  assert.equal(hoveredCardAt(middle, middle.gutterCols - 1), null);
  const lit = tableScene(id).rows;
  const top = lit.find(row => row.text.startsWith('┌'))!;
  assert.equal(top.text, tableRows[0]!.text);
  assert.equal(top.segments!.some(segment => segment.text === ' Copy ⧉ ' && segment.bold === true), true, 'the button appears at once');
  assert.equal(top.segments!.map(segment => segment.text).join('').replace(/^\s*/, '').includes(' Copy ⧉ ┐'), true, 'drawn over the right end of the top border');
  assert.equal(stringWidth(top.segments!.map(segment => segment.text).join('')), stringWidth(rest.rows.find(row => row.text.startsWith('┌'))!.segments!.map(segment => segment.text).join('')), 'the border keeps its width');
  const hit = top.hits![0]!;
  assert.equal(actionAt(top, hit.startCol)?.kind, 'copy_text');
  assert.equal(actionAt(top, hit.startCol - 1), undefined);
  assert.equal(actionAt(top, top.gutterCols + 1), undefined);
  for (const row of lit.filter(row => row !== top && row.hover)) assert.equal(row.hits, undefined, 'clicking elsewhere on the table copies nothing');
  assert.equal(lit.filter(row => row.text.includes('Copy')).length, 0, 'the rows themselves are unchanged');
  const {ctx, written, flashed} = clickContext();
  clickTimeline(ctx, actionAt(top, hit.startCol)!, top, {x: hit.startCol, y: 0} as never);
  assert.equal(written[0], `\u001b]52;c;${Buffer.from(TABLE).toString('base64')}\u0007`);
  assert.deepEqual(flashed, ['Copied table to clipboard']);
});

test('a block message cache follows the hovered table: hover on and off yields different rows, and a different message stays untouched', () => {
  const store = new RuntimeStore();
  const a = store.message('s', 'logox', 'assistant', TABLE), b = store.message('s', 'logox', 'assistant', 'plain');
  const build = (hovered: string | null) => buildStageRows(store.getSnapshot(), 's', 'logox', 60, {}, hovered) as SceneRow[];
  const id = build(null).find(row => row.messageId === a && row.hover)!.hover!.foldId;
  const shown = (rows: SceneRow[]) => rows.filter(row => row.messageId === a).map(row => row.segments?.map(segment => segment.text).join('') ?? row.text).join('\n');
  assert.equal(shown(build(null)).includes('Copy'), false);
  assert.equal(shown(build(id)).includes('Copy'), true);
  assert.equal(shown(build(null)).includes('Copy'), false, 'leaving the table hides the label again');
  assert.ok(build(id).some(row => row.messageId === b));
});

test('a block has one Copy, on its top rule; hovering it lights only the button, never the rules', () => {
  const store = new RuntimeStore();
  const id = store.message('s', 'logox', 'assistant', ['Look:', '```ts', 'const a = 1;', '```', '', '$$', 'x^2', '$$', '', '```mermaid', 'graph LR', ' A[Start] --> B[Done]', '```'].join('\n'));
  const build = (hovered: string | null) => buildStageRows(store.getSnapshot(), 's', 'logox', 60, {}, hovered).filter(row => row.messageId === id) as SceneRow[];
  const buttons = build(null).filter(row => row.hits?.some(hit => hit.action.kind === 'copy_text'));
  assert.equal(buttons.length, 3, 'code, math and mermaid: one button each');
  assert.ok(build(null).filter(row => /^─+$/.test(row.text.trim())).every(row => !row.hover && !row.hits?.length), 'closing rules are inert');
  for (const top of buttons) {
    assert.ok(top.text.endsWith(' ⧉ ─'));
    const lit = build(top.hover!.foldId).find(row => row.hover?.foldId === top.hover!.foldId)!;
    assert.equal(lit.ownHover, true);
    const painted = rowSegments(lit, true);
    const shown = painted.map(segment => segment.text).join('');
    assert.equal(stringWidth(shown), stringWidth(top.text));
    assert.equal(shown.indexOf('⧉'), top.text.indexOf('⧉'));
    assert.deepEqual(lit.hits, top.hits);
    assert.equal(painted.find(segment => segment.text === ' Copy ⧉ ')!.bold, true, 'the button lights');
    assert.ok(painted.filter(segment => /^─+$/.test(segment.text)).every(segment => segment.color === palette.muted), 'the rule stays muted');
    const {ctx, written} = clickContext();
    clickTimeline(ctx, actionAt(top, top.hits![0]!.startCol)!, top, {x: 0, y: 0} as never);
    assert.equal(written.length, 1);
  }
});

const REPLY = String.raw`**公式块**——速度链与两骨 IK：

$$
\begin{aligned}
\omega_{\text{wheel}} &= \omega_{\text{crank}}\cdot\frac{N_{c}}{N_{f}}
= 2.4 \times \frac{30}{14} \approx 5.143\ \text{rad/s} \\[4pt]
V_{\text{ground}} &= \omega_{\text{wheel}}\cdot R
= 5.143 \times 140 = 720\ \text{u/s} \\[4pt]
a &= \frac{L_1^{2}-L_2^{2}+d^{2}}{2d},\qquad
h=\sqrt{L_1^{2}-a^{2}} \\[4pt]
K &= H + a\,\hat{u} + h\,\hat{n},
\qquad \hat{u}=\frac{T-H}{\lVert T-H\rVert},\ \hat{n}=\hat{u}^{\perp}
\end{aligned}
$$

**代码块**——单一速度真源：

${'```'}js
var WHEEL_R     = 140;                   // 胎半径（接触 y=748，轴心 608）
var GEAR        = 30 / 14;               // 牙盘 30T / 飞轮 14T ≈ 2.143
var OMEGA_WHEEL = OMEGA_CRANK * GEAR;    // ≈ 5.143 rad/s
${'```'}

**表格**——验收实测：

| 检查项 | 方法 | 实测 | 判定 |
|---|---|---|---|
| 脚与踏板贴合 | 连续 5.6s 采样踝点 | 偏差 ≤ 0.022 u | 通过 |
| 膝部反关节 | 膝内角叉积符号 | 68.1°–160.2°，全程同向 | 通过 |
| 轮缘与标线 | 线速度比 | 1.000（同为 720 u/s） | 通过 |

**流程图**：

${'```'}mermaid
flowchart LR
  A["Kalon<br/>视觉基座 + rig 骨架"] --> B["Techne<br/>两骨 IK + 速度链"]
  B --> C{"Aletheia<br/>多帧独立验收"}
  C -- "P0 / P1 缺陷" --> B
  C -- "仅 P2 / P3" --> D["Kalon<br/>远腿与鱼的收尾"]
  D --> E["Logox<br/>亲自看帧 + 交付"]
  E --> F["pelican-bike.html<br/>单文件 56 KB"]
${'```'}

Mermaid 需要支持它的渲染器。`;

test('a reply with math, code, table and a CJK diagram never produces a row wider than its width, at any width', () => {
  for (let width = 2; width <= 220; width += width < 30 ? 1 : 7) for (const copy of [true, false]) {
    for (const row of layoutMarkdown(REPLY, width, copy)) assert.ok(stringWidth(row.text) <= width, `width ${width}: ${JSON.stringify(row.text)}`);
  }
});

test('the user\'s aligned block renders as four aligned rows with every command resolved', () => {
  const rows = layoutMarkdown(REPLY, 100, true);
  const start = rows.findIndex(row => row.copy?.label === 'math');
  const math = rows.slice(start + 1, rows.findIndex((row, index) => index > start && /^─+$/.test(row.text)));
  assert.deepEqual(math.map(row => row.text.normalize('NFC')), [
    ' ω_wheel = ω_crank·N_c/N_f = 2.4 × 30/14 ≈ 5.143 rad/s',
    'V_ground = ω_wheel· R = 5.143 × 140 = 720 u/s',
    '       a = (L₁²-L₂²+d²)/2d,    h=√(L₁²-a²)',
    '       K = H + a û + h n̂,    û=(T-H)/‖T-H‖, n̂=û^⊥',
  ]);
  const joined = math.map(row => row.text).join('\n');
  assert.equal(/\\(?:lVert|rVert|begin|end|hat|perp|text|qquad)|\[4pt\]|&/.test(joined), false, 'no known command leaks');
});

test('mermaid lays out wide graphemes in display cells: straight borders, <br/> lines, centred CJK labels, source fallback when too wide', () => {
  const chart = REPLY.match(/```mermaid\n([\s\S]*?)\n```/)![1]!;
  const rows = renderMermaid(chart, 300)!;
  assert.ok(rows, 'renders when it fits');
  const widths = new Set(rows.map(row => stringWidth(row)));
  assert.equal(widths.size, 1, 'every row has the same display width, so borders are straight: ' + [...widths]);
  assert.ok(rows.some(row => row.includes('视觉基座 + rig 骨架')) && rows.some(row => row.includes('Kalon')) && !rows.some(row => row.includes('<br')), '<br/> becomes a second line');
  const box = rows.findIndex(row => row.includes('视觉基座'));
  assert.equal(rows[box]!.indexOf('│'), rows[box - 1]!.indexOf('│'), 'left border aligned');
  assert.equal(renderMermaid(chart, stringWidth(rows[0]!) - 1), null, 'one cell short falls back to source');
  const fallback = layoutMarkdown('```mermaid\n' + chart + '\n```', 100, true);
  assert.equal(fallback[1]!.text, 'flowchart LR');
  assert.ok(layoutMarkdown('```mermaid\n' + chart + '\n```', 300, true).every(row => stringWidth(row.text) <= 300));
  assert.equal(renderMermaid('graph LR\n A["日本語"] --> B[ok]', 80)!.every(row => ![...row].some(char => char.charCodeAt(0) >= 0xe000 && char.charCodeAt(0) <= 0xf8ff)), true, 'no placeholder survives');
});

test('scrolling steps through a math or diagram block instead of snapping back to its first row', () => {
  const store = new RuntimeStore();
  store.message('s', 'logox', 'assistant', REPLY);
  const rows = buildStageRows(store.getSnapshot(), 's', 'logox', 300, {}, null);
  const height = 12, maxStart = rows.length - height;
  assert.ok(maxStart > 10);
  // The same step as `useReading.scroll`: the anchor is taken at the row now on top, and the view resolves it again.
  let anchor: Anchor | null = {messageId: '__top__', line: 0};
  const starts: number[] = [];
  for (let step = 0; step < 60 && anchor; step++) {
    const current = viewport(rows, height, anchor);
    const start = Math.max(0, Math.min(maxStart, current.start + 3));
    let readable = start;
    while (readable < start + height && rows[readable]?.noSelect) readable++;
    const row = rows[readable];
    anchor = start >= maxStart ? null : row ? {messageId: row.messageId, line: row.line, screenOffset: readable - start, ...(row.sourceStart !== undefined ? {sourceOffset: row.sourceStart} : {})} : {messageId: '__top__', line: start};
    starts.push(viewport(rows, height, anchor).start);
  }
  assert.equal(anchor, null, 'wheel steps reach the bottom: ' + starts.join(','));
  assert.deepEqual(starts.slice(0, 4).map((start, index) => start - (index ? starts[index - 1]! : 0)), [3, 3, 3, 3], 'every step advances');
});
