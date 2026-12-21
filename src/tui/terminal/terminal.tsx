import {createContext, Profiler, type ReactNode} from 'react';
import {Writable} from 'node:stream';
import {render, type Instance, type RenderOptions} from 'ink';
import {perf} from '../../runtime/perf.js';
import {TerminalPlane, type PlaneMetrics} from './terminal-plane.js';

export const TerminalPlaneContext = createContext<TerminalPlane | null>(null);
type TerminalStream = NodeJS.WritableStream & {readonly columns?: number; readonly rows?: number; readonly isTTY?: boolean};
export interface TerminalOptions extends RenderOptions {
  readonly onHistoryFrame?: (metrics: PlaneMetrics) => void;
  /** A replacement TUI can keep the existing alternate buffer across the process boundary. */
  readonly handoff?: {incoming: boolean; outgoing(): boolean};
}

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
  const plane = new TerminalPlane(text => {
    if (restoration) restoration.push(text.replace(synchronized, ''));
    else return terminal.write(text);
  }, options.onHistoryFrame, text => {plane.observeWrite(terminal.write(text));}, flushInput, terminal);
  let resized = false;
  let previousDock: string | undefined;
  let previousBlank: string | undefined;
  let previousBlankRows = 0;
  const resetClearBaseline = () => {previousDock = undefined; previousBlank = undefined; previousBlankRows = 0;};
  const output = new class extends Writable {
    private batch: string[] | undefined;
    private cursorShown = false;

    // Ink reasserts DECTCEM after positioning the caret even on colour-only repaints.
    // A redundant show inside DEC 2026 makes Windows Orca wait up to 1 s for a
    // cursor restore. Keep the position and every real transition, including teardown.
    private cursorFrame(text: string): string {
      const show = '\x1b[?25h';
      if (text.includes('\x1b[?1049')) this.cursorShown = false;
      const hideAt = text.lastIndexOf('\x1b[?25l');
      const showAt = text.lastIndexOf(show);
      if (showAt < 0 && hideAt < 0) return text;
      const redundant = this.cursorShown && hideAt < 0 && showAt > 0 && text.endsWith(show);
      this.cursorShown = showAt > hideAt;
      return redundant ? text.slice(0, -show.length) : text;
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
        const content = this.cursorFrame(inkText.replace(synchronized, '')) + restoration.join('');
        restoration = undefined;
        if (content) plane.observeWrite(terminal.write('\x1b[?2026h' + content + '\x1b[?2026l', done));
        else done();
      } catch (error) {restoration = undefined; done(error instanceof Error ? error : new Error(String(error)));}
    }
    override _final(done: (error?: Error | null) => void): void {
      if (this.batch) {const text = this.batch.join(''); this.batch = undefined; this.commit(text, done);}
      else done();
    }
  }();
  const resize = () => {resized = true; resetClearBaseline(); plane.hide(); output.emit('resize');};
  terminal.on('resize', resize);
  const stopPerf = perf.acquireMonitor();
  let cleaned = false;
  const cleanup = () => {if (cleaned) return; cleaned = true; stopPerf(); plane.dispose(); terminal.removeListener('resize', resize);};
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
    clear: () => {resetClearBaseline(); plane.hide(); ink.clear();}, waitUntilExit: () => exited,
    waitUntilRenderFlush: async () => {
      await ink.waitUntilRenderFlush(); plane.flushPending();
      await new Promise<void>((resolve, reject) => terminal.write('', error => error ? reject(error) : resolve()));
    }};
}
