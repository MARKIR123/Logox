import {createHash} from 'node:crypto';
import {mkdir, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

// Publish only complete builds. A failed or interrupted build leaves no activation marker.
const [, , step, target] = process.argv;
const link = target === 'link';
const output = link ? 'build' : 'dist/src';
const marker = join(output, 'build-id');
if (step === 'start') {
  await rm(marker, {force: true});
} else if (step === 'finish') {
  const hash = createHash('sha256');
  const roots = link ? [output] : ['dist/bundle', 'dist/src/actors/profiles', 'dist/src/config/themes'];
  for (const directory of roots) {
    for (const entry of (await readdir(directory, {recursive: true, withFileTypes: true})).sort((a, b) =>
      a.parentPath.localeCompare(b.parentPath) || a.name.localeCompare(b.name))) {
      if (!entry.isFile() || (link && (!entry.name.endsWith('.js') || entry.name.endsWith('.test.js')))) continue;
      const path = join(entry.parentPath, entry.name);
      hash.update(path).update(await readFile(path));
    }
  }
  await mkdir(output, {recursive: true});
  await writeFile(marker + '.tmp', hash.digest('hex'));
  await rename(marker + '.tmp', marker);
} else throw new Error('Expected start or finish');
