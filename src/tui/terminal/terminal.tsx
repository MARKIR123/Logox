import {createContext, Profiler, type ReactNode} from 'react';
import {Writable} from 'node:stream';
import {render, type Instance, type RenderOptions} from 'ink';
import {perf} from '../../runtime/perf.js';
import {canvasBg} from '../appearance/colors.js';
import {familyPart} from '../appearance/family.js';
import {drawsGlass, glassAt, pageGround} from '../appearance/page-ground.js';
import {PageGlass} from '../retro/page.js';
import {WATER_MS} from '../retro/water.js';
import {uiSettings} from '../../config/ui-settings.js';
import {palette} from '../appearance/theme.js';
import {subscribeTerminalFocus, terminalFocus} from './focus.js';
import {rgb, TerminalPlane, type PlaneMetrics} from './terminal-plane.js';

export const TerminalPlaneContext = createContext<TerminalPlane | null>(null);
type TerminalStream = NodeJS.WritableStream & {readonly columns?: number; readonly rows?: number; readonly isTTY?: boolean; readonly writableNeedDrain?: boolean};
export interface TerminalOptions extends RenderOptions {
  readonly onHistoryFrame?: (metrics: PlaneMetrics) => void;
  /** The Animations setting. Without it everything may move. */
  readonly motion?: () => boolean;
  /** A replacement TUI can keep the existing alternate buffer across the process boundary. */
  readonly handoff?: {incoming: boolean; outgoing(): boolean};
}

/** Retro Modern docks solid slabs, which run to the edge of the screen. Classic docks lines and words, which end where they end. */
const slabs = familyPart(false, true);
const HOME_ERASE = '\x1b[1;1H\x1b[J';
// Blank canvas row emitted by Ink: empty (transparent / NO_COLOR) or one uniform background fill of spaces.
const BLANK_BG_LINE = /^\x1b\[(?:4[0-7]|10[0-7]|48;5;\d{1,3}|48;2;\d{1,3};\d{1,3};\d{1,3})m +\x1b\[(?:49|0)m$/;
// Pure mode, query, cursor-shape, or OSC controls that touch no screen cells.
const NON_DRAWING_CONTROL = /^(?:\x1b\[\?(?:25|1000|1002|1003|1004|1006|2004|2026|9001)[hl]|\x1b\[\d* q|\x1b\[\?u|\x1b\[[><]\d*u|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))+$/;

function blankHeader(text: string): {readonly line: string; readonly count: number; readonly step: number} | undefined {
  if (!text.startsWith(HOME_ERASE)) return undefined;
  const start = HOME_ERASE.length;
  const nl = text.indexOf('\n', start);
  if (nl < 0) return undefined;
  const line = text.slice(start, nl);
  if (line !== '' && !BLANK_BG_LINE.test(line)) return undefined;
  const step = line + '\n';
  let count = 0, pos = start;
  while (text.startsWith(step, pos)) {count++; pos += step.length;}
  return {line, count, step: step.length};
}

/** One output owner orders Ink writes and the history canvas, without patching Ink internals. */
export function renderTerminal(node: ReactNode, options: TerminalOptions = {}): Instance {
  const terminal: TerminalStream = options.stdout ?? process.stdout;
  if (!options.alternateScreen || options.interactive === false || !terminal.isTTY || options.debug ||
      (options.interactive === undefined && process.env['CI'] && process.env['CI'] !== 'false') ||
      options.isScreenReaderEnabled || process.env['INK_SCREEN_READER'] === 'true') return render(node, options);
  const synchronized = /\x1b\[\?2026[hl]/g;
  let restoration: string[] | undefined;
  let inputFlush = false;
  // Flush pending Ink throttles after a keyboard batch. Otherwise a key arriving just
  // after a wheel or animation update can wait a full extra frame on Windows.
  const flushInput = () => {
    if (inputFlush || cleaned) return;
    inputFlush = true;
    void ink.waitUntilRenderFlush().then(() => {inputFlush = false;}, () => {inputFlush = false;});
  };
  const plane: TerminalPlane = new TerminalPlane(text => {
    if (restoration) restoration.push(text.replace(synchronized, ''));
    else return output.paintPlane(text);
  }, options.onHistoryFrame, text => {plane.observeWrite(terminal.write(text));}, flushInput, terminal);
  let resized = false;
  let glass: PageGlass | undefined;
  const owned = (y: number): boolean => plane.owns(y), beneath = (end: number) => plane.beneath(end), glow = (y: number) => plane.glow(y);
  /** The sea behind a page moves while somebody can see it: motion on, terminal in front. It never waits in line, a busy terminal just skips a picture. */
  let water: ReturnType<typeof setTimeout> | undefined;
  const seen = () => !cleaned && !!glass?.afloat && options.motion?.() !== false && terminalFocus() !== false;
  const flow = () => {
    if (water || !seen()) return;
    water = setTimeout(() => {water = undefined; if (seen() && !terminal.writableNeedDrain) output.stir(); flow();}, WATER_MS);
    water.unref?.();
  };
  let previousDock: string | undefined;
  let previousBlank: string | undefined;
  let previousBlankRows = 0;
  const resetClearBaseline = () => {previousDock = undefined; previousBlank = undefined; previousBlankRows = 0;};
  const output = new class extends Writable {
    private batch: string[] | undefined;
    private cursorShown = false;
    private restoreCell = '';

    // Only cover an empty input cell. Save/restore keeps the real cursor at Ink's
    // insertion point for IMEs, including when a plane tick has no Ink update.
    private softCaret(): string {
      if (!this.cursorShown || !plane.idleComposer || !plane.animatingDock) return '';
      const ink = plane.dockInk, {x, y} = ink.cursor, cell = ink.cellAt(x, y);
      if (y < plane.height || y >= this.rows || x < 0 || x >= this.columns || (cell && cell.text !== ' ')) return '';
      const draw = '\x1b7\x1b[0m' + (cell?.style ?? '');
      this.restoreCell = draw + ' \x1b8';
      const shape = uiSettings().cursor;
      return draw + rgb(palette.user) + (shape === 'Bar |' ? '▏' : shape === 'Underline _' ? '▁' : '█') + '\x1b8';
    }
    releaseCaret(): string {
      if (!this.restoreCell) return '';
      const restore = this.restoreCell;
      this.restoreCell = '';
      return restore + '\x1b[?25h';
    }
    paintPlane(text: string): boolean {
      // The conversation moved without Ink: the glass over its rows moves in the same frame.
      const moved = glass?.moved(this.columns, this.rows, owned, beneath, glow);
      if (moved && text.endsWith('\x1b[?2026l')) text = text.slice(0, -'\x1b[?2026l'.length) + '\x1b7' + moved + '\x1b8\x1b[?2026l';
      if (this.restoreCell) {
        if (!plane.animatingDock || !plane.idleComposer) text += this.releaseCaret();
      } else {
        const caret = this.softCaret();
        if (caret) text = '\x1b[?25l' + caret + text;
      }
      return terminal.write(text);
    }
    stir(): void {
      if (this.batch || restoration || resized) return;
      const moved = glass?.stir(this.columns, this.rows, WATER_MS, owned);
      if (moved) plane.observeWrite(terminal.write('\x1b[?2026h\x1b7' + moved + '\x1b8\x1b[?2026l'));
    }
    // Ink reasserts DECTCEM on colour-only repaints. A redundant show inside
    // DEC 2026 can stall Orca; report only changes to the physical terminal.
    private cursorFrame(text: string, layers: string) {
      const show = '\x1b[?25h', hide = '\x1b[?25l';
      const restore = this.restoreCell;
      this.restoreCell = '';
      if (text.includes('\x1b[?1049')) this.cursorShown = false;
      const wasVisible = this.cursorShown && !restore;
      const hideAt = text.lastIndexOf(hide), showAt = text.lastIndexOf(show);
      if (showAt >= 0 || hideAt >= 0) this.cursorShown = showAt > hideAt;
      const caret = this.softCaret();
      if (caret || restore) {
        const before = wasVisible ? hide : '';
        const after = !caret && this.cursorShown ? show : '';
        return {before, content: restore + text.replace(/\x1b\[\?25[hl]/g, '') + layers + caret, after};
      }
      const redundant = wasVisible && hideAt < 0 && showAt > 0 && text.endsWith(show);
      return {before: '', content: (redundant ? text.slice(0, -show.length) : text) + layers, after: ''};
    }
    /** Ink lays out one column less than the screen has. That last one belongs to nobody and would show the terminal's own ground: carry each docked row into it. */
    private edges(): string {
      const x = this.columns - 1, ink = plane.dockInk;
      let out = '';
      if (!slabs()) return out;
      for (let y = plane.height; x > 0 && y < this.rows; y++) {
        const cell = ink.cellAt(x - 1, y);
        if (!cell || ink.cellAt(x, y) || glassAt(cell.bg)) continue;
        const line = cell.text === '▄' || cell.text === '─';
        if (line || cell.bg) out += `\x1b[${y + 1};${x + 1}H\x1b[0m${cell.style}${line ? cell.text : ' '}`;
      }
      return out && '\x1b7' + out + '\x1b8';
    }
    get isTTY(): boolean {return Boolean(terminal.isTTY);}
    get columns(): number {return terminal.columns ?? 80;}
    get rows(): number {return terminal.rows ?? 24;}
    override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
      // Ink uses a zero-length write as a completion barrier. It damages no cells.
      if (!chunk.length) {done(); return;}
      const text = chunk.toString();
      if (text.includes('\x1b[?2026h') && !this.batch) {this.batch = []; plane.beginOutput();}
      if (this.batch) {
        this.batch.push(text.replace(synchronized, ''));
        if (!text.includes('\x1b[?2026l')) {done(); return;}
        const batch = this.batch.join(''); this.batch = undefined;
        this.commit(batch, done);
      } else this.commit(text, done);
    }
    private commit(text: string, done: (error?: Error | null) => void): void {
      const h = plane.height;
      let inkText = text;
      // Ink sometimes sends a full-height erase + frame even with incrementalRendering enabled.
      // Skip the reserved history when its blank rows match the established canvas fill, then an
      // identical dock through the hairline. Real clears, background/width changes, visible rows
      // inside the reserved region, and partial writes still go through untouched.
      const header = blankHeader(text);
      if (h > 0 && header && header.count >= h) {
        // A shrinking menu exposes more history. Draw the complete frame once,
        // but remember its dock so the very next keystroke can reuse it.
        const sameCanvas = !resized && header.line === previousBlank && previousBlankRows >= h;
        let start = HOME_ERASE.length + h * header.step, y = h;
        const edge = plane.perchEdge;
        let dock: string | undefined;
        if (edge !== undefined && edge >= h) {
          let end = start;
          for (let row = h; row <= edge && end; row++) end = text.indexOf('\n', end) + 1;
          if (end && !/\x1b(?!\[[\d;]*m)/.test(text.slice(start, end))) {
            dock = text.slice(0, end);
            if (dock === previousDock) {start = end; y = edge + 1;}
          }
        }
        previousDock = dock;
        previousBlank = header.line;
        previousBlankRows = header.count;
        if (sameCanvas) inkText = `\x1b[${y + 1};1H\x1b[J` + text.slice(start);
        resized = false;
      } else if (text && !NON_DRAWING_CONTROL.test(text)) {
        previousDock = undefined;
        previousBlank = header?.line;
        previousBlankRows = header?.count ?? 0;
        resized = false;
      }
      plane.beginOutput(); restoration = [];
      try {
        plane.afterInkWrite(inkText); plane.endOutput();
        // Ink and the plane still see their normal lifecycle. Releasing the ConPTY buffer
        // between processes can prevent the next console child from starting (0xc0000142).
        if (options.handoff && inkText.includes('\x1b[?10')) {
          if (options.handoff.incoming) inkText = inkText.replaceAll('\x1b[?1049h', '\x1b[2J\x1b[H');
          // On the alternate buffer an untracked wheel becomes Up/Down during startup.
          // Keep basic SGR tracking without streaming pointer motion until the next mount.
          if (options.handoff.outgoing()) inkText = inkText.replaceAll('\x1b[?1049l', '')
            .replaceAll('\x1b[?1006l', '').replaceAll('\x1b[?1000l', '\x1b[?1000h');
        }
        // Compose known Ink frames once. For unknown controls, keep the original stream and overlay the glass.
        const ground = !options.handoff?.outgoing() && pageGround()().backgroundColor;
        if (!ground || inkText.includes('\x1b[?1049l')) glass = undefined;
        else if (!glass && drawsGlass(inkText)) glass = new PageGlass();
        const whole = glass?.instead(inkText, this.columns, this.rows, owned, beneath, glow);
        const page = whole === undefined ? glass?.after(inkText, this.columns, this.rows, owned, beneath, glow) ?? '' : '';
        if (whole !== undefined) inkText = whole;
        if (!glass?.active) glass = undefined;
        flow();
        // Erased cells take the page's colour, not the terminal's.
        const canvas = canvasBg();
        if (canvas) inkText = inkText.replace(/(?:\x1b\[[\d;]*H)?\x1b\[[02]?J/g, erase => rgb(canvas, true) + erase + '\x1b[49m');
        const {before, content, after} = this.cursorFrame(inkText.replace(synchronized, ''), page + (options.handoff?.outgoing() ? '' : this.edges()) + restoration.join(''));
        restoration = undefined;
        if (content || before || after) plane.observeWrite(terminal.write(before + '\x1b[?2026h' + content + '\x1b[?2026l' + after, done));
        else done();
      } catch (error) {restoration = undefined; done(error instanceof Error ? error : new Error(String(error)));}
    }
    override _final(done: (error?: Error | null) => void): void {
      if (this.batch) {const text = this.batch.join(''); this.batch = undefined; this.commit(text, done);}
      else done();
    }
  }();
  const releaseCaret = () => {const text = output.releaseCaret(); if (text) plane.observeWrite(terminal.write(text));};
  const stopFocus = subscribeTerminalFocus(() => {if (terminalFocus() === false) releaseCaret(); else flow();});
  const resize = () => {releaseCaret(); glass = undefined; resized = true; resetClearBaseline(); plane.resized(); output.emit('resize');};
  terminal.on('resize', resize);
  const stopPerf = perf.acquireMonitor();
  let cleaned = false;
  const cleanup = () => {if (cleaned) return; cleaned = true; clearTimeout(water); stopFocus(); releaseCaret(); stopPerf(); plane.dispose(); terminal.removeListener('resize', resize);};
  const wrap = (content: ReactNode) => {
    const provided = <TerminalPlaneContext.Provider value={plane}>{content}</TerminalPlaneContext.Provider>;
    return perf.active
      ? <Profiler id="terminal" onRender={(_id, phase, actualDuration) => perf.recordRender('react_commit', actualDuration, {phase})}>{provided}</Profiler>
      : provided;
  };
  let ink: Instance;
  try {
    const onRender = options.onRender;
    ink = render(wrap(node), {
      ...options,
      stdout: output,
      ...(perf.active || onRender ? {onRender: metrics => {
        if (perf.active) perf.recordRender('ink_render', metrics.renderTime);
        onRender?.(metrics);
      }} : {}),
    });
  }
  catch (error) {cleanup(); throw error;}
  const exited = ink.waitUntilExit().finally(() => {cleanup(); output.destroy();});
  // Consumers may use unmount without awaiting exit; detach immediately in that case as well.
  return {...ink, rerender: content => ink.rerender(wrap(content)), unmount: () => {cleanup(); ink.unmount();},
    clear: () => {releaseCaret(); resetClearBaseline(); plane.hide(); ink.clear();}, waitUntilExit: () => exited,
    waitUntilRenderFlush: async () => {
      await ink.waitUntilRenderFlush(); plane.flushPending();
      await new Promise<void>((resolve, reject) => terminal.write('', error => error ? reject(error) : resolve()));
    }};
}
