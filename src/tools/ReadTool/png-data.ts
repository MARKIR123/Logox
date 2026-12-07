import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createInflate} from 'node:zlib';

const pngHeader = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const channels: Readonly<Record<number, number>> = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4};
// Adam7 pass origins and strides, in stream order.
const adam7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] as const;

function imageDataLength(bytes: Buffer): number {
  if (bytes.length < 33 || !bytes.subarray(0, pngHeader.length).equals(pngHeader)) return 0;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  const bits = (channels[bytes[25]!] ?? 0) * bytes[24]!;
  const interlace = bytes[28];
  if (!width || !height || !bits || bytes[26] !== 0 || bytes[27] !== 0 || (interlace !== 0 && interlace !== 1)) return 0;
  const scanline = (pixels: number) => 1 + Math.ceil(pixels * bits / 8);
  if (interlace === 0) return scanline(width) * height;
  return adam7.reduce((total, [x, y, dx, dy]) => {
    if (x >= width || y >= height) return total;
    return total + scanline(Math.ceil((width - x) / dx)) * Math.ceil((height - y) / dy);
  }, 0);
}

function* compressedImageData(bytes: Buffer): Iterable<Buffer> {
  let offset = 33;
  while (offset + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + 12 + size;
    if (end > bytes.length) break;
    const kind = bytes.toString('latin1', offset + 4, offset + 8);
    if (kind === 'IDAT') yield bytes.subarray(offset + 8, end - 4);
    if (kind === 'IEND' && size === 0) return;
    offset = end;
  }
  throw new Error('Incomplete PNG chunks');
}

/** Measure inflated scanlines without allocating a pixel buffer or accepting a decoder's zero padding. */
export async function hasCompletePngData(bytes: Buffer): Promise<boolean> {
  const expected = imageDataLength(bytes);
  if (!expected || !Number.isSafeInteger(expected)) return false;
  let length = 0;
  try {
    await pipeline(Readable.from(compressedImageData(bytes)), createInflate(), async output => {
      for await (const chunk of output) {
        length += chunk.length;
        if (length > expected) throw new Error('Unexpected PNG scanline data');
      }
    });
  } catch {return false;}
  return length === expected;
}
