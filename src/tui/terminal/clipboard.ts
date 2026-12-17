import {execFile} from 'node:child_process';
import {existsSync, statSync} from 'node:fs';
import {copyFile, mkdir, readdir, rename, writeFile} from 'node:fs/promises';
import {dirname, extname, isAbsolute, join} from 'node:path';
import {PASTED_IMAGE_FILE, pastedImageTag, type ImageAttachment} from '../../context/images.js';
import {fileURLToPath} from 'node:url';

/** Read plain text only after an explicit paste gesture. */
export async function readQuestionClipboard(): Promise<string | null> {
  const run = (file: string, args: readonly string[]) => new Promise<string>((resolve, reject) => {
    execFile(file, [...args], {encoding: 'utf8', timeout: 3000, maxBuffer: 128 * 1024, windowsHide: true},
      (error, stdout) => {if (error) reject(new Error('Clipboard text unavailable')); else resolve(stdout);});
  });
  if (process.platform === 'win32') {
    const encoded = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string](Get-Clipboard -Raw)))']);
    return Buffer.from(encoded.trim(), 'base64').toString('utf8') || null;
  }
  if (process.platform === 'darwin') return await run('pbpaste', []) || null;
  for (const [file, args] of [['wl-paste', ['--no-newline', '--type', 'text']], ['xclip', ['-selection', 'clipboard', '-o']], ['xsel', ['--clipboard', '--output']]] as const) {
    try {return await run(file, args) || null;} catch {}
  }
  return null;
}
export const COPY_TOO_LARGE = 'Selection too large to copy';

/** OSC 52 is terminal control traffic. Keep it out of Ink's frame transactions and shadow. */
export function copyToClipboard(ctx: {
  plane: {writeRaw(text: string): void} | null;
  stdout: NodeJS.WritableStream;
  flash(text: string, duration: number, tone: 'warning'): void;
}, text: string): boolean {
  if (Buffer.byteLength(text) > 100 * 1024) {
    ctx.flash(COPY_TOO_LARGE, 3500, 'warning');
    return false;
  }
  const payload = osc52Clipboard(text);
  if (ctx.plane) ctx.plane.writeRaw(payload);
  else ctx.stdout.write(payload);
  return true;
}

export function osc52Clipboard(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`;
}

// Paste gesture (Ctrl+V / Alt+V) in the composer. The clipboard is read in priority files -> image -> text: a screenshot offers only an
// image, a file-manager copy a file list, everything else text. Per-platform readers follow dsh-tui's `utils/clipboard.js`
// (MIT, https://github.com/ccch1mneyyy/dsh-TUI).

/** What a paste gesture found: files copied in a file manager, an image (screenshot) saved to disk, or text. */
export type ClipboardContent =
  | {readonly kind: 'files'; readonly paths: readonly string[]}
  | {readonly kind: 'image'; readonly path: string}
  | {readonly kind: 'text'; readonly text: string};
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp)$/i;
let pasteCounter = 0;

async function imageTarget(dir: string): Promise<string | null> {
  try {await mkdir(dir, {recursive: true});} catch {return null;}
  return join(dir, `paste-${Date.now().toString(36)}-${++pasteCounter}.png`);
}
function runText(file: string, args: readonly string[]): Promise<string | null> {
  return new Promise(resolve => {
    execFile(file, [...args], {encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024 * 1024, windowsHide: true},
      (error, stdout) => resolve(error ? null : stdout)).unref();
  });
}
function runBuffer(file: string, args: readonly string[]): Promise<Buffer | null> {
  return new Promise(resolve => {
    execFile(file, [...args], {encoding: 'buffer', timeout: 5000, maxBuffer: 64 * 1024 * 1024, windowsHide: true},
      (error, stdout) => resolve(error || !stdout.length ? null : stdout)).unref();
  });
}

/** One PowerShell run: files, else the image saved as PNG, else the text (base64, so lines and CJK survive the stdout parse). */
function windowsScript(imagePath: string | null): string {
  return [
    "$ErrorActionPreference='SilentlyContinue'",
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
    `$imagePath=${imagePath === null ? "''" : `'${imagePath.replace(/'/g, "''")}'`}`,
    '$files=$null',
    'try { $files = Get-Clipboard -Format FileDropList -ErrorAction Stop } catch {}',
    'if($files){foreach($f in $files){Write-Output ("FILE:"+$f.FullName)}}',
    '$saved=$false',
    "if(-not $files -and $imagePath -ne ''){try { Add-Type -AssemblyName System.Drawing; $img=Get-Clipboard -Format Image -ErrorAction Stop; if($img){$img.Save($imagePath,[System.Drawing.Imaging.ImageFormat]::Png); $img.Dispose(); $saved=$true} } catch {}}",
    'if($saved){Write-Output ("IMAGE:"+$imagePath)}',
    'if(-not $files -and -not $saved){$t=Get-Clipboard -Raw; if($null -ne $t){Write-Output ("TEXT64:"+[Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($t)))}}',
  ].join('; ');
}
async function readWindows(imageDir: string): Promise<ClipboardContent | null> {
  const imagePath = await imageTarget(imageDir);
  for (let attempt = 0; attempt < 3; attempt++) {
    const stdout = await runText('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsScript(imagePath)]);
    // Another process briefly holding the clipboard open fails the read; try again shortly.
    if (stdout === null) {await new Promise(resolve => setTimeout(resolve, 150)); continue;}
    const lines = stdout.split(/\r?\n/);
    const files = lines.filter(line => line.startsWith('FILE:')).map(line => line.slice(5));
    const image = lines.find(line => line.startsWith('IMAGE:'))?.slice(6);
    const texts = lines.filter(line => line.startsWith('TEXT64:')).map(line => Buffer.from(line.slice(7), 'base64').toString('utf8'));
    if (files.length) return {kind: 'files', paths: files};
    if (image && existsSync(image)) return {kind: 'image', path: image};
    return texts.length ? {kind: 'text', text: texts.join('\n')} : null;
  }
  return null;
}
async function readDarwin(imageDir: string): Promise<ClipboardContent | null> {
  const info = await runText('osascript', ['-e', 'clipboard info']) ?? '';
  const path = /«class PNGf»|TIFF picture/.test(info) ? await imageTarget(imageDir) : null;
  if (path) {
    const script = [`set f to open for access POSIX file "${path.replace(/"/g, '\\"')}" with write permission`,
      'try', 'write (the clipboard as «class PNGf») to f', 'end try', 'close access f'];
    await runText('osascript', script.flatMap(line => ['-e', line]));
    try {if (statSync(path).size > 0) return {kind: 'image', path};} catch {/* no image after all */}
  }
  const text = await runText('pbpaste', []);
  return text ? {kind: 'text', text} : null;
}
async function readLinux(imageDir: string): Promise<ClipboardContent | null> {
  const tools = [
    {file: 'wl-paste', list: ['--list-types'], read: (type: string) => ['--no-newline', '--type', type]},
    {file: 'xclip', list: ['-selection', 'clipboard', '-t', 'TARGETS', '-o'], read: (type: string) => ['-selection', 'clipboard', '-t', type, '-o']},
  ];
  for (const {file, list, read} of tools) {
    const types = await runText(file, list);
    if (types === null) continue;
    const offered = types.split(/\r?\n/).map(type => type.trim());
    if (offered.includes('text/uri-list')) {
      const paths = (await runText(file, read('text/uri-list')) ?? '').split(/\r?\n/).filter(line => line.startsWith('file://'))
        .flatMap(line => {try {return [fileURLToPath(line.trim())];} catch {return [];}});
      if (paths.length) return {kind: 'files', paths};
    }
    if (offered.includes('image/png')) {
      const [bytes, path] = await Promise.all([runBuffer(file, read('image/png')), imageTarget(imageDir)]);
      if (bytes && path) try {await writeFile(path, bytes); return {kind: 'image', path};} catch {/* fall through to text */}
    }
    break;
  }
  const text = await readQuestionClipboard().catch(() => null);
  return text ? {kind: 'text', text} : null;
}
/** Reads the clipboard after an explicit paste gesture; an image is written as PNG under `imageDir`. */
export function readClipboardContent(imageDir: string): Promise<ClipboardContent | null> {
  return process.platform === 'win32' ? readWindows(imageDir) : process.platform === 'darwin' ? readDarwin(imageDir) : readLinux(imageDir);
}
let lastStaged = 0;
/**
 * Gives an image file its number in the session's pasted-image directory (`image-<N>.<ext>`, moved there when the clipboard reader wrote it
 * in that directory, copied otherwise) and returns its composer tag `[Image #N]`, which sends the image with the message.
 */
export async function stagePastedImage(source: string, dir: string): Promise<string> {
  return pastedImageTag(await stageImage(source, dir));
}
async function stageImage(source: string, dir: string): Promise<number> {
  await mkdir(dir, {recursive: true});
  const taken = (await readdir(dir)).map(name => Number(PASTED_IMAGE_FILE.exec(name)?.[1] ?? 0));
  const number = lastStaged = Math.max(lastStaged, ...taken) + 1;
  const target = join(dir, `image-${number}${extname(source).toLowerCase() || '.png'}`);
  if (dirname(source) === dir) await rename(source, target); else await copyFile(source, target);
  return number;
}
export async function clipboardInsertText(content: ClipboardContent, dir: string): Promise<string> {
  return (await clipboardInsertion(content, dir)).text;
}
/** Only actual files carry attachment identity; clipboard text can contain arbitrary lookalikes. */
export async function clipboardInsertion(content: ClipboardContent, dir: string): Promise<{text: string; attachments?: readonly ImageAttachment[]}> {
  if (content.kind === 'text') return {text: content.text.replace(/\r\n?/g, '\n')};
  const attachments: ImageAttachment[] = [];
  let text = '';
  for (const path of content.kind === 'image' ? [content.path] : content.paths) {
    if (text) text += ' ';
    if (content.kind === 'image' || IMAGE_FILE.test(path)) {
      const number = await stageImage(path, dir);
      attachments.push({start: text.length, number});
      text += pastedImageTag(number);
    } else text += /\s/.test(path) ? '"' + path + '"' : path;
  }
  return {text, ...(attachments.length ? {attachments} : {})};
}
/** A bracketed paste that is exactly one existing local image file (a file dropped on the terminal), or null. */
export function pastedImagePath(text: string): string | null {
  let path = text.trim();
  if (!path || path.length > 4096 || /[\r\n]/.test(path)) return null;
  if (/^(["']).*\1$/.test(path)) path = path.slice(1, -1);
  if (path.startsWith('file://')) try {path = fileURLToPath(path);} catch {return null;}
  if (!IMAGE_FILE.test(path) || !isAbsolute(path)) return null;
  try {return statSync(path).isFile() ? path : null;} catch {return null;}
}
/**
 * The composer's paste gesture: reads the clipboard and hands the text to insert (`[Image #N]` for an image) to `insert`. `notify` reports
 * an empty clipboard or an attached image.
 */
export function pasteClipboard(dir: string, insert: (text: string, attachments?: readonly ImageAttachment[]) => void, notify: (text: string, tone: 'warning' | 'success') => void): void {
  const empty = () => notify('Clipboard is empty or unreadable', 'warning');
  void readClipboardContent(dir).then(async content => {
    if (!content) {empty(); return;}
    const value = await clipboardInsertion(content, dir);
    insert(value.text, value.attachments);
    if (content.kind !== 'text') notify(content.kind === 'image' ? 'Image attached' : 'Files attached', 'success');
  }).catch(empty);
}
