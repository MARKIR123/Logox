import stringWidth from 'string-width';

/** One screen cell as Ink wrote it. `text` is empty for the second column of a wide glyph. */
export interface InkCell {readonly text: string; readonly style: string; readonly bg: string | undefined}

const TOKEN = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[([\d;?]*)([ -/]*)([@-~])|\x1b[78=>]|[^\x1b]+/g;
const ASCII = /^[\x20-\x7e]*$/;
const segmenter = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
const hex = (value: number): string => Math.max(0, Math.min(255, value)).toString(16).padStart(2, '0');

/**
 * A small VT model of what Ink has drawn: the plane replays every Ink write into it, so the cells a theater critter covered over
 * rows Ink owns (menu, pending list, hairline) can be written back exactly when the critter leaves. It models only what Ink emits:
 * relative and absolute cursor moves, erase, SGR and text. It never scrolls, and plane writes never pass through it.
 */
export class InkShadow {
  private rows: (InkCell | undefined)[][] = [];
  private x = 0;
  private y = 0;
  private styles: string[] = [];
  private bg: string | undefined;
  private saved = {x: 0, y: 0};
  private seen = false;

  reset(): void {this.rows = []; this.x = 0; this.y = 0; this.styles = []; this.bg = undefined; this.saved = {x: 0, y: 0};}
  /** Whether the shadow has seen Ink write at all: from then on a row it holds nothing for is blank on screen. */
  has(_y: number): boolean {return this.seen;}
  /** The background colour (`#rrggbb`) Ink painted at a cell, when it is a true colour. */
  bgAt(x: number, y: number): string | undefined {return this.rows[y]?.[x]?.bg;}
  /** The text Ink drew on a row, one string per column (wide glyph tails are empty strings). For tests and diagnostics. */
  textAt(y: number): string {return (this.rows[y] ?? []).map(cell => cell?.text ?? ' ').join('');}

  write(text: string): void {
    this.seen = true;
    for (const token of text.matchAll(TOKEN)) {
      const raw = token[0];
      if (raw.startsWith('\x1b]')) continue;
      if (raw === '\x1b7') {this.saved = {x: this.x, y: this.y}; continue;}
      if (raw === '\x1b8') {this.x = this.saved.x; this.y = this.saved.y; continue;}
      if (token[3]) {this.control(token[1] ?? '', token[3]); continue;}
      if (raw.startsWith('\x1b')) continue;
      this.print(raw);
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
      case 'X': for (let i = 0; i < n; i++) this.setCell(this.y, this.x + i, undefined); break;
      case 'm': this.sgr(params, args); break;
    }
  }

  private eraseLine(mode: number): void {
    const row = this.rows[this.y];
    if (!row) return;
    if (mode === 2) this.rows[this.y] = [];
    else if (mode === 1) for (let i = 0; i <= this.x && i < row.length; i++) row[i] = undefined;
    else row.length = Math.min(row.length, this.x);
  }

  private eraseScreen(mode: number): void {
    if (mode === 2 || mode === 3) {this.rows = []; return;}
    if (mode === 1) {for (let i = 0; i < this.y; i++) this.rows[i] = []; this.eraseLine(1); return;}
    this.eraseLine(0);
    if (this.rows.length > this.y + 1) this.rows.length = this.y + 1;
  }

  private sgr(params: string, args: number[]): void {
    let reset = params === '';
    for (let i = 0; i < args.length; i++) {
      const code = args[i]!;
      if (code === 0) {reset = true; this.bg = undefined;}
      else if (code === 49 || code >= 40 && code <= 47 || code >= 100 && code <= 107) this.bg = undefined;
      else if (code === 48 && args[i + 1] === 2) {this.bg = '#' + [2, 3, 4].map(offset => hex(args[i + offset] ?? 0)).join(''); i += 4;}
      else if ((code === 48 || code === 38) && args[i + 1] === 5) {if (code === 48) this.bg = undefined; i += 2;}
      else if (code === 38 && args[i + 1] === 2) i += 4;
    }
    const sequence = `\x1b[${params}m`;
    if (reset) this.styles = [sequence];
    else this.styles.push(sequence);
  }

  private setCell(y: number, x: number, cell: InkCell | undefined): void {
    const row = this.rows[y] ??= [];
    if (!cell && x >= row.length) return;
    for (let i = row.length; i < x; i++) row[i] = undefined;
    row[x] = cell;
  }

  private print(text: string): void {
    const style = this.styles.join('');
    for (const piece of ASCII.test(text) ? text : [...segmenter.segment(text)].map(part => part.segment)) {
      if (piece === '\r') {this.x = 0; continue;}
      if (piece === '\n' || piece === '\r\n') {this.x = 0; this.y++; continue;}
      if (/^[\x00-\x1f\x7f]/.test(piece)) continue;
      const width = ASCII.test(piece) ? 1 : stringWidth(piece);
      if (!width) continue;
      const row = this.rows[this.y] ??= [];
      // Overwriting half of a wide glyph leaves the other half blank.
      if (row[this.x]?.text === '' && this.x > 0) row[this.x - 1] = undefined;
      if (row[this.x + width]?.text === '') row[this.x + width] = undefined;
      this.setCell(this.y, this.x, {text: piece, style, bg: this.bg});
      for (let i = 1; i < width; i++) this.setCell(this.y, this.x + i, {text: '', style, bg: this.bg});
      this.x += width;
    }
  }

  /**
   * The escape sequence that rewrites one row's first `span` columns as Ink drew them. Cells Ink never painted are written as
   * blanks in `blank` (the plane's canvas fill), with `reset` leading each style change and closing the row.
   */
  paintRow(y: number, span: number, reset: string, blank: string): string {
    const row = this.rows[y] ?? [];
    let out = `\x1b[${y + 1};1H`, current: string | undefined, covered = 0;
    for (let x = 0; x < span; x++) {
      const cell = row[x];
      if (x < covered) continue;
      let text = cell?.text ?? ' ';
      if (text === '') text = ' ';
      else if (stringWidth(text) > 1) {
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
