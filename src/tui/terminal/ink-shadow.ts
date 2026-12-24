import {displayWidth, segmenter} from './text.js';

/** One screen cell as Ink wrote it. `text` is empty for the second column of a wide glyph. */
export interface InkCell {readonly text: string; readonly style: string; readonly bg: string | undefined}

const TOKEN = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[([\d;?]*)([ -/]*)([@-~])|\x1b[78=>]|[^\x1b]+/g;
const SIMPLE = /^[\x20-\x7e─▄]*$/u;
const hex = (value: number): string => Math.max(0, Math.min(255, value)).toString(16).padStart(2, '0');

/**
 * Ink owns the docked rows. Track cursor and rendition across writes, but only materialize cells the perch can cover.
 * Damage describes what the current output transaction actually overwrote, including erases of blank space. Ink uses
 * relative and absolute cursor moves, erase, SGR and text. It never scrolls, and plane writes never pass through it.
 */
export class InkShadow {
  private rows: (InkCell | undefined)[][] = [];
  private x = 0;
  private y = 0;
  // Ink closes individual attributes (39, 49, 22, ...), often never sending SGR 0 during a whole session.
  private readonly styles = new Map<number, string>();
  private readonly damage = new Map<number, {left: number; right: number}>();
  private erasedFrom = Infinity;
  private erasedThrough = -1;
  private first = 0;
  private limit = Infinity;
  private bg: string | undefined;
  private saved = {x: 0, y: 0};
  private seen = false;
  /** Light on the edge of a pane; see `light`. */
  private lit: {readonly y: number; readonly colors: Uint32Array; readonly page: string; readonly cells: WeakMap<InkCell, (InkCell | undefined)[]>} | undefined;

  reset(): void {this.rows = []; this.x = 0; this.y = 0; this.styles.clear(); this.bg = undefined; this.saved = {x: 0, y: 0};}
  /** Where Ink left the cursor. */
  get cursor(): {readonly x: number; readonly y: number} {return {x: this.x, y: this.y};}
  /** The colours and weight Ink left switched on. */
  get rendition(): string {return [...this.styles.values()].join('');}
  /** Whether the shadow has seen Ink write at all: from then on a row it holds nothing for is blank on screen. */
  has(_y: number): boolean {return this.seen;}
  /** The edge can contain an inset. After a partial erase or resize,
   * borrow a surviving cell's rendition for missing columns. Empty means uncoloured. */
  edgeCell(y: number, x: number): InkCell | undefined {
    const row = this.rows[y], cell = row?.[x];
    const edge = (c: InkCell | undefined) => c?.text === '─' || c?.text === '▄';
    return this.toned(edge(cell) ? cell : row?.find(edge), x, y);
  }
  cellAt(x: number, y: number): InkCell | undefined {return this.toned(this.rows[y]?.[x], x, y);}
  /** Ink draws the edge of a pane as `▄` on the plain page. From now on the page half of row `y` has these colours and the edge catches the light, whoever writes the
   * row back. `colors`: the upper halves of all columns, then the lower ones. */
  light(y: number, colors: Uint32Array, page: string): void;
  light(): void;
  light(y?: number, colors?: Uint32Array, page?: string): void {
    if (!colors) this.lit = undefined;
    else if (this.lit?.colors !== colors || this.lit.y !== y || this.lit.page !== page!.toLowerCase()) this.lit = {y: y!, colors, page: page!.toLowerCase(), cells: new WeakMap()};
  }
  private toned(cell: InkCell | undefined, x: number, y: number): InkCell | undefined {
    const {lit} = this;
    if (!cell || lit?.y !== y || cell.text !== '▄' || cell.bg && cell.bg !== lit.page) return cell;
    const half = lit.colors.length / 2;
    if (x >= half) return cell;
    let known = lit.cells.get(cell);
    if (!known) lit.cells.set(cell, known = []);
    if (known[x]) return known[x];
    const color = lit.colors[x]!, below = lit.colors[half + x]!, page = Number.parseInt(lit.page.slice(1), 16), own = /.*\x1b\[38;2;(\d+);(\d+);(\d+)m/s.exec(cell.style);
    const sum = (shift: number, at: number) => Math.max(0, Math.min(255, Number(own![at]) + (below >> shift & 255) - (page >> shift & 255)));
    return known[x] = {text: cell.text, style: `${cell.style}\x1b[48;2;${color >> 16};${color >> 8 & 255};${color & 255}m` + (own ? `\x1b[38;2;${sum(16, 1)};${sum(8, 2)};${sum(0, 3)}m` : ''), bg: '#' + color.toString(16).padStart(6, '0')};
  }
  /** The background colour (`#rrggbb`) Ink painted at a cell, when it is a true colour. */
  bgAt(x: number, y: number): string | undefined {return this.cellAt(x, y)?.bg;}
  /** The text Ink drew on a row, one string per column (wide glyph tails are empty strings). For tests and diagnostics. */
  textAt(y: number): string {return (this.rows[y] ?? []).map(cell => cell?.text ?? ' ').join('');}

  intersects(y: number, x: number, width: number): boolean {
    if (y >= this.erasedFrom || y <= this.erasedThrough) return true;
    const span = this.damage.get(y);
    return !!span && span.left < x + width && span.right > x;
  }

  endFrame(): void {
    this.damage.clear();
    this.erasedFrom = Infinity;
    this.erasedThrough = -1;
  }

  private touch(left: number, right: number): void {
    if (right <= left || this.y >= this.erasedFrom || this.y <= this.erasedThrough) return;
    const span = this.damage.get(this.y);
    if (!span) this.damage.set(this.y, {left, right});
    else {span.left = Math.min(span.left, left); span.right = Math.max(span.right, right);}
  }

  write(text: string, first = 0, limit = Infinity): void {
    this.first = first;
    this.limit = limit;
    this.seen = true;
    for (const token of text.matchAll(TOKEN)) {
      const raw = token[0];
      if (raw.startsWith('\x1b]')) continue;
      if (raw === '\x1b7') {this.saved = {x: this.x, y: this.y}; continue;}
      if (raw === '\x1b8') {this.x = this.saved.x; this.y = this.saved.y; continue;}
      if (token[3]) {this.control(token[1] ?? '', token[3]); continue;}
      if (raw.startsWith('\x1b')) continue;
      for (const piece of raw.split(/(\r\n?|\n)/)) {
        if (piece === '\r') this.x = 0;
        else if (piece === '\n' || piece === '\r\n') {this.x = 0; this.y++;}
        else if (piece) this.print(piece);
      }
    }
  }

  private control(params: string, final: string): void {
    if (params.startsWith('?')) {
      if (final === 'h' && (params === '?1049' || params === '?47')) this.reset();
      return;
    }
    const args = params.split(';').map(value => Number(value) || 0), n = args[0] || 1;
    switch (final) {
      case 'H': case 'f': this.y = n - 1; this.x = (args[1] || 1) - 1; break;
      case 'A': this.y = Math.max(0, this.y - n); break;
      case 'B': this.y += n; break;
      case 'C': this.x += n; break;
      case 'D': this.x = Math.max(0, this.x - n); break;
      case 'E': this.y += n; this.x = 0; break;
      case 'F': this.y = Math.max(0, this.y - n); this.x = 0; break;
      case 'G': this.x = n - 1; break;
      case 'd': this.y = n - 1; break;
      case 'K': this.eraseLine(args[0] ?? 0); break;
      case 'J': this.eraseScreen(args[0] ?? 0); break;
      case 'X': {
        this.touch(this.x, this.x + n);
        this.rows[this.y]?.fill(undefined, this.x, this.x + n);
        break;
      }
      case 'm': this.sgr(args); break;
    }
  }

  private eraseLine(mode: number): void {
    this.touch(mode === 0 ? this.x : 0, mode === 1 ? this.x + 1 : Infinity);
    const row = this.rows[this.y];
    if (!row) return;
    if (mode === 2) this.rows[this.y] = [];
    else if (mode === 1) for (let i = 0; i <= this.x && i < row.length; i++) row[i] = undefined;
    else row.length = Math.min(row.length, this.x);
  }

  private eraseScreen(mode: number): void {
    if (mode === 2 || mode === 3) {this.rows = []; this.erasedFrom = 0; return;}
    if (mode === 1) this.erasedThrough = Math.max(this.erasedThrough, this.y - 1);
    else this.erasedFrom = Math.min(this.erasedFrom, this.y + 1);
    if (mode === 1) {for (let i = 0; i < this.y; i++) this.rows[i] = []; this.eraseLine(1); return;}
    this.eraseLine(0);
    if (this.rows.length > this.y + 1) this.rows.length = this.y + 1;
  }

  private sgr(args: number[]): void {
    for (let i = 0; i < args.length; i++) {
      const code = args[i]!;
      if (!code) {this.styles.clear(); this.bg = undefined; continue;}
      if (code === 22) {this.styles.delete(1); this.styles.delete(2); continue;}
      if (code >= 23 && code <= 29) {this.styles.delete(code - 20); continue;}
      const fg = code >= 30 && code <= 39 || code >= 90 && code <= 97;
      const bg = code >= 40 && code <= 49 || code >= 100 && code <= 107;
      const key = fg ? 38 : bg ? 48 : code;
      if (bg) this.bg = undefined;
      if (code === 39 || code === 49) {this.styles.delete(key); continue;}
      const start = i;
      if (code === 38 || code === 48) {
        if (args[i + 1] === 2) {
          if (bg) this.bg = '#' + [2, 3, 4].map(offset => hex(args[i + offset] ?? 0)).join('');
          i += 4;
        } else if (args[i + 1] === 5) i += 2;
      }
      this.styles.set(key, '\x1b[' + args.slice(start, i + 1).join(';') + 'm');
    }
  }

  private setCell(y: number, x: number, cell: InkCell | undefined): void {
    const row = this.rows[y] ??= [];
    if (!cell && x >= row.length) return;
    for (let i = row.length; i < x; i++) row[i] = undefined;
    row[x] = cell;
  }

  private print(text: string): void {
    const left = this.x;
    if (this.y < this.first || this.y >= this.limit) {
      this.x += SIMPLE.test(text) ? text.length : displayWidth(text);
      this.touch(left, this.x);
      return;
    }
    const style = [...this.styles.values()].join('');
    const simple = SIMPLE.test(text);
    for (const part of simple ? text : segmenter.segment(text)) {
      const piece = typeof part === 'string' ? part : part.segment;
      const width = simple ? 1 : displayWidth(piece);
      if (!width) continue;
      const row = this.rows[this.y] ??= [];
      // Overwriting half of a wide glyph leaves the other half blank.
      if (row[this.x]?.text === '' && this.x > 0) row[this.x - 1] = undefined;
      if (row[this.x + width]?.text === '') row[this.x + width] = undefined;
      this.setCell(this.y, this.x, {text: piece, style, bg: this.bg});
      for (let i = 1; i < width; i++) this.setCell(this.y, this.x + i, {text: '', style, bg: this.bg});
      this.x += width;
    }
    this.touch(left, this.x);
  }

  /**
   * The escape sequence that rewrites a span of columns (including a wide glyph crossing either edge) as Ink drew them. Cells Ink never painted are written as
   * blanks in `blank` (the plane's canvas fill), with `reset` leading each style change and closing the row.
   */
  paintRow(y: number, span: number, reset: string, blank: string, left = 0, right = span, fallback?: Pick<InkCell, 'text' | 'style'>): string {
    if (left >= right) return '';
    const row = this.rows[y] ?? [];
    if (left > 0 && row[left]?.text === '') left--;
    if (right < span && row[right]?.text === '') right++;
    let out = `\x1b[${y + 1};${left + 1}H`, current: string | undefined, covered = 0;
    for (let x = left; x < right; x++) {
      const cell = this.toned(row[x], x, y) ?? fallback;
      if (x < covered) continue;
      let text = cell?.text ?? ' ';
      if (text === '') text = ' ';
      else if (displayWidth(text) > 1) {
        if (row[x + 1]?.text === '' && x + 1 < span) covered = x + 2;
        else text = ' ';
      }
      const key = cell ? cell.style : '\0blank';
      if (key !== current) {out += reset + (cell ? cell.style : blank); current = key;}
      out += text;
    }
    return out + reset;
  }
}
