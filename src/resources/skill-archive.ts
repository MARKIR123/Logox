/**
 * Skill files on disk: scanning a skill root, reading one skill's metadata, and the archive moves of the curator. Archiving moves a skill
 * (its file, or its directory when it is a `SKILL.md` directory) into `<skill root>/.archive/` under the same relative path; restoring moves it
 * back. Nothing here deletes or overwrites anything: a move whose target exists is refused.
 */
import {existsSync} from 'node:fs';
import {lstat, mkdir, opendir, readdir, readFile, realpath, rename} from 'node:fs/promises';
import {basename, dirname, join, relative, sep, isAbsolute} from 'node:path';
import {parseDocument} from 'yaml';
import {isSkillEntry} from './skill-package.js';
import {actorIdSchema} from '../actors/definitions.js';
import type {SkillResource, TextResource} from './manager.js';

/** The folder inside a skill root that holds archived skills; skill scans ignore every dot folder, so it is never loaded. */
export const ARCHIVE_DIR = '.archive';
const headerPattern = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
export const forbiddenPath = (path: string) => path.split(/[\\/]/).some(part => part.toLowerCase() === 'legacy');

export async function collectSkillFiles(dir: string, issue?: (path: string, reason: string) => void): Promise<string[]> {
  const files: string[] = [];
  let remaining = 8192;
  async function visit(folder: string, depth: number): Promise<void> {
    if (depth > 24) {issue?.(folder, 'Skill tree exceeds 24 directory levels'); return;}
    try {
      if (!(await lstat(folder)).isDirectory()) throw new Error('Not a regular skill directory');
      const children = [];
      for await (const child of await opendir(folder)) {
        if (--remaining < 0) throw new Error('Skill tree exceeds 8192 entries');
        if (isSkillEntry(child.name)) {
          if (!depth || !child.isFile()) throw new Error('Expected a regular SKILL.md inside a skill directory');
          files.push(join(folder, child.name));
          return;
        }
        if (!child.name.startsWith('.') && !forbiddenPath(child.name)) children.push(child);
      }
      for (const entry of children.sort((a, b) => a.name.localeCompare(b.name))) {
        if (remaining < 0) break;
        const full = join(folder, entry.name);
        if (entry.isDirectory()) await visit(full, depth + 1);
        else if (entry.isFile() && entry.name.endsWith('.md')) files.push(full);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') issue?.(folder, error instanceof Error ? error.message : 'Cannot scan skill tree');
    }
  }
  await visit(dir, 0);
  return files;
}

export function metadata(text: string) {
  const match = headerPattern.exec(text);
  const fields: Record<string, string> = Object.create(null) as Record<string, string>;
  if (match) for (const line of match[1]!.split(/\r?\n/)) {
    const field = /^([\w-]+):\s*(.*)$/.exec(line);
    if (field) fields[field[1]!] = field[2]!.replace(/^(['"])(.*)\1$/, '$2').trim();
  }
  const body = match ? text.slice(match[0].length).trim() : text.trim();
  return {fields, body, description: (fields.description || body.split(/\r?\n/).find(line => line.trim())?.replace(/^#+\s*/, '') || '').slice(0, 500)};
}

/**
 * One skill file as a resource. `root` is the folder its relative path counts from (a skill root, or its `.archive` folder), so the actor
 * and category are inferred the same way for live and archived skills. Throws with the reason when the skill is invalid.
 */
export function describeSkill(root: string, filePath: string, resource: TextResource): SkillResource {
  const meta = metadata(resource.text);
  const packaged = isSkillEntry(filePath);
  const rawName = packaged ? basename(dirname(filePath)) : meta.fields.name || basename(filePath, '.md');
  const name = rawName.toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) throw new Error('Invalid name');
  // Infer default actors from the directory path: skills/kalon/... -> ['kalon'].
  let actors: readonly string[] | undefined;
  const segments = relative(root, packaged ? dirname(filePath) : filePath).replaceAll('\\', '/').split('/');
  const first = segments[0]?.toLowerCase();
  if (first && ['kalon', 'techne', 'aletheia', 'logox'].includes(first)) actors = Object.freeze([first]);
  else if (first === 'public') actors = Object.freeze(['logox', 'techne', 'kalon', 'aletheia']);
  const level: 'core' | 'domain' = segments.length <= 2 ? 'core' : 'domain';
  const category = level === 'domain' ? segments[1]?.toLowerCase() : undefined;
  let publicSkill = first === 'public', pinned = false, declaredActors = false;
  let description = meta.description, learnedBy: string | undefined, learnedAt: string | undefined;
  const header = headerPattern.exec(resource.text);
  if (packaged && !header) throw new Error('SKILL.md requires YAML name and description');
  if (header) {
    const document = parseDocument(header[1]!, {uniqueKeys: true});
    if (document.errors.length) throw new Error('Invalid skill frontmatter');
    const fields: unknown = document.toJS({maxAliasCount: 0});
    if (packaged) {
      const {name: declared, description, compatibility} = (fields ?? {}) as Record<string, unknown>;
      if (declared !== rawName || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(rawName)) throw new Error('Invalid SKILL.md name or mismatched directory');
      if (typeof description !== 'string' || !description.trim() || [...description].length > 1024) throw new Error('SKILL.md requires a description of 1–1024 characters');
      if (compatibility !== undefined && (typeof compatibility !== 'string' || !compatibility.trim() || [...compatibility].length > 500)) throw new Error('Invalid SKILL.md compatibility');
    }
    if (fields && typeof fields === 'object') {
      const record = fields as Record<string, unknown>;
      // The line scanner cannot join YAML continuations or decode folded and literal blocks.
      if (typeof record.description === 'string') description = record.description.replace(/\s+/g, ' ').trim().slice(0, packaged ? 2048 : 500);
      const tags = record.metadata as Record<string, unknown> | undefined;
      if (packaged && tags?.['logox-origin'] === 'learned') {
        learnedBy = actorIdSchema.safeParse(tags['logox-learned-by']).data;
        const date = tags['logox-learned-at'];
        if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) &&
          new Date(date).toISOString().startsWith(date)) learnedAt = date;
      }
      if (Object.hasOwn(record, 'actors')) {
        publicSkill = false; declaredActors = true;
        const raw = record.actors;
        if (!Array.isArray(raw) || raw.length > 256) throw new Error('actors must be a list of actor IDs');
        actors = Object.freeze([...new Set(raw.map(value => actorIdSchema.parse(String(value))))]);
      }
      pinned = record.pinned === true || record.pinned === 'true';
    }
  }
  return Object.freeze({name, description: description || name, path: resource.path, level,
    ...(learnedBy ? {learnedBy} : {}), ...(learnedAt ? {learnedAt} : {}), ...(category ? {category} : {}),
    ...(publicSkill ? {public: true as const} : {}), ...(actors ? {actors} : {}), ...(declaredActors ? {declaredActors: true as const} : {}), ...(pinned ? {pinned: true as const} : {})});
}

/** What gets moved for a skill file: the file itself, or its folder when the file is a `SKILL.md`. */
const unitOf = (file: string) => basename(file).toLowerCase() === 'skill.md' ? dirname(file) : file;
const within = (root: string, path: string) => {const rel = relative(root, path); return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);};

/** The skill root and the relative path of a file inside an `.archive` folder; undefined for a file that is not archived. */
export function splitArchived(file: string): {root: string; rel: string} | undefined {
  const parts = file.split(sep), at = parts.indexOf(ARCHIVE_DIR);
  if (at <= 0 || at === parts.length - 1) return undefined;
  return {root: parts.slice(0, at).join(sep), rel: parts.slice(at + 1).join(sep)};
}

async function move(from: string, to: string): Promise<void> {
  // `lstat`, not `existsSync`: a dangling link at the target is something standing there too.
  if (existsSync(to) || await lstat(to).then(() => true, () => false)) throw new Error('Cannot move ' + from + ': ' + to + ' already exists');
  await mkdir(dirname(to), {recursive: true});
  await rename(from, to);
}

/** Moves a live skill (file or `SKILL.md` folder) of `root` into `<root>/.archive/`; returns the new path of the skill file. Never deletes. */
export async function archiveSkillFile(root: string, file: string): Promise<string> {
  if (!within(root, file) || relative(root, file).split(/[\\/]/)[0]!.startsWith('.')) throw new Error('Not a live skill of ' + root + ': ' + file);
  await move(unitOf(file), join(root, ARCHIVE_DIR, relative(root, unitOf(file))));
  return join(root, ARCHIVE_DIR, relative(root, file));
}

/** Moves an archived skill back to its original place; returns the restored path of the skill file. Refuses when something already stands there. */
export async function restoreSkillFile(file: string): Promise<string> {
  const parts = splitArchived(file);
  if (!parts) throw new Error('Not an archived skill: ' + file);
  const archive = join(parts.root, ARCHIVE_DIR);
  await move(unitOf(file), join(parts.root, relative(archive, unitOf(file))));
  return join(parts.root, relative(archive, file));
}

/** The folders whose name decides who sees a skill (`describeSkill`): one actor's own folder, or `public/` for every actor. */
export const PERSONAL_FOLDERS: readonly string[] = Object.freeze(['logox', 'kalon', 'techne', 'aletheia']);
export const SHARED_FOLDER = 'public';

/** True when the frontmatter names `actors:`: then the file, not its folder, decides who sees the skill. */
export function declaresActors(text: string): boolean {
  const header = headerPattern.exec(text);
  if (!header) return false;
  const document = parseDocument(header[1]!, {uniqueKeys: true});
  if (document.errors.length) throw new Error('Invalid skill frontmatter');
  const fields: unknown = document.toJS({maxAliasCount: 0});
  return Boolean(fields && typeof fields === 'object' && Object.hasOwn(fields, 'actors'));
}

/** Refuses a link anywhere in `unit` (the file, or every entry of a `SKILL.md` folder), so a move can never carry something from outside the root. */
async function assertNoLinks(unit: string): Promise<void> {
  const stat = await lstat(unit);
  if (stat.isSymbolicLink()) throw new Error('Skill is a link: ' + unit);
  if (!stat.isDirectory()) {if (!stat.isFile()) throw new Error('Not a regular skill file: ' + unit); return;}
  for (const entry of await readdir(unit, {withFileTypes: true})) {
    const full = join(unit, entry.name);
    if (entry.isSymbolicLink()) throw new Error('Skill folder contains a link: ' + full);
    if (entry.isDirectory()) await assertNoLinks(full);
    else if (!entry.isFile()) throw new Error('Skill folder contains a special file: ' + full);
  }
}

/**
 * Moves a live skill of `root` between one actor's folder and `public/`, keeping the rest of its relative path (`kalon/design/x.md` <->
 * `public/design/x.md`); returns the new skill file path. The skill must sit directly under a personal folder or `public/`, must not name
 * `actors:` in its frontmatter, and neither it nor any folder on its way may be a link or resolve outside the root. A target that exists is
 * refused; nothing is ever overwritten or deleted.
 */
export async function moveSkillScope(root: string, file: string, to: string): Promise<string> {
  if (to !== SHARED_FOLDER && !PERSONAL_FOLDERS.includes(to)) throw new Error('Not a skill folder: ' + to);
  if (!within(root, file)) throw new Error('Not a live skill of ' + root + ': ' + file);
  const unit = unitOf(file), segments = relative(root, unit).split(/[\\/]/);
  const from = segments[0]!;
  if (segments.some(part => part.startsWith('.') || part.toLowerCase() === 'legacy')) throw new Error('Not a live skill of ' + root + ': ' + file);
  if (segments.length < 2) throw new Error('Only skills in an actor folder or public/ can move: ' + file);
  if (from === to) throw new Error('The skill is already in ' + to + '/');
  if (from !== SHARED_FOLDER && !PERSONAL_FOLDERS.includes(from)) throw new Error('Only skills in an actor folder or public/ can move: ' + file);
  if ((from === SHARED_FOLDER) === (to === SHARED_FOLDER)) throw new Error('A skill moves only between an actor folder and public/');
  // Every folder from the root down to the skill, and the skill itself, must be real and stay inside the real root.
  const realRoot = await realpath(root);
  let walk = root;
  for (const part of segments.slice(0, -1)) {
    walk = join(walk, part);
    if ((await lstat(walk)).isSymbolicLink()) throw new Error('Skill path goes through a link: ' + walk);
  }
  await assertNoLinks(unit);
  if (!within(realRoot, await realpath(unit))) throw new Error('Skill resolves outside ' + root);
  if (declaresActors(await readFile(file, 'utf8'))) throw new Error('Its frontmatter names actors:, so the file decides who sees it; edit that list instead');
  const target = join(root, to, ...segments.slice(1));
  // Folders that already exist on the way to the target must be real too, or the move could land outside the root.
  walk = root;
  for (const part of [to, ...segments.slice(1, -1)]) {
    walk = join(walk, part);
    const stat = await lstat(walk).catch(() => undefined);
    if (!stat) break;
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Cannot move into ' + walk + ': not a real folder');
  }
  await move(unit, target);
  return join(target, relative(unit, file));
}
