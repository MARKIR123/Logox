import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {AssetHistory} from '../../dist/src/store/asset-history.js';
import {workspaceDataDir} from '../../dist/src/config/project-data.js';
import {Resources} from '../../dist/src/resources/manager.js';
import {snapshot} from './session.mjs';
import {hash} from './suite.mjs';

// Read only a named revision. Never mount the caller's workspace, even for the personal side.
export async function editionSnapshot(options, home) {
  const {workspace, edition} = options;
  if (!workspace || !edition || options.project !== undefined || options.user !== undefined ||
      options.projectDir !== undefined || options.userDir !== undefined || options.includePrograms) {
    throw Error('Use --workspace <key> and --edition <skill-id>@<revision> without other assets.');
  }
  const match = /^(skill:(?:project|user|built-in):([a-z0-9][a-z0-9_-]{0,63}))@([0-9a-f]{10,64})$/.exec(edition);
  if (!match) throw Error('Expected skill:<scope>:<name>@<10–64 hex digits>');
  const [,assetId,name,prefix] = match;
  const history = new AssetHistory(workspaceDataDir(workspace, home));
  const matches = new Set((await history.list(assetId)).map(item => item.revision).filter(r => r.startsWith(prefix)));
  if (matches.size !== 1) throw Error('Unknown or ambiguous skill revision. Specify the full revision.');
  const [revision] = matches;
  const files = await history.skillFiles(assetId, revision);
  const packaged = files.some(f => f.path === 'SKILL.md');
  if (!packaged && (files.length !== 1 || !/^[^/]+\.md$/.test(files[0].path) || /^agent\.md$/i.test(files[0].path))) {
    throw Error('Not a skill entry');
  }
  // History stores paths relative to the entry, not the original audience/category.
  // Use the same Director-only test location for every edition; preserve explicit actor filters.
  const root = await mkdtemp(join(tmpdir(),'logox-growth-edition-'));
  try {
    const cwd = join(root,'work'), project = join(cwd,'.logox');
    const dir = join(project,'skills','logox',packaged ? name : '');
    for (const file of files) {
      const parts = file.path.split('/');
      if (parts.some(p => !p || p.startsWith('.') || /[\\:\x00-\x1f\x7f]|[. ]$/.test(p) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p))) {
        throw Error('Invalid skill history path');
      }
      const dest = join(dir,...parts);
      await mkdir(dirname(dest),{recursive:true});
      await writeFile(dest,file.bytes,{flag:'wx'});
    }
    const frozen = await snapshot({project});
    const resources = new Resources(cwd,{boundary:cwd,home:join(root,'empty')});
    await resources.reload();
    const visible = resources.skillsFor({actorId:'logox'});
    if (frozen.importedAssets.length !== 1 || frozen.files.size !== files.length || visible.length !== 1 ||
        visible[0].name !== name || visible[0].revision !== revision || frozen.importedAssets[0].digest !== revision) {
      throw Error('Skill revision mismatch or not available to the exam Director');
    }
    const importedAssets = [{kind:'skill',assetId,name,digest:revision,originRef:'versions:' + workspace + ':' + assetId}];
    return {files:frozen.files,importedAssets,digest:hash(JSON.stringify(importedAssets))};
  } finally {await rm(root,{recursive:true,force:true,maxRetries:3});}
}
