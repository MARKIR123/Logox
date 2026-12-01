import {spawnSync} from 'node:child_process';

/** Turns one output stream's chunks into text. Keeps multi-byte characters that straddle chunks intact. */
export type ChunkDecoder = (chunk: Buffer | string) => string;

// Windows OEM code pages a localized console tool may still write in, mapped to WHATWG decoder labels.
const OEM_LABELS: Readonly<Record<number, string>> = {
  936: 'gbk', 950: 'big5', 932: 'shift_jis', 949: 'euc-kr', 866: 'ibm866', 1251: 'windows-1251', 874: 'windows-874',
  437: 'windows-1252', 850: 'windows-1252', 1252: 'windows-1252', 65001: 'utf-8',
};
let oemLabel: string | undefined;

/** The legacy code page of this Windows console, read once on first need (`chcp`); `windows-1252` when unknown. */
export function legacyLabel(read: () => string = readActiveCodePage): string {
  if (oemLabel) return oemLabel;
  const page = Number(/(\d{3,5})\s*$/.exec(read().trim())?.[1]);
  oemLabel = OEM_LABELS[page] ?? 'windows-1252';
  return oemLabel;
}

function readActiveCodePage(): string {
  try { return spawnSync('cmd.exe', ['/d', '/c', 'chcp'], {encoding: 'latin1', windowsHide: true, timeout: 3_000}).stdout ?? ''; } catch { return ''; }
}

/**
 * UTF-8 first; once a chunk is not valid UTF-8 the stream switches to the console's legacy code page for good.
 * Windows PowerShell 5.1 prints localized parse errors in the OEM code page (GBK on Chinese systems) while
 * everything else arrives as UTF-8, so decoding everything as UTF-8 turns those errors into replacement characters.
 */
export function chunkDecoder(platform: NodeJS.Platform = process.platform, legacy: () => string = legacyLabel): ChunkDecoder {
  const utf8 = new TextDecoder('utf-8', {fatal: true});
  if (platform !== 'win32') {
    const lenient = new TextDecoder('utf-8');
    return chunk => typeof chunk === 'string' ? chunk : lenient.decode(chunk, {stream: true});
  }
  let fallback: TextDecoder | undefined;
  return chunk => {
    if (typeof chunk === 'string') return chunk;
    if (fallback) return fallback.decode(chunk, {stream: true});
    try { return utf8.decode(chunk, {stream: true}); } catch {
      fallback = new TextDecoder(legacy(), {fatal: false});
      return fallback.decode(chunk, {stream: true});
    }
  };
}
