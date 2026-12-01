export const ASK_AFTER_REFUSED = 'This teammate can start only after this task ends. Put the request in your report or handoff, send an inform, or ask the Director.';
export const ASK_WITHDRAWN = 'Any open questions from this activity to the recipient are now withdrawn. No reply is needed.';

export const SEND_MESSAGE_DESCRIPTION = `Send high-signal coordination data to an actor, Director (logox), or all. Recipients get it at their next step boundary without a duplicate card. Say what the message is with \`type\`:
- \`inform\` (default): one way. It needs no answer, so do not wait for one and do not send courtesy replies.
- \`ask\`: you need an answer. The call returns at once, so keep working on whatever does not depend on it. Your task cannot finish until the answer arrives: if nothing else is left, end your round as usual, your task stays open at no cost, and you resume when the reply comes (as the Director, the reply wakes you, so you can end your round). An \`ask\` to \`all\`, or to a teammate who has not been dispatched, is refused. Ask Director instead.
- \`reply\`: your final answer to someone's \`ask\`. A question can take several messages to settle: if you cannot answer yet, keep working, or send \`inform\` to say what you need; send \`reply\` when you have the answer, and always before you finish.
- \`withdraw\`: close your own open questions to one recipient without waiting for a reply. Give a short reason in \`message\`. Use \`inform\` separately if they need an update.

To depend on a teammate's work, \`ask\` them to tell you when it is ready, rather than watching for files: a file changing does not mean it is finished. For completed peers, \`inform\` is recorded passively unless \`wake: true\` is set for a rework pass; an \`ask\` always wakes them.`;
