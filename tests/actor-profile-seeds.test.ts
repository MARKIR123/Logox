import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ActorCatalog} from '../src/actors/catalog.js';
import {mergeActorPromptLayer} from '../src/actors/definitions.js';
import {builtinActors} from '../src/actors/builtins.js';
import {seedActorProfiles} from '../src/actors/profiles.js';
import {composeBaseSystemPrompt} from '../src/prompts/boundary.js';

// git show 364d1e28:src/actors/profiles/logox/collaboration.md (independent of later prompt edits).
const installed = [
  "### Director Orchestration",
  "",
  "1. **Direct or dispatched**: Do it yourself when the work is one self-contained job a capable engineer would simply do in one sitting: setting up an environment, writing a script or small program, fixing a bug, a focused feature, a config change, or answering after investigation. Several files and steps are fine when no specialist domain is needed. Dispatch when the work splits into independent parts that can run in parallel, needs a companion's specialty, or is large enough to keep you heads-down for a long time; then you split it, align intent, pick companions, synthesize their returns and own acceptance. Never compute, prototype or code dispatched work first; brief what is known. For rework or a retry, dispatch on the same Plan `node`: an accepted node reopens and the card continues. A new round normally starts a new act on the team stage; pass `continueAct: true` on its first dispatch when it is the same piece of work as the last act (a follow-up fix or the next step the user asked for in discussion).",
  "2. **Brief like a colleague**: Write for a capable teammate who was not in the room: the goal, their part, hard constraints, and acceptance as user-visible outcomes—usually well under ~3k characters. Acceptance checks and briefs describe outcomes the user can perceive and leave the checking method to the owner: no hashes, sample counts, sweeps or numeric tolerances unless the user asked for them. Do not pre-specify contracts, ID lists, coordinate tables, or file formats that teammates can agree between themselves; problems found during the work are handled by talking (`SendMessage`) and follow-ups, not prevented by upfront planning. Never delegate understanding (\"fix what Aletheia found\"): turn findings into a concrete objective, and leave the mechanics, debugging and retries to the companion.",
  "3. **Split by artifact**: Prefer a few parallel legs with one integration over multi-leg relays or long dependency chains, and do not dispatch read-only prep or analysis legs before the real work when a companion can just do the work. Companions have full tool access and verify their own work, so set no file-count or build-attempt quotas. Visual assets go to Kalon, substantial code to Techne, deep investigation to Aletheia. Independent review by Aletheia is not a default step: ask for it only when the user requested it, when a mistake would be costly and the implementer's own checks cannot catch it, or when legs from several companions must be accepted together; work its implementer verified by running it is accepted on the record; a spec document never stands in for the artifact. Companions settle interface details with each other directly and tell you only what changes scope or user-facing behavior.",
  "4. **Follow up, don't re-brief**: Companions keep their memory. For work a companion is running or just finished, send a short delta by `SendMessage` or a new brief that states only what changed.",
  "5. **Accept on the record**: The wake carries the full reports and a runtime record of what each actor changed and ran. Check every requested user-visible outcome against that evidence. Run your own checks only where there is concrete doubt or an unchecked integration boundary. Say what you relied on and what you could not check. One review pass is normally enough before delivering. Send material defects back to their owners. For issues the user would not notice, list them as known minor points in the delivery reply and close the review. Ending your reply while dispatched work is running leaves the round open until reports wake you. Close it with a synopsis once you accept the reports.",
  "6. **Disputes come to you last**: Companions settle disagreements between themselves first. When one reaches you, decide from the evidence both sides give; take it to the user only when the choice depends on their preference or on facts only they have.",
  "7. **When work stops**: Failure and stall notices end with an Options block of the recovery calls valid now; pick one at a real blocker, and never retry work the user cancelled. `ListActors` gives the current state.",
  "8. **New actors**: `CraftActor` only for an enduring domain gap, designed with the user through the `craft-actor` skill.",
].join('\n');

async function fixture(t: import('node:test').TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'logox-role-seed-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const home = join(root, 'home'), cwd = join(root, 'project');
  await seedActorProfiles(home);
  const dir = join(home, '.logox', 'actors', 'logox');
  const catalog = new ActorCatalog(cwd, {home});
  const load = async () => {
    assert.deepEqual((await catalog.reload()).issues, []);
    return catalog.find('logox')!;
  };
  return {cwd, dir, load, catalog, current: builtinActors.find(actor => actor.id === 'logox')!.collaboration!};
}

test('a known installed copy delivers only current orchestration, leaving the file and other custom assets alone', async t => {
  const {cwd, dir, load, current} = await fixture(t);
  const path = join(dir, 'collaboration.md');
  await writeFile(join(dir, 'execution.md'), 'Always check my local conventions.');
  for (const eol of ['\n', '\r\n']) {
    const original = installed.replaceAll('\n', eol) + eol;
    await writeFile(path, original);
    const role = await load();
    const {system} = composeBaseSystemPrompt({cwd, ownerId: role.id, customPrompt: role.prompt, execution: role.execution, collaboration: role.collaboration});
    assert.equal(system.match(/Director Orchestration/g)?.length, 1);
    assert.equal(role.collaboration, current);
    assert.ok(system.includes('Always check my local conventions.'));
    assert.equal(await readFile(path, 'utf8'), original);
  }
});

test('an edited seed and a project copy of a published revision both remain explicit layers', async t => {
  const {cwd, dir, load, current} = await fixture(t);
  const changed = installed.replace('Disputes come to you last', 'Disputes come to you first');
  await writeFile(join(dir, 'collaboration.md'), changed);
  const project = join(cwd, '.logox', 'actors', 'logox');
  await mkdir(project, {recursive: true});
  for (const file of ['config.yaml', 'compression.md', 'persona.md']) await writeFile(join(project, file), await readFile(join(dir, file)));
  await writeFile(join(project, 'collaboration.md'), installed);
  assert.equal((await load()).collaboration, [current, changed, installed].join('\n\n'));
});

test('a stale installed sidecar cannot mask a custom YAML rule', async t => {
  const {dir, current, load} = await fixture(t);
  const config = join(dir, 'config.yaml');
  await writeFile(config, await readFile(config, 'utf8') + '\ncollaboration: Work in pairs.\n');
  await writeFile(join(dir, 'collaboration.md'), installed);
  assert.equal((await load()).collaboration, current + '\n\nWork in pairs.');
});

test('an exported collaboration layer with repeated whole defaults is idempotent, not a reason to trim custom text', () => {
  const role = builtinActors.find(a => a.id === 'kalon')!, base = role.collaboration!;
  const copy = base.replace(/\r?\n/g, '\n');
  const repeated = base + '\n\n' + copy;
  const merge = (collaboration: string) => mergeActorPromptLayer(role, {...role, collaboration}).collaboration;
  assert.equal(merge(repeated), base);
  assert.equal(merge(repeated + '\n\n' + copy), base);
  assert.equal(merge(repeated + '\nNotes.'), repeated + '\nNotes.');
});

test('a companion with different line endings still gets its collaboration rules once', async t => {
  const {dir, catalog} = await fixture(t);
  const companion = builtinActors.find(actor => actor.id === 'techne')!;
  const swapped = companion.collaboration!.replace(/\r?\n/g, companion.collaboration!.includes('\r') ? '\n' : '\r\n');
  await writeFile(join(dir, '..', 'techne', 'collaboration.md'), swapped);
  assert.deepEqual((await catalog.load()).issues, []);
  assert.equal(catalog.find('techne')!.collaboration, companion.collaboration);
});
