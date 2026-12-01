/**
 * Text encodings Read, Edit and Write understand: UTF-8 (with or without BOM), UTF-16 with BOM (LE or BE) and GB18030 (which covers GBK).
 * A file is decoded to a JavaScript string for matching and encoded back the way it was found, so an edit never changes the encoding.
 */
export type TextEncoding = 'utf8' | 'utf16le' | 'utf16be' | 'gb18030';

export interface DecodedText {readonly text: string; readonly encoding: TextEncoding; readonly bom: boolean}

/** Name shown to the model when a file is not UTF-8. */
export const ENCODING_NAMES: Record<TextEncoding, string> = {utf8: 'UTF-8', utf16le: 'UTF-16LE', utf16be: 'UTF-16BE', gb18030: 'GB18030'};

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

function utf16(bytes: Uint8Array, bigEndian: boolean): string {
  if (bytes.length % 2) throw new Error('File is not valid UTF-16 (odd byte count), no changes applied');
  const little = bigEndian ? Buffer.from(bytes).swap16() : Buffer.from(bytes);
  try {return new TextDecoder('utf-16le', {fatal: true, ignoreBOM: true}).decode(little);}
  catch {throw new Error('File is not valid UTF-16, no changes applied');}
}

function gb18030(bytes: Uint8Array): string | undefined {
  try {return new TextDecoder('gb18030', {fatal: true, ignoreBOM: true}).decode(bytes);}
  catch {return undefined;}
}

/** Decodes a text file or throws a short error naming why it cannot be edited. UTF-16 is recognised by its BOM only; other NUL-bearing files are binary. */
export function decodeText(bytes: Uint8Array): DecodedText {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return {text: utf16(buffer.subarray(2), false), encoding: 'utf16le', bom: true};
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return {text: utf16(buffer.subarray(2), true), encoding: 'utf16be', bom: true};
  if (buffer.includes(0)) throw new Error('Binary files are not supported (only UTF-8, UTF-16 with BOM and GB18030 text)');
  const bom = buffer.subarray(0, 3).equals(UTF8_BOM);
  try {return {text: new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bom ? buffer.subarray(3) : buffer), encoding: 'utf8', bom};}
  catch {/* not UTF-8: try GB18030 below */}
  const legacy = gb18030(buffer);
  if (legacy === undefined) throw new Error('File is not valid UTF-8 or GB18030 text, no changes applied');
  return {text: legacy, encoding: 'gb18030', bom: false};
}

/** Never throws: what a file reads as for line bookkeeping (replacement characters where it is not text). */
export function looseText(bytes: Uint8Array): string {
  try {return decodeText(bytes).text;} catch {return Buffer.from(bytes).toString('utf8');}
}

// GB18030 has no encoder in Node. The reverse table is built once from the decoder: every 2-byte sequence and the 4-byte sequences of the BMP.
// Code points above U+FFFF map linearly onto the 4-byte range starting at 0x90308130.
let reverse: Uint32Array | undefined;
function reverseTable(): Uint32Array {
  if (reverse) return reverse;
  const table = new Uint32Array(0x10000), decoder = new TextDecoder('gb18030', {fatal: false, ignoreBOM: true});
  const pair = new Uint8Array(2), quad = new Uint8Array(4);
  const put = (text: string, packed: number): void => {
    if (text.length !== 1 || text === '�') return;
    const code = text.charCodeAt(0);
    if (code >= 0x80 && !table[code]) table[code] = packed;
  };
  for (let a = 0x81; a <= 0xfe; a++) for (let b = 0x40; b <= 0xfe; b++) {
    if (b === 0x7f) continue;
    pair[0] = a; pair[1] = b;
    put(decoder.decode(pair), a * 0x100 + b);
  }
  for (let a = 0x81; a <= 0x84; a++) for (let b = 0x30; b <= 0x39; b++) for (let c = 0x81; c <= 0xfe; c++) for (let d = 0x30; d <= 0x39; d++) {
    quad[0] = a; quad[1] = b; quad[2] = c; quad[3] = d;
    put(decoder.decode(quad), ((a * 0x100 + b) * 0x100 + c) * 0x100 + d);
  }
  return reverse = table;
}

function encodeGb18030(text: string): Buffer {
  const table = reverseTable(), out = Buffer.allocUnsafe(text.length * 4);
  let length = 0;
  const put = (packed: number, size: number): void => {
    for (let shift = size - 1; shift >= 0; shift--) out[length++] = Math.floor(packed / 2 ** (8 * shift)) & 0xff;
  };
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {out[length++] = code; continue;}
    if (code >= 0xd800 && code <= 0xdfff) {
      const next = text.charCodeAt(index + 1);
      if (code > 0xdbff || !(next >= 0xdc00 && next <= 0xdfff)) throw new Error('Content has an unpaired surrogate and cannot be written as GB18030');
      const offset = (code - 0xd800) * 0x400 + (next - 0xdc00);
      out[length++] = 0x90 + Math.floor(offset / 12600); out[length++] = 0x30 + Math.floor(offset / 1260) % 10;
      out[length++] = 0x81 + Math.floor(offset / 10) % 126; out[length++] = 0x30 + offset % 10;
      index++;
      continue;
    }
    const packed = table[code]!;
    if (!packed) throw new Error('Content has a character U+' + code.toString(16).toUpperCase().padStart(4, '0') + ' that GB18030 cannot represent');
    put(packed, packed > 0xffff ? 4 : 2);
  }
  const bytes = Buffer.from(out.subarray(0, length));
  // The table and the linear rule come from a decoder with its own quirks: prove the bytes read back as the text.
  if (gb18030(bytes) !== text) throw new Error('Content cannot be written as GB18030 without changing characters, no changes applied');
  return bytes;
}

/** The inverse of `decodeText`: the bytes of `text` in the given encoding, BOM included when the original had one. */
export function encodeText(text: string, encoding: TextEncoding, bom: boolean): Buffer {
  switch (encoding) {
    case 'utf8': return Buffer.concat([bom ? UTF8_BOM : Buffer.alloc(0), Buffer.from(bom ? text.replace(/^﻿/, '') : text, 'utf8')]);
    case 'utf16le': return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    case 'utf16be': return Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]);
    case 'gb18030': return encodeGb18030(text);
  }
}
