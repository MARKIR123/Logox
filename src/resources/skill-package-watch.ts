import {lstat} from 'node:fs/promises';
import {basename, dirname, isAbsolute, join, relative, sep} from 'node:path';
import {skillAssetId} from '../runtime/workbench-contracts.js';
import {looksSecret} from '../anamnesis/operations.js';
import type {AssetHistory, LearningSource} from '../store/asset-history.js';
import {describeSkill, forbiddenPath} from './skill-archive.js';
import {isSkillEntry, readSkillPackage} from './skill-package.js';

/** Called with the actual saved path. Unrelated edits do no filesystem work, including no realpath lookup. */
export async function observeSkillEdit(path: string, cwd: string, home: string, history: AssetHistory, actor: string,
  write?: {bytes: Buffer; before: Buffer | null; source: LearningSource}): Promise<void> {
  if (!isAbsolute(path) || forbiddenPath(path)) return;
  for (const scope of ['user', 'project'] as const) {
    const root = join(scope === 'user' ? home : cwd, '.logox', 'skills');
    const rel = relative(root, path);
    if (!rel || isAbsolute(rel) || rel.startsWith('..')) continue;
    const parts = rel.split(sep);
    if (parts.some(part => part.startsWith('.')) || parts.length > 24 + 16 + 1) return;
    try {
      if (!(await lstat(dirname(root))).isDirectory()) return;
      let folder = root, entry: string | undefined;
      // Like discovery, stop at the outermost entry. Even malformed packages shield their Markdown attachments.
      for (let depth = 0; depth < parts.length && depth <= 24; depth++) {
        if (!(await lstat(folder)).isDirectory()) return;
        const candidate = join(folder, 'SKILL.md');
        const marker = await lstat(candidate).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        });
        if (marker) {
          if (!depth || !marker.isFile()) return;
          entry = candidate;
          break;
        }
        folder = join(folder, parts[depth]!);
      }
      if (!entry) {
        if (parts.length > 25 || !path.endsWith('.md') || basename(path).toLowerCase() === 'agent.md' || isSkillEntry(path)) return;
        entry = path;
      }
      const pkg = await readSkillPackage(entry, root);
      if (!pkg.files.some(file => relative(join(dirname(entry), file.path), path) === '')) return;
      const text = new TextDecoder('utf-8', {fatal: true}).decode(pkg.entry).trim();
      if (!text) return;
      const {name, learnedBy} = describeSkill(root, entry, {path: entry, text});
      if (write && entry === path && !write.bytes.equals(pkg.entry)) return;
      if (write && learnedBy && scope === 'project' && pkg.files.length === 1 && parts.length === 4 && parts[2] === name && path === entry) {
        const decode = (bytes: Buffer) => new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
        if (!looksSecret(text) && (!write.before || write.before.length <= 65536 && !looksSecret(decode(write.before)))) {
          await history.learned({scope, name, path, actor, kind: 'Edited'}, write.before ? decode(write.before) : undefined, decode(pkg.entry), write.source);
          return;
        }
      }
      await history.observe(skillAssetId(scope, name), pkg.revision, pkg.files, 'Observed after edit', actor);
    } catch { /* Invalid or incomplete packages cannot become editions. Never fail the committed edit. */ }
    return;
  }
}
