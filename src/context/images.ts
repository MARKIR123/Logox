import {readdirSync} from 'node:fs';
import {basename, dirname, join, relative} from 'node:path';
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
/** UTF-16 start in the displayed human text. A tag is never authority to open a file. */
export interface ImageAttachment {readonly start: number; readonly number: number}
/** Display only. The recorded user image, never a directory listing or typed tag, establishes identity.
 * Without explicit positions a repeated label is ambiguous; leave it as prose. */
export function replayImageLinks(text: string, images: readonly ImageBlock[] | undefined, dir: string | undefined): ImageAttachment[] | undefined {
  if (!dir || !images?.length) return;
  const numbers = new Set<number>();
  for (const {path} of images) {
    if (!path || relative(dir, dirname(path)) !== '') continue;
    const match = PASTED_IMAGE_FILE.exec(basename(path));
    if (match) numbers.add(Number(match[1]));
  }
  const links: ImageAttachment[] = [];
  for (const number of numbers) {
    const label = pastedImageTag(number), start = text.indexOf(label);
    if (start >= 0 && start === text.lastIndexOf(label)) links.push({number, start});
  }
  return links.length ? validAttachments(text, links) : undefined;
}

export function validAttachments(text: string, refs?: readonly ImageAttachment[]): ImageAttachment[] {
  return (refs ?? []).filter(ref => Number.isSafeInteger(ref.start) && ref.start >= 0 && Number.isSafeInteger(ref.number) &&
    ref.number > 0 && text.startsWith(pastedImageTag(ref.number), ref.start)).sort((a, b) => a.start - b.start);
}
/** The file of pasted image `number` in `dir`, or undefined (synchronous, for rendering and clicks). */
export function pastedImageFile(dir: string, number: number): string | undefined {
  try {
    const file = readdirSync(dir).find(name => PASTED_IMAGE_FILE.exec(name)?.[1] === String(number));
    return file ? join(dir, file) : undefined;
  } catch {return undefined;}
}
/** Explicit paths remain supported. A numbered image requires an attachment at that exact position. */
export async function imageReferences(text: string, pastedDir?: string, attachments?: readonly ImageAttachment[]): Promise<string[]> {
  const {readdir} = await import('node:fs/promises');
  const refs = validAttachments(text, attachments);
  const files = pastedDir && refs.length ? await readdir(pastedDir).catch(() => [] as string[]) : [];
  const paths = [...text.matchAll(/\[image: ([^\]\r\n]+)\]/g)].map(match => ({start: match.index, path: match[1]!.trim()}));
  if (pastedDir) for (const ref of refs) {
    const file = files.find(name => PASTED_IMAGE_FILE.exec(name)?.[1] === String(ref.number));
    if (file) paths.push({start: ref.start, path: join(pastedDir, file)});
  }
  return [...new Set(paths.sort((a, b) => a.start - b.start).map(item => item.path))].filter(path => /\.(?:png|jpe?g|gif|webp)$/i.test(path));
}
/** Loads the images a human message references so they travel with it; a missing or unreadable file stays plain text. */
export async function loadReferencedImages(text: string, pastedDir?: string, attachments?: readonly ImageAttachment[]): Promise<ImageBlock[] | undefined> {
  const {readFile} = await import('node:fs/promises');
  const images: ImageBlock[] = [];
  for (const path of (await imageReferences(text, pastedDir, attachments)).slice(0, MAX_INPUT_IMAGES)) {
    const mimeType = IMAGE_MIMES[path.slice(path.lastIndexOf('.') + 1).toLowerCase()]!;
    try {images.push({data: (await readFile(path)).toString('base64'), mimeType, path});} catch {/* the reference stays text */}
  }
  return images.length ? images : undefined;
}
