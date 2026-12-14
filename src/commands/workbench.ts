import type {QueryPage} from '../application-commands.js';
import type {MemoryRecord} from '../anamnesis/memory.js';
import {mcpRegistrations} from '../extensions/runtime.js';
import {getActorScratchpadDir} from '../kernel/scratchpad.js';
import {listPrograms} from '../resources/programs.js';
import type {TabLine} from '../runtime/command-surface.js';
import type {StageStatus} from '../runtime/stage-status.js';
import type {ToolRegistry} from '../tools/registry.js';
import type {CommandContextDeps} from './command-context.js';
import {skillScope} from './ensemble-model.js';
import {row, tabContent} from './tab-rows.js';

export interface WorkbenchSources {
  cwd: string;
  homeDir: string;
  toolRegistry: ToolRegistry;
  memoryIndex(): readonly Pick<MemoryRecord, 'scope' | 'type' | 'name'>[];
}

const sections = [
  ['overview', 'Overview'], ['programs', 'Programs'], ['knowledge', 'Knowledge'], ['tools', 'Tools'],
] as const;

/** Keep tab identity and keyboard focus stable even if a directory scan spans frames. */
export function workbenchFrame(owner: string, content?: Record<typeof sections[number][0], readonly TabLine[]>): QueryPage {
  return {title: 'Workbench · ' + owner, initialTab: sections[0][0],
    tabs: sections.map(([id, title]) => ({id, title, ...tabContent(content?.[id] ?? ['Loading project files…'])}))};
}

/** One explicit snapshot for a terminal or an embedded client. No prompt construction,
 * MCP discovery, transcript traversal or synchronous file reads on the render path. */
export async function workbenchPage(deps: CommandContextDeps, owner: string, status: StageStatus): Promise<QueryPage> {
  const {cwd, homeDir, toolRegistry, memoryIndex, actors, tools, extensions: {resources, mcp}, session} = deps;
  const actor = actors.find(owner);
  if (!actor) throw new Error('Unknown workbench owner');
  const identity = {sessionId: session, ownerId: owner};
  const available = toolRegistry.resolveForActor(owner, mcpRegistrations(mcp));
  const enabled = (name: string) => available.some(item => item.definition.name === name);
  const servers = enabled('mcp') ? mcp.inventory(identity) : [];
  const visibility = {actorId: owner, skills: actor.skills};
  const skills = resources.skillsFor(visibility), archived = resources.archivedFor(visibility);
  const stale = resources.curator?.stale();
  const memory = memoryIndex();
  const [files, history] = await Promise.all([listPrograms(cwd), tools.programs.list().catch(() => undefined)]);
  const recent = history?.filter(item => item.owner === owner) ?? [];
  const usage = status.usage?.window;
  const script = enabled('Script') && enabled('Read');
  const header = [
    row.field('Model', status.model?.model ?? 'Not selected'),
    row.field('State', status.state + ' · ' + deps.permissions.mode + ' permissions'),
    row.field('Tokens', usage ? usage.input + ' in · ' + usage.output + ' out · ' + usage.cached + ' cached' : 'None recorded'),
    row.rule('Environment'),
    row.field('Project', cwd), row.field('Scratchpad', getActorScratchpadDir(cwd, session, owner)),
    row.rule('Available here'),
    row.field('Programs', files.names.length + (files.partial ? '+' : '') + (script ? ' · Script and Read available' : ' · requires Script and Read')),
    row.field('Knowledge', skills.length + ' skills · ' + memory.length + ' shared memories'),
    row.field('Tools', available.length + ' registered · ' + servers.length + ' MCP servers'),
    row.muted('Snapshot at open. Reopen to refresh. See /usage for costs.'),
  ];
  const programs = [
    row.heading('Project files · .logox/programs/'),
    ...files.names.map(name => row.bullet(name)),
    ...(!files.names.length && !files.partial ? [row.muted('No project programs yet.')] : []),
    ...(files.partial ? [row.muted('Partial listing. Check directory access or use Glob for a narrower search.')] : []),
    row.rule('Recent runs · this actor across sessions'),
    row.muted('One result per Script and revision. Digests describe past runs. Check the current file with use.revision(name).'),
    ...(!history ? [row.muted('Run history unavailable.')] : !recent.length ? [row.muted('No runs recorded.')] : []),
    ...recent.flatMap(item => [
      row.heading(item.name + ' · ' + item.revision.slice(0, 12)),
      row.text(item.returned + ' returned · ' + item.threw + ' threw · ' + item.blocked + ' denied' +
        (item.workers ? ' · ' + item.workers + ' via Automa' : '') + (item.acrossSessions ? ' · returned in multiple sessions' : '')),
    ]),
    row.muted('/undo restores a whole turn, including other edits. It cannot select a program digest.'),
  ];
  const knowledge = [
    row.heading('Active skills'),
    ...skills.map(skill => row.field(skill.name, skillScope(skill.path, cwd, homeDir).scope +
      (skill.pinned ? ' · pinned' : '') + (stale?.has(skill.name) ? ' · stale' : ''))),
    row.muted(archived.length + ' archived · open /skills to manage'),
    row.rule('Shared memory · last refresh'),
    ...memory.map(item => row.field(item.name, item.scope + ' · ' + item.type)),
    row.muted('Use /anamnesis to inspect learned records.'),
  ];
  const capabilities = [
    row.heading('MCP · this window'),
    ...servers.map(item => row.field(item.name, item.state + (item.count === undefined ? '' : ' · ' + item.count + ' tools'))),
    row.muted(servers.length ? 'Only cached counts are shown. Calls still require permission.' : 'No servers available.'),
    row.rule('Registered tools'),
    ...available.map(item => row.field(item.definition.name, item.metadata.category)),
    row.muted('Open /ensemble for parameters and role details.'),
  ];
  return workbenchFrame(owner, {overview: header, programs, knowledge, tools: capabilities});
}
