import {build} from 'esbuild';
import {randomUUID} from 'node:crypto';
import {mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const marker = '// Orca Link terminal extension\n';
const directory = join(homedir(), '.logox', 'terminal-extensions');
const target = join(directory, 'orca-link.mjs');
const previous = join(directory, 'logox-link.mjs');
try {
  await readFile(previous);
  throw new Error('Both plugins register /orca. Move ' + previous + ' out of the plugin directory before enabling Orca Link.');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const temp = target + '.' + randomUUID() + '.tmp';
const result = await build({
  entryPoints: [fileURLToPath(new URL('./build/link.js', import.meta.url))],
  bundle: true, write: false, platform: 'node', target: 'node22', format: 'esm',
});
await mkdir(directory, {recursive: true});
try {
  if (!(await readFile(target, 'utf8')).startsWith(marker)) throw new Error('Another file already exists at ' + target);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
try {
  await writeFile(temp, marker + result.outputFiles[0].text, {flag: 'wx', mode: 0o600});
  await rename(temp, target);
} finally {
  await rm(temp, {force: true});
}
console.log('Installed ' + target + '. Run /reload in Logox.');
