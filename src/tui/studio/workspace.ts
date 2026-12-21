import {basename} from 'node:path';
import {type SkillResource} from '../../resources/manager.js';
import {messageFrame} from '../../runtime/message-frame.js';
import type {RuntimeStore} from '../../runtime/store.js';
import type {FileChange} from '../../tools/WriteTool/record.js';
import {insert, type Draft} from '../input/editor.js';
import {appendQuote} from '../input/quote.js';
import {studioSnapshot, type StudioActor, type StudioPaper} from './snapshot.js';

/** Only the saved, bounded preview. Never open a path supplied by the browser or reread the current file. */
function excerpt(file: FileChange): string {
  const delta = file.stats ? `+${file.stats.added} −${file.stats.removed}` : '';
  const patch = file.hunks?.map(h => `@@ −${h.oldStart} +${h.newStart} @@\n${h.lines.join('\n')}`).join('\n');
  return [file.kind, delta, patch ? '\n' + patch : '· No preview recorded', file.truncated ? '\n[Partial preview]' : ''].filter(Boolean).join(' ');
}

export function workroom(store: RuntimeStore, session: string, actors: readonly StudioActor[], cwd: string,
  skills: readonly SkillResource[], recipient: string) {
  const view = studioSnapshot(store, session, actors, cwd);
  const frame = messageFrame(store.getSnapshot());
  const changes: StudioPaper[] = [];
  const names = new Map(view.members.map(m => [m.id, m.name]));
  let remaining = 48000;
  for (let i = frame.length - 1; i >= Math.max(0, frame.length - 800) && changes.length < 20 && remaining > 0; i--) {
    const msg = frame.at(i);
    if (!msg?.step || msg.sessionId !== session || msg.step.terminalVisibility === 'silent' || !names.has(msg.ownerId)) continue;
    const add = (change: FileChange | undefined, call: string) => {
      if (!change || remaining <= 0 || changes.length >= 20) return;
      const name = basename(change.path);
      const text = excerpt(change);
      if (text.length > remaining) return;
      remaining -= text.length;
      changes.push({id: 'change:' + msg.id + ':' + call, owner: msg.ownerId, time: msg.time ?? 0,
        source: `${names.get(msg.ownerId)} · ${name} · saved change`, title: name, text});
    };
    add(msg.step.facts?.file, 'file');
    for (const [n, child] of (msg.step.script ?? []).entries()) add(child.facts?.file, String(n));
  }
  const methods = skills.filter(s => s.source === 'project' && s.public).slice(0, 100).map(s => ({
    id: 'method:' + s.name + ':' + s.revision, title: s.name, owner: s.learnedBy ?? '', source: `Team skill · ${s.name}`,
    time: s.learnedAt ? Date.parse(s.learnedAt) || 0 : 0, text: s.description.slice(0, 1400) || 'Open /skills in Logox for the full method.',
  }));
  return {...view, changes, methods, recipient: names.get(recipient) ?? recipient};
}

/** Check the selection against the *current* projection. A stream may have appended, but not replaced the selected text. */
export function annotation(data: unknown, view: ReturnType<typeof workroom>): ((current: Draft) => Draft) | undefined {
  if (!data || typeof data !== 'object') return;
  const {id, offset, text, note} = data as Record<string, unknown>;
  if (typeof id !== 'string' || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
      typeof text !== 'string' || !text.trim() || text.length > 4000 || typeof note !== 'string' || note.length > 1800) return;
  const item = [...view.papers, ...view.changes, ...view.methods].find(p => p.id === id);
  if (!item || !item.text.startsWith(text, offset)) return;
  const line = item.text.slice(0, offset).split('\n').length;
  const quote = {text, source: `${item.source} · line ${line}`};
  return draft => {
    const next = appendQuote(draft, quote);
    return next === draft || !note.trim() ? next : insert(next, note.trim() + '\n');
  };
}
