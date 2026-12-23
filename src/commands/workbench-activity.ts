import type {TeamWorkbenchSnapshot, WorkbenchSkill, WorkbenchTool} from './workbench-model.js';

type Kind = 'skill' | 'tool';
type Link = {assetId: string; name: string};
type Ranked = Link & {count: number; errors: number};
type Learned = Link & {category: string; day: number};
type Crossed = Link & {from: string; to: string; learnedDay: number; readDay: number; count: number};
export interface WorkbenchActivity {
  readonly total: number;
  readonly shared: number;
  readonly used: number;
  readonly calls: number;
  readonly errors: number;
  readonly today: number;
  readonly status: 'loading' | 'partial' | 'ready';
  readonly daily: readonly {day: number; count: number}[];
  readonly ranked: readonly Ranked[];
  readonly learned: readonly Learned[];
  readonly crossed: readonly Crossed[];
}

/** `whole`: the team's page also lists what only some members can use.
 * The catalogue, not historical usage or a coincidental overlap of grants, establishes access. */
export function capabilityLibrary(team: TeamWorkbenchSnapshot, actorId: string | null, kind: Kind, whole = false): (WorkbenchSkill | WorkbenchTool)[] {
  return (kind === 'skill' ? team.skills : team.tools).filter(item => item.current &&
    (actorId === null ? whole || item.public : item.visibleActors?.includes(actorId)));
}

/** A pinned UTC day changes the ranking and its totals, never the library or its timeline. */
export function workbenchActivity(team: TeamWorkbenchSnapshot, actorId: string | null, kind: Kind, day?: number, whole = false): WorkbenchActivity {
  const library = capabilityLibrary(team, actorId, kind, whole);
  const assets = new Map(library.map(item => [item.assetId, item]));
  const members = new Set(team.actors.map(a => a.actorId));
  const stats = team.telemetry, coverage = stats?.coverage;
  const today = Math.floor((stats ? Date.parse(stats.generatedAt) : Date.now()) / 86400000);
  const daily = new Map<number, number>(), ranked = new Map<string, Ranked>();
  const learned: Learned[] = [], crossed = new Map<string, Crossed>();
  const authors = new Map<string, {from: string; day: number; revision: string}>();
  for (const item of library) {
    if (!('scope' in item) || !item.learnedBy || !item.learnedAt || !members.has(item.learnedBy)) continue;
    const {assetId, name, learnedBy: from} = item;
    const learnedDay = Date.parse(item.learnedAt) / 86400000;
    if (!Number.isInteger(learnedDay) || learnedDay > today) continue;
    if (actorId === null || from === actorId) learned.push({assetId, name, category: item.category ?? 'core', day: learnedDay});
    if (item.revision) authors.set(assetId, {from, day: learnedDay, revision: item.revision});
  }
  let calls = 0, errors = 0;
  for (const row of stats?.capabilityDays ?? []) {
    const {assetId, actorId: to, count} = row;
    const item = assets.get(assetId);
    if (!item) continue;
    const {name} = item;
    // A current author and a same-name read alone prove nothing about the version actually used.
    const author = authors.get(assetId);
    const matched = author && row.revisions?.[author.revision];
    if (author && matched && to && members.has(to) && to !== author.from && row.day >= author.day &&
      (actorId === null || actorId === author.from || actorId === to)) {
      const key = JSON.stringify([assetId, to]);
      const path = crossed.get(key) ?? {assetId, name, from: author.from, to, learnedDay: author.day, readDay: row.day, count: 0};
      path.count += matched;
      path.readDay = Math.max(path.readDay, row.day);
      crossed.set(key, path);
    }
    if (actorId !== null && actorId !== to) continue;
    daily.set(row.day, (daily.get(row.day) ?? 0) + count);
    if (day === undefined ? row.day < today - 6 : row.day !== day) continue;
    const rank = ranked.get(assetId) ?? {assetId, name, count: 0, errors: 0};
    rank.count += count;
    rank.errors += row.errors;
    ranked.set(assetId, rank);
    calls += count;
    errors += row.errors;
  }
  const partial = coverage?.sessionsStaleOrPending || coverage?.missingFields.some(field =>
    field === 'session' || field === 'time' || (kind === 'tool' ? field === 'journal' : field === 'skills.source' || actorId !== null && field === 'skills.byActor'));
  const loading = !stats || (coverage?.sessionsStaleOrPending && !stats.capabilityDays?.length && !stats.daily?.length && !coverage.missingFields.length);
  return {total: library.length, shared: library.filter(s => s.public).length, calls, errors, used: ranked.size, today,
    status: loading ? 'loading' : partial || !stats?.capabilityDays ? 'partial' : 'ready',
    daily: Array.from(daily, ([day, count]) => ({day, count})).sort((a, b) => a.day - b.day),
    ranked: [...ranked.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    learned: learned.sort((a, b) => b.day - a.day || a.name.localeCompare(b.name)),
    crossed: [...crossed.values()].sort((a, b) => b.readDay - a.readDay || a.name.localeCompare(b.name))};
}
