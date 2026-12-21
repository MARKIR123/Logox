import {relative} from 'node:path';
import type {ActorContext} from '../actors/ensemble.js';
import {boardHandoff} from '../actors/bulletin-handoff.js';
import type {RequestAssemblyDeps} from './request.js';
import {projectRulesSection} from '../prompts/boundary.js';
import {consultProfile, consultQuestion, priorConsultation} from '../tools/coordination/SendMessageTool/prompt.js';
import {messageFrame} from '../runtime/message-frame.js';
import {callArgs} from '../tools/ui-format.js';
import type {RuntimeSnapshot} from '../runtime/contracts.js';
import {runConsult} from '../tools/coordination/SendMessageTool/consult.js';

function exchange(message: RuntimeSnapshot['messages'][number], to: string) {
  const step = message.step;
  if (step?.state !== 'completed' || !step.facts?.consultation || !step.call) return;
  const args = callArgs(step.call);
  if (args.to === to && typeof args.message === 'string') return priorConsultation(message.ownerId, args.message, step.facts.consultation.answer);
}

/** A formal assignment can pick up the last exchange, even when another teammate asked. */
export function consultationHandoff(snapshot: RuntimeSnapshot, context: ActorContext) {
  const root = context.rootActivityId;
  if (!root) return;
  const work = snapshot.activities.filter(a => a.sessionId === context.sessionId && (a.rootActivityId ?? a.activityId) === root);
  const messages = messageFrame(snapshot).forActivities(new Set(work.map(a => a.activityId)));
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.ownerId === context.ownerId && m.activityId !== context.activityId) break;
    const prior = exchange(m, context.ownerId);
    if (prior) return prior;
  }
}

type Desk = Pick<RequestAssemblyDeps, 'cwd' | 'actors' | 'taskModels' | 'tools' | 'contexts' | 'configureMeter'> & {
  snapshot: RuntimeSnapshot;
  resources: RequestAssemblyDeps['extensions']['resources'];
  memories: readonly {scope: string; name: string; learnedBy?: string | undefined}[];
};

/** Use the colleague's perspective, never their inbox, prior conversation or authority. */
export async function consultColleague(desk: Desk, to: string, question: string, context: ActorContext) {
  const {cwd, actors, taskModels, tools, resources} = desk;
  const role = actors.find(to);
  if (!role) throw new Error('Actor is no longer available: ' + to);
  const {provider, model} = taskModels.consultation(to);
  const directory = resources.skillsFor({actorId: to, skills: role.skills});
  const skills = directory.map(s => s.name + (s.source === 'project' ? ' (' + relative(cwd, s.path) + ')' : '') +
    ': ' + s.description.slice(0, 140)).join('\n').slice(0, 5000);
  const memory = desk.memories.filter(m => m.scope === 'project' && m.learnedBy === to)
    .map(m => '.logox/memory/' + m.name + '.md').join('\n').slice(0, 1500);
  const board = await boardHandoff(cwd, question);
  const system = consultProfile({name: role.name, persona: role.prompt, cwd, rules: projectRulesSection(resources.snapshot().guidelines),
    skills, memory, board: board?.text});
  await desk.configureMeter(context.ownerId);
  const meter = desk.contexts.meter(context);
  // Unlike formal handoff, a follow-up cannot borrow a sibling activity's exchange.
  const messages = messageFrame(desk.snapshot).forActivity(context.activityId);
  const current = consultQuestion(context.ownerId, context.taskTitle, question);
  let prior: string | undefined;
  for (let i = messages.length - 1; i >= 0 && !prior; i--) {
    const m = messages[i]!;
    if (m.sessionId === context.sessionId && m.ownerId === context.ownerId) prior = exchange(m, to);
  }
  const answer = await runConsult({cwd, provider, model, context, system, question: prior ? prior + '\n\n' + current : current,
    execute: (call, principal) => tools.execute(call, principal), forget: (session, worker) => tools.forgetFileViews(session, worker),
    onRequest: () => meter.recordRequest('automa'), onUsage: turn => meter.chargeUsage(turn.usage, model, 'automa')});
  return {model, answer};
}
