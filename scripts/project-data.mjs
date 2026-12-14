// Where Logox keeps the runtime state of a project: `<home>/.logox/projects/<key>/` (mirrors src/config/project-data.ts:projectDataDir()).
import {homedir} from 'node:os';
import {basename, join, resolve} from 'node:path';

/** Every character outside [A-Za-z0-9] becomes `-` (`G:\hz\Logox` -> `G--hz-Logox`, `/home/a/b` -> `-home-a-b`). */
export const projectKey = absolutePath => absolutePath.replace(/[^A-Za-z0-9]/g, '-');

export function projectDataDir(project, home = homedir()) {
  const absolute = resolve(project);
  return join(home, '.logox', 'projects', projectKey(process.platform === 'win32' ? absolute.replace(/^[a-z]:/, drive => drive.toUpperCase()) : absolute));
}

/** Resolve a data folder or a workspace. Never scan in-project runtime state. */
export function sessionsCandidates(path, home = homedir()) {
  const root = resolve(path);
  if (basename(root) === '.logox') return [];
  return [join(root, 'state', 'sessions'), join(projectDataDir(root, home), 'state', 'sessions')];
}
