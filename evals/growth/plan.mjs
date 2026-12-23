import {createRequire} from 'node:module';
import {readdir, readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join, resolve} from 'node:path';
import {evalRoot} from '../../dist/src/store/eval-reports.js';
import {effortSchema} from '../../dist/src/config/model-preferences.js';
import {graderHash, hash, loadSuite} from './suite.mjs';
import {snapshot} from './session.mjs';
import {editionSnapshot} from './edition.mjs';
import {providerEndpoint, examEnvironment} from './transport.mjs';
import {findBaseline} from './evidence.mjs';

const require = createRequire(import.meta.url);
const digest = value => hash(JSON.stringify(value));
async function tree(path, include) {
  const root = fileURLToPath(new URL(path,import.meta.url));
  const files = (await readdir(root,{recursive:true})).filter(include).sort();
  if (!files.length) throw Error('Missing evaluation build. Run npm run build.');
  const hashes = [];
  for (let i = 0; i < files.length; i += 32) {
    hashes.push(...await Promise.all(files.slice(i,i+32).map(async name => [name,hash(await readFile(join(root,name)))])));
  }
  return hashes;
}

export async function conditions(options,tasks) {
  const {provider,model,reasoningEffort,seed,budget} = options;
  if (!provider?.trim() || !model?.trim()) throw Error('Specify --provider and --model for a live run.');
  for (const field of [provider,model,seed,budget]) {
    if (field !== undefined && (!field.trim() || /[\x00-\x1f\x7f]/.test(field))) throw Error('Invalid evaluation condition.');
  }
  if (reasoningEffort !== undefined) effortSchema.parse(reasoningEffort);
  const endpointHash = hash(providerEndpoint(options));
  const [runtime,bundle,runner] = await Promise.all([
    tree('../../dist/src/', n => /\.(js|md|json|toml)$/.test(n)),
    tree('../../dist/bundle/', n => n.endsWith('.js')),
    tree('./', n => n.endsWith('.mjs') && !n.includes('/') && !n.includes('\\') && !n.endsWith('.test.mjs')),
  ]);
  const promptConfigHash = digest([examEnvironment('HOME',options),runtime.filter(([path]) => /prompts|actors|skills|config/.test(path))]);
  return {provider,model,endpointHash,...(reasoningEffort ? {reasoningEffort} : {}),promptConfigHash,
    cliHash:digest([runtime,bundle]),runnerHash:digest(runner),graderHash,
    taskKeys:Object.fromEntries(tasks.map(task => [task.id,task.key])),
    ...(seed ? {seed} : {}),...(budget ? {budget} : {}),
    environment:[process.platform,process.arch,process.version,require('playwright/package.json').version,
      require('quickjs-emscripten/package.json').version].join('/'), protocol:'growth-1.1'};
}

export async function plan(options) {
  const root = resolve(options.out ?? evalRoot()), tier = options.tier ?? 'full';
  const tasks = await loadSuite(options.tasks,tier);
  const fingerprint = await conditions(options,tasks);
  const pinned = options.edition !== undefined || options.workspace !== undefined;
  const personal = await (pinned ? editionSnapshot(options) : snapshot(options));
  const paired = Boolean(options.paired || personal.files.size);
  const baseline = paired && (tier === 'quick' || options.reuseFresh) ? await findBaseline(root,fingerprint,tasks) : undefined;
  const estimate = {
    tasks:tasks.map(t => t.id), freshMode:baseline ? 'reused' : 'paired',
    ...(pinned ? {edition:personal.importedAssets[0]} : {}),
    ...(baseline ? {reusedFreshRunId:baseline.runId} : {}),
    note:baseline ? 'Verified fresh baseline. Only personal will run.' :
      paired ? 'Both fresh and personal will run.' : 'Only fresh will run.',
  };
  const estimateFingerprint = digest([root,tier,fingerprint,estimate,personal.digest,Boolean(options.includePrograms),
    options.user,options.project,baseline?.report]);
  return {root,tier,tasks,fingerprint,personal,paired,baseline,estimate:{...estimate,estimateFingerprint}};
}
