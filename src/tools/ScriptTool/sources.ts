import {resolve} from 'node:path';
import type {ToolResult} from '../types.js';

interface Source {
  id: string;
  wave: number;
  reply: number;
}

/** Local to one Script. Compare only paths already present in the call or its
 * host result. Never probe the filesystem or treat matching prose as a path. */
export class ScriptSources {
  private readonly paths = new Map<string, Source>();
  private replies = 0;
  constructor(private readonly cwd: string) {}

  private key(path: string, base = this.cwd) {
    const value = resolve(base, path);
    return process.platform === 'win32' ? value.toLowerCase() : value;
  }

  // Once a replacement is in flight an overlapping reader cannot reliably
  // identify the version it saw, even if it finishes before the writer.
  writing(path: unknown) {
    if (typeof path === 'string' && path.trim()) this.paths.delete(this.key(path.trim()));
  }

  // A different sibling can resume the VM before it receives this path.
  // Capture the source at submission, then recheck it when the read settles.
  reading(path: unknown, wave: number, received: number) {
    if (typeof path !== 'string' || !path.trim()) return;
    const key = this.key(path.trim());
    const source = this.paths.get(key);
    if (!source || source.wave >= wave || source.reply > received) return;
    return () => this.paths.get(key) === source ? [source.id] : undefined;
  }

  settled(id: string, wave: number, name: string, args: Record<string, unknown> | null,
    result: ToolResult, saved: {file?: string; images?: ToolResult['images']}) {
    const source = {id, wave, reply: ++this.replies};
    const record = (path: unknown, base = this.cwd) => {
      if (typeof path !== 'string' || !path) return;
      const key = this.key(path, base);
      // A failed inline command can still have replaced a previous file.
      if (result.isError) this.paths.delete(key);
      else this.paths.set(key, source);
    };
    if (name === 'Edit' || name === 'Write') {
      const path = args?.file_path ?? args?.path;
      if (typeof path === 'string' && (result.fileWritten || result.workspaceWrite)) record(path.trim());
    }
    for (const path of result.changedFiles ?? []) record(path);
    if (result.isError) return;
    record(saved.file);
    // An image Read names the source image, not a new artifact.
    if (name !== 'Read') for (const image of saved.images ?? []) record(image.path);
    const data = result.scriptData;
    if (!data) return;
    if (name === 'WebFetch' && 'file' in data) record(data.file);
    if (name === 'Glob' && 'paths' in data && Array.isArray(data.paths)) {
      const base = typeof args?.path === 'string' ? resolve(this.cwd, args.path.trim()) : this.cwd;
      for (const path of data.paths) record(path, base);
    }
    if (name === 'Grep' && 'rows' in data && Array.isArray(data.rows)) {
      for (const row of data.rows) if (row && typeof row === 'object' && 'path' in row) record(row.path);
    }
  }
}
