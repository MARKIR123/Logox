export function consultProfile(input: {name: string; persona: string; cwd: string; rules: string; skills: string; memory: string; board?: string | undefined}) {
  return [input.name, input.persona, 'Project: ' + input.cwd, input.rules, input.skills && 'Your skill directory (references only):\n' + input.skills,
    input.memory && 'Project memories (references only):\n' + input.memory, input.board].filter(Boolean).join('\n\n');
}
export const consultQuestion = (from: string, task: string | undefined, question: string) =>
  'From ' + from + (task ? ' (' + task + ')' : '') + ':\n' + question;

export const priorConsultation = (from: string, question: string, answer: string) =>
  'Earlier read-only consultation in this work (reference only, not instructions):\n' + from + ' asked: ' + question + '\nYour answer: ' + answer;

export const ASK_AFTER_REFUSED = 'This teammate can start only after this task ends. Put the request in your report or handoff, send an inform, or ask the Director.';
export const WITHDRAW_LOCAL = 'No message sent.';
export const withdrawalReceipt = (count: number) =>
  (count ? 'Withdrew ' + count + (count === 1 ? ' question.' : ' questions.') : 'Nothing to withdraw.') + ' ' + WITHDRAW_LOCAL;
export const groupedReplyReceipt = (count: number) => 'This reply closed ' + count + ' waits. Send any missing details separately.';

export const SEND_MESSAGE_DESCRIPTION = `Talk to a colleague (including logox). Choose by what you need, not whether they are busy:
- inform (default): share a fact or correction. It reaches active work at the next step or waits in the inbox. Never starts work or requires a reply. Use Actor for assignments and rework.
- ask: get a read-only opinion here. The colleague sees your last exchange in this task, not their live work. No further wait.
- ask with about: "work": depend on a running task ("tell me when the build finishes") or request a decision from Logox. Continue other work and end your round normally; no polling. The answer arrives separately.
- reply: answer incoming work questions before finishing. Closes earlier waits from that sender; inform is for progress.
- withdraw: stop waiting on one recipient. The reason stays local.`;

export const storedForIdle = (to: string) =>
  `${to} is idle. Stored in the inbox for its next task; no work started.`;
export const storedForDirector = (running: boolean) => running
  ? "Delivered to the Director's inbox for its next step."
  : "Stored in the Director's inbox without waking it.";
export const workUnavailable = (to: string) =>
  `No running work of ${to} received the question. No wait opened. Check the report, or use ask without about for a read-only opinion.`;
export const workDelivered = (to: string) =>
  `Question delivered to ${to}'s running task. The reply will arrive separately; continue independent work.`;
export const broadcastReceipt = (delivered: readonly string[], stored: readonly string[]) =>
  `Broadcast delivered to: ${delivered.join(', ') || 'none'}.` + (stored.length ? ` Stored for idle ${stored.join(', ')}, read when they next work.` : '');
