import {readdirSync} from 'node:fs';
import {join} from 'node:path';
import type {ImageBlock, ModelMessage} from '../runtime/messages.js';

/** The text that stands in for an image removed from a request: its file on disk, so the model can Read it again. */
export function imageReference(image: Pick<ImageBlock, 'path'>): string {
  return '[image: ' + (image.path ?? 'not saved') + ']';
}

/** The same message with its images replaced by `[image: <path>]` lines; messages without images are returned as is. */
export function imagesAsText<T extends ModelMessage>(value: T): T {
  if (!('images' in value) || !value.images?.length) return value;
  const {images, ...rest} = value;
  // Tool receipts can already contain these exact lines. Keep missing references, not a second list.
  const present = new Set(value.text.split(/\r?\n/));
  const missing = images.map(imageReference).filter(ref => !present.has(ref));
  return {...rest, text: [value.text, ...missing].join('\n')} as unknown as T;
}

/**
 * Tool-result images a request keeps before the oldest fold to `[image: <path>]` text, down to half, in one saved batch: old screenshots
 * stop riding on every request while the cache breaks only once per batch. Applies below any provider limit and never on append-only protocols.
 */
export const ROUTINE_IMAGE_LIMIT = 12;

export function imageCount(value: ModelMessage): number {
  return 'images' in value ? value.images?.length ?? 0 : 0;
}

const IMAGE_MIMES: Record<string, string> = {png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp'};
/** At most this many images ride on one human message; further references stay text the model can Read. */
const MAX_INPUT_IMAGES = 8;
/** A pasted image's file in the session's pasted-image directory (`src/kernel/scratchpad.ts:pastedImageDir`); `[Image #N]` names `image-<N>.<ext>`. */
export const PASTED_IMAGE_FILE = /^image-(\d+)\.(?:png|jpe?g|gif|webp)$/i;
export function pastedImageTag(number: number): string {
  return `[Image #${number}]`;
}
/** The `[Image #N]` numbers in a text, in order and without repeats. */
export function pastedImageNumbers(text: string): number[] {
  return [...new Set([...text.matchAll(/\[Image #(\d+)\]/g)].map(match => Number(match[1])))];
}
/** The file of pasted image `number` in `dir`, or undefined (synchronous, for rendering and clicks). */
export function pastedImageFile(dir: string, number: number): string | undefined {
  try {
    const file = readdirSync(dir).find(name => PASTED_IMAGE_FILE.exec(name)?.[1] === String(number));
    return file ? join(dir, file) : undefined;
  } catch {return undefined;}
}
/**
 * The images human input references, in order and without repeats: `[Image #N]` tags (pasted or dropped in the composer, resolved in
 * `pastedDir`) and explicit `[image: <path>]` references.
 */
export async function imageReferences(text: string, pastedDir?: string): Promise<string[]> {
  const {readdir} = await import('node:fs/promises');
  let pasted: string[] | undefined;
  const paths: string[] = [];
  for (const match of text.matchAll(/\[Image #(\d+)\]|\[image: ([^\]\r\n]+)\]/g)) {
    if (match[2] !== undefined) {paths.push(match[2].trim()); continue;}
    if (!pastedDir) continue;
    pasted ??= await readdir(pastedDir).catch(() => []);
    const file = pasted.find(name => PASTED_IMAGE_FILE.exec(name)?.[1] === match[1]);
    if (file) paths.push(join(pastedDir, file));
  }
  return [...new Set(paths)].filter(path => /\.(?:png|jpe?g|gif|webp)$/i.test(path));
}
/** Loads the images a human message references so they travel with it; a missing or unreadable file stays plain text. */
export async function loadReferencedImages(text: string, pastedDir?: string): Promise<ImageBlock[] | undefined> {
  const {readFile} = await import('node:fs/promises');
  const images: ImageBlock[] = [];
  for (const path of (await imageReferences(text, pastedDir)).slice(0, MAX_INPUT_IMAGES)) {
    const mimeType = IMAGE_MIMES[path.slice(path.lastIndexOf('.') + 1).toLowerCase()]!;
    try {images.push({data: (await readFile(path)).toString('base64'), mimeType, path});} catch {/* the reference stays text */}
  }
  return images.length ? images : undefined;
}
