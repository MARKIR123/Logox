export const ASK_AFTER_REFUSED = 'This teammate can start only after this task ends. Put the request in your report or handoff, send an inform, or ask the Director.';
export const ASK_WITHDRAWN = 'Any open questions from this activity to the recipient are now withdrawn. No reply is needed.';

export const SEND_MESSAGE_DESCRIPTION = `Send high-signal coordination data to an actor, Director (logox), or all. Recipients get it at their next step boundary without a duplicate card. Say what the message is with \`type\`:
- \`inform\` (default): one way. It needs no answer, so do not wait for one and do not send courtesy replies.
- \`ask\`: you need an answer. The call returns at once, so keep working on whatever does not depend on it. Your task cannot finish until the answer arrives: if nothing else is left, end your round as usual, your task stays open at no cost, and you resume when the reply comes (as the Director, the reply wakes you, so you can end your round). An \`ask\` to \`all\`, or to a teammate who has not been dispatched, is refused. Ask Director instead.
- \`reply\`: your final answer to someone's \`ask\`. A question can take several messages to settle: if you cannot answer yet, keep working, or send \`inform\` to say what you need; send \`reply\` when you have the answer, and always before you finish.
- \`withdraw\`: close your own open questions to one recipient without waiting for a reply. Give a short reason in \`message\`. Use \`inform\` separately if they need an update.

To depend on a teammate's work, \`ask\` them to tell you when it is ready, rather than watching for files: a file changing does not mean it is finished. An \`inform\` to an idle recipient, the Director included, waits in its inbox until it next works; set \`wake: true\` only when it must act now. An \`ask\` always wakes.`;

/** Receipts for an `inform` stored in an idle recipient's inbox: what happened, what follows, and how to change it. */
export const storedForIdle = (to: string) =>
  `${to} is idle: the message waits in its inbox and ${to} reads it when it next works. If ${to} must act on it now, send a short follow-up with wake: true; it then reads both.`;
export const storedOffStage = (to: string) =>
  `${to} has no task in this work: the message waits in its inbox and is read only if ${to} is dispatched. If ${to} must act on it, ask the Director (logox).`;
export const storedForDirector = (running: boolean) => running
  ? 'Delivered to the Director\'s inbox; it reads it at its next step.'
  : 'Stored in the Director\'s inbox without waking it; it reads it at its next wake or human turn. If you need a decision now, use type "ask" or wake: true.';
export const broadcastReceipt = (delivered: readonly string[], stored: readonly string[]) =>
  `Broadcast delivered to: ${delivered.join(', ') || 'none'}.` + (stored.length ? ` Stored for idle ${stored.join(', ')}, read when they next work; send wake: true to one that must act now.` : '');
