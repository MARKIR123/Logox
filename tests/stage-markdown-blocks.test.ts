import test from 'node:test';
import assert from 'node:assert/strict';
import stringWidth from 'string-width';
import {RuntimeStore} from '../src/runtime/store.js';
import {actionAt, hoveredCardAt, type SceneRow} from '../src/tui/timeline/scene.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {layoutMarkdown} from '../src/tui/timeline/markdown.js';
import {latexToUnicode} from '../src/tui/timeline/latex.js';
import {renderMermaid} from '../src/tui/timeline/mermaid.js';
import {clickTimeline} from '../src/tui/timeline/timeline-click.js';
import type {ShellContext} from '../src/tui/input/shell-context.js';

const texts = (source: string, width: number, copy = true) => layoutMarkdown(source, width, copy).map(row => row.text);
const copyOf = (source: string, width: number) => layoutMarkdown(source, width, true).find(row => row.copy)?.copy;

test('a closed code fence gets a full-width top rule with Copy at its right end and copies the code without fences', () => {
  const rows = layoutMarkdown('before\n```ts\nconst a = 1;\nlet b;\n```\nafter', 30, true);
  assert.equal(rows[1]!.text, '── ts ' + '─'.repeat(17) + ' Copy ─');
  assert.equal(stringWidth(rows[1]!.text), 30);
  assert.deepEqual(rows[1]!.copy, {startCol: 23, endCol: 29, text: 'const a = 1;\nlet b;', label: 'ts'});
  assert.equal(rows[1]!.text.slice(23, 29), ' Copy ');
  assert.ok(rows[1]!.pieces.some(piece => piece.button && piece.text === ' Copy '));
  assert.equal(rows[4]!.text, '─'.repeat(30), 'the closing rule stays plain');
  assert.equal(rows.filter(row => row.copy).length, 1);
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
  assert.equal(layoutMarkdown(source, 40, true)[0]!.text, '── typescript-with-a-long-name ' + '─'.repeat(2) + ' Copy ─');
  const narrow = layoutMarkdown(source, 20, true)[0]!;
  assert.equal(narrow.text, '─'.repeat(13) + ' Copy ─');
  assert.ok(narrow.copy);
  assert.equal(stringWidth(narrow.text), 20);
  for (const width of [9, 5, 1]) {
    const row = layoutMarkdown('```ts\nx\n```', width, true)[0]!;
    assert.equal(row.copy, undefined);
    assert.equal(stringWidth(row.text), width);
  }
  assert.ok(layoutMarkdown('```ts\nx\n```', 10, true)[0]!.copy);
});

test('a table gets a top rule with Copy that yields the original Markdown source', () => {
  const table = '| A | B |\n| --- | --- |\n| 1 | 2 |';
  const rows = layoutMarkdown('intro\n\n' + table + '\n\nend', 40, true);
  const rule = rows.find(row => row.copy?.label === 'table')!;
  assert.equal(rule.text, '── table ' + '─'.repeat(24) + ' Copy ─');
  assert.equal(rule.copy!.text, table);
  assert.equal(rule.noSelect, true);
  assert.equal(layoutMarkdown(table, 40, false).some(row => row.text.includes('table ─')), false);
  assert.equal(copyOf(table, 8), undefined, 'a table too narrow for Copy has no button');
});

test('LaTeX converts to readable Unicode and unknown commands stay as source', () => {
  const cases: [string, string][] = [
    ['\\alpha + \\beta^2', 'α + β²'], ['x_i^2', 'xᵢ²'], ['\\sum_{i=1}^{n} x_i', '∑ᵢ₌₁ⁿ xᵢ'], ['\\int_0^1 f(x)\\,dx', '∫₀¹ f(x) dx'],
    ['\\frac{a}{b}', 'a/b'], ['\\frac{a+b}{c}', '(a+b)/c'], ['\\sqrt{x}', '√x'], ['\\sqrt{x^2+1}', '√(x²+1)'], ['\\sqrt[3]{x}', '³√x'],
    ['x \\le y \\ge z \\neq w', 'x ≤ y ≥ z ≠ w'], ['f: A \\to B', 'f: A → B'], ['a \\cdot b \\times c \\pm d', 'a · b × c ± d'],
    ['\\partial f \\nabla g', '∂ f ∇ g'], ['x \\in S, \\forall y \\exists z', 'x ∈ S, ∀ y ∃ z'], ['\\mathbb{R}', 'ℝ'], ['\\text{if } x > 0', 'if x > 0'],
    ['\\left( \\frac{1}{2} \\right)', '( 1/2 )'], ['\\prod_{k} a_k \\infty', '∏ₖ aₖ ∞'], ['a^{\\alpha}', 'a^α'], ['\\foo{x} \\alpha', '\\foo{x} α'],
    ['e^{i\\pi} + 1 = 0', 'eⁱπ + 1 = 0'.replace('eⁱπ', 'e^(iπ)')], ['a \\\\ b', 'a\nb'], ['\\vec{v}', 'v⃗'],
  ];
  for (const [input, expected] of cases) assert.equal(latexToUnicode(input), expected, input);
});

test('display math becomes a math block whose Copy yields the LaTeX; unclosed math stays plain until it closes', () => {
  const rows = layoutMarkdown('$$\n\\sum_{i=1}^n i = \\frac{n(n+1)}{2}\n$$', 50, true);
  assert.equal(rows[0]!.text, '── math ' + '─'.repeat(35) + ' Copy ─');
  assert.equal(rows[0]!.copy!.text, '\\sum_{i=1}^n i = \\frac{n(n+1)}{2}');
  assert.equal(rows[1]!.text, '∑ᵢ₌₁ⁿ i = (n(n+1))/2');
  assert.equal(rows.at(-1)!.text, '─'.repeat(50));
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
  assert.ok(rows[0]!.text.endsWith(' Copy ─'));
  assert.equal(rows[0]!.copy!.text, chart);
  assert.ok(rows.some(row => row.text.includes('Start') && row.text.includes('Done')));
  assert.ok(rows.some(row => /[┌┐└┘│─]/.test(row.text)));
  assert.equal(rows.at(-1)!.text, '─'.repeat(60));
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
  assert.ok(rule.text.includes(' Copy ─'));
  assert.equal(actionAt(rule, hit.startCol)?.kind, 'copy_text');
  assert.equal(actionAt(rule, hit.endCol - 1)?.kind, 'copy_text');
  assert.equal(actionAt(rule, hit.startCol - 1), undefined);
  assert.equal(actionAt(rule, hit.endCol), undefined);
  assert.equal(hoveredCardAt(rule, hit.startCol + 1), rule.hover!.foldId);
  assert.equal(hoveredCardAt(rule, rule.gutterCols), null);
  const colour = (list: SceneRow[]) => list.find(row => row.hover?.foldId === rule.hover!.foldId)!.segments!.find(segment => segment.text === ' Copy ')!;
  const rest = colour(rows), over = colour(build(rule.hover!.foldId));
  assert.notEqual(rest.color, over.color);
  assert.equal(over.bold, true);
  const {ctx, written, flashed} = clickContext();
  clickTimeline(ctx, actionAt(rule, hit.startCol)!, rule, {x: hit.startCol, y: 0} as never);
  assert.equal(written.length, 1);
  assert.equal(written[0], `\u001b]52;c;${Buffer.from('const a = 1;').toString('base64')}\u0007`);
  assert.deepEqual(flashed, ['Copied code to clipboard']);
  const tableRule = rows.filter(row => row.hits?.some(h => h.action.kind === 'copy_text')).at(-1)!;
  clickTimeline(ctx, actionAt(tableRule, tableRule.hits![0]!.startCol)!, tableRule, {x: 0, y: 0} as never);
  assert.equal(written[1], `\u001b]52;c;${Buffer.from('| A | B |\n| --- | --- |\n| 1 | 2 |').toString('base64')}\u0007`);
  assert.equal(flashed[1], 'Copied table to clipboard');
});
