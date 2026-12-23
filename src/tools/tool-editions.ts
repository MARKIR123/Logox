import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import type {AssetHistory, SourceFile} from '../store/asset-history.js';
import {toolAssetId} from '../runtime/workbench-contracts.js';
import {canonicalToolName} from './types.js';
import {builtins} from './catalog.js';

// Never sample the user's checkout, actor overrides, arguments, or server configuration.
function builtSources(): Record<string, Record<string, string>> {
  const location = import.meta.url.includes('/dist/bundle/') ? '../src/tools/tool-sources.json' : './tool-sources.json';
  try {return JSON.parse(readFileSync(new URL(location, import.meta.url), 'utf8'));}
  catch {return {};}
}

function inventory() {
  const sources = builtSources();
  return new Map(Object.values(builtins).map(({metadata, definition}) => {
    const files: SourceFile[] = [{path: 'interface.json', bytes: Buffer.from(JSON.stringify({metadata, definition}, null, 2))}];
    for (const [path, source] of Object.entries(sources[metadata.name] ?? {})) files.push({path, bytes: Buffer.from(source)});
    const hash = createHash('sha256');
    for (const file of files) hash.update(file.path + '\0' + file.bytes.length + '\0').update(file.bytes);
    return [metadata.name, {revision: hash.digest('hex'), files}] as const;
  }));
}

let editions: ReturnType<typeof inventory> | undefined;
export function toolRevision(name: string) {
  const key = canonicalToolName(name);
  return key ? (editions ??= inventory()).get(key)?.revision : undefined;
}

export function recordToolEditions(history: AssetHistory) {
  for (const [name, {revision, files}] of editions ??= inventory()) {
    void history.observe(toolAssetId(name), revision, files, files.length > 1 ? 'Built-in' : 'Interface');
  }
}
