import {lstat, opendir} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {imageReference, ROUTINE_IMAGE_LIMIT} from '../context/images.js';
import {canonicalPath} from '../kernel/scratchpad.js';
import type {ImageBlock} from '../runtime/messages.js';
import {executeRead} from '../tools/ReadTool/ReadTool.js';
import type {ToolResult} from '../tools/types.js';
import {RUN_CODE, SCREENSHOT} from './playwright.js';

const IMAGE = /\.(?:png|jpe?g|webp)$/i;
const SCAN_LIMIT = 1024;
type Stamp = {mtimeNs: bigint; birthtimeNs: bigint; size: bigint; ino: bigint};
type Snapshot = Map<string, Stamp>;

/** Only direct children. A partial baseline could mistake existing pictures for new output, so fail closed. */
export async function snapshotImages(dir: string): Promise<Snapshot | undefined> {
  const files: Snapshot = new Map();
  try {
    let seen = 0;
    for await (const entry of await opendir(dir)) {
      if (++seen > SCAN_LIMIT) return undefined;
      if (!entry.isFile() || !IMAGE.test(entry.name)) continue;
      const path = join(dir, entry.name);
      const info = await lstat(path, {bigint: true});
      if (info.isFile() && info.nlink === 1n) files.set(path, info);
    }
    return files;
  } catch {return undefined;}
}

/** The pinned server returns workspace-relative Markdown links, including for absolute filenames on the same drive. */
function receiptPath(text: string, filename: unknown, cwd: string, scratch: string): string | undefined {
  const result = text.split(/^### /m).slice(1).find(section => /^Result\r?\n/.test(section));
  for (const link of result?.matchAll(/^-?\s*\[[^\r\n]+?\]\(([^\r\n]+\.(?:jpe?g|png|webp))\)\s*$/gim) ?? []) {
    const path = resolve(cwd, link[1]!);
    if (typeof filename === 'string' ? canonicalPath(path) === canonicalPath(filename) : canonicalPath(dirname(path)) === canonicalPath(scratch)) return path;
  }
  return undefined;
}

function changedImages(before: Snapshot, after: Snapshot): string[] {
  return [...after].filter(([path, stamp]) => {
    const old = before.get(path);
    return !old || old.mtimeNs !== stamp.mtimeNs || old.size !== stamp.size || old.ino !== stamp.ino;
  }).sort(([, a], [, b]) => Number(a.mtimeNs - b.mtimeNs || a.birthtimeNs - b.birthtimeNs || a.ino - b.ino))
    .map(([path]) => path);
}

/** Reconcile the saved files with inline blocks once, retaining disk paths for history folding. */
export async function attachPlaywrightImages(result: ToolResult, before: Snapshot | undefined, cwd: string, scratch: string,
  tool: string, filename: unknown): Promise<ToolResult> {
  const after = before && await snapshotImages(scratch);
  const paths = new Set(before && after ? changedImages(before, after) : []);
  // Page text or arbitrary script output must never be able to request a file read.
  if (!result.isError && (tool === SCREENSHOT || (tool !== RUN_CODE && typeof filename === 'string'))) {
    const path = receiptPath(result.text, filename, cwd, scratch);
    if (path && ![...paths].some(item => canonicalPath(item) === canonicalPath(path))) paths.add(path);
  }
  const images: ImageBlock[] = [], notes: string[] = [];
  const inline = [...result.images ?? []];
  let facts = result.facts;
  for (const path of paths) {
    if (images.length >= ROUTINE_IMAGE_LIMIT) {notes.push(imageReference({path})); continue;}
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.nlink !== 1) continue;
      const read = await executeRead({file_path: path}, path);
      const image = read.images?.[0];
      if (!image) continue;
      if (tool === SCREENSHOT && read.facts?.read && !images.length) facts = {...facts, read: read.facts.read};
      const match = inline.findIndex(item => item.data === image.data);
      if (match >= 0) inline.splice(match, 1);
      images.push(image);
    } catch { /* Keep the receipt if Read rejects an incomplete or oversized file. */ }
  }
  images.push(...inline.slice(0, ROUTINE_IMAGE_LIMIT - images.length));
  if (tool === SCREENSHOT && !images.length && !result.isError) {
    return {...result, isError: true, text: 'Screenshot image missing, unreadable or too large. Try a smaller clip.\n' + result.text};
  }
  return {...result, ...(facts ? {facts} : {}), ...(images.length ? {images} : {}), ...(notes.length ? {text: [result.text, ...notes].join('\n')} : {})};
}
