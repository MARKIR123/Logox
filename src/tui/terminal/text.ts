import stringWidth from 'string-width';
const segmenter = new Intl.Segmenter('zh', {granularity: 'grapheme'});
const widthCache = new Map<string, number>();
const WIDTH_CACHE_MAX = 4096;

/** Fast terminal display width matching `string-width`: O(n) printable-ASCII fast path + bounded cache for short non-ASCII strings. */
export function displayWidth(text: string): number {
  const len = text.length;
  if (len === 0) return 0;
  let ascii = true;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) {ascii = false; break;}
  }
  if (ascii) return len;
  if (len <= 64) {
    const cached = widthCache.get(text);
    if (cached !== undefined) return cached;
    const width = stringWidth(text);
    if (widthCache.size >= WIDTH_CACHE_MAX) widthCache.clear();
    widthCache.set(text, width);
    return width;
  }
  return stringWidth(text);
}

/** Plain terminal text excludes control sequences; styling belongs to the renderer. */
export function safeText(value: string): string {
  const len = value.length;
  let clean = true;
  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i);
    if ((c < 0x20 && c !== 0x0a && c !== 0x09) || (c >= 0x7f && c <= 0x9f)) {clean = false; break;}
  }
  if (clean) return value;
  return value.replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}
/** Cells of the elapsed-time slot beside a running node (`2:10`, `12:05`, `1h05`). */
export const CLOCK_WIDTH = 5;
/** `2:10`, `12:05`, `1h05`: at most five cells. */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000)), minutes = Math.floor(total / 60), seconds = total % 60;
  if (minutes < 60) return minutes + ':' + String(seconds).padStart(2, '0');
  const hours = Math.floor(minutes / 60);
  return hours >= 100 ? '99h+' : hours + 'h' + String(minutes % 60).padStart(2, '0');
}
export function clipLine(text: string, width: number): string {
  const safe = safeText(text);
  if (width <= 0 || !safe) return '';
  let ascii = true;
  for (let i = 0; i < safe.length; i++) {
    const c = safe.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) {ascii = false; break;}
  }
  if (ascii) return safe.length <= width ? safe : safe.slice(0, width);
  if (displayWidth(safe) <= width) return safe;
  let result = '';
  let used = 0;
  for (const part of segmenter.segment(safe)) {
    const w = displayWidth(part.segment);
    if (used + w > width) break;
    result += part.segment;
    used += w;
  }
  return result;
}

/** Copies a row with patched fields without triggering lazy prototype getters (delegates to `.withPatch` when present). */
export function patchRow<T extends object>(row: T, patch: Partial<T>): T {
  const patchable = row as {withPatch?: (p: Partial<T>) => T};
  if (typeof patchable.withPatch === 'function') return patchable.withPatch(patch);
  return {...row, ...patch};
}
