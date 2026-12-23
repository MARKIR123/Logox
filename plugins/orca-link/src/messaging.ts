import type {TerminalPluginAPI, TerminalSession} from '../../../dist/src/terminal-plugin.js';
import {OrcaCli, terminalId} from './orca-cli.js';
import {ORCA_DESCRIPTION} from './prompt.js';

const parameters = {
  type: 'object', additionalProperties: false, required: ['action'],
  properties: {
    action: {type: 'string', enum: ['list', 'ask', 'reply']},
    to: {type: 'array', minItems: 1, maxItems: 8, items: {type: 'string', pattern: terminalId.source}},
    subject: {type: 'string', minLength: 1, maxLength: 160},
    message: {type: 'string', minLength: 1, maxLength: 8000},
    replyTo: {type: 'string', pattern: '^msg_[\\w-]{1,120}$'},
  },
};
const clean = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim();
const error = (text: string) => ({text, isError: true});
const unique = (ids: unknown): ids is string[] => Array.isArray(ids) && ids.length > 0 && ids.length <= 8 &&
  ids.every(id => typeof id === 'string') && new Set(ids).size === ids.length;

type Peer = Awaited<ReturnType<OrcaCli['peers']>>[number];
function agentName(target: Peer, peers: Peer[]) {
  const label = (p: Peer) => {
    const source = clean(p.identity ?? '').slice(0, 24) || 'Terminal';
    const title = clean(p.title).slice(0, 32);
    return title && title !== source ? source + ' (' + title + ')' : source;
  };
  const name = label(target);
  return peers.some(p => p.id !== target.id && label(p) === name) ? name + ' · ' + target.id.slice(5, 13) : name;
}

/** The target comes from a live project endpoint, never a title, message body or a previous tool's output text. */
export function registerMessaging(api: TerminalPluginAPI, cli: OrcaCli,
  recipient: (session: TerminalSession, id: string) => {id: string; signal: AbortSignal; run?: string} | undefined) {
  api.registerTool('OrcaLink', {
    description: ORCA_DESCRIPTION, parameters,
    outbound({action, to, subject, message, replyTo}) {
      if (typeof message !== 'string') return;
      if (action === 'ask' && unique(to) && typeof subject === 'string') return {service: 'Orca', to: to.join(', '), summary: subject, message};
      if (action === 'reply' && typeof replyTo === 'string') return {service: 'Orca', to: recipient(api.session(), replyTo)?.id ?? replyTo, summary: 'Reply', message};
      return;
    },
    async handler(args, session, signal) {
      const {action, to, subject, message, replyTo} = args;
      const only = (...fields: string[]) => Object.keys(args).every(key => key === 'action' || fields.includes(key));
      if (action === 'list' && only()) {
        return {text: JSON.stringify((await cli.peers(api.cwd, signal)).map(p => ({...p, title: clean(p.title).slice(0, 120)})))};
      }
      if (typeof message !== 'string' || !message.trim() || message.length > 8000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(message)) {
        return error('Use list alone or provide a plain message for ask or reply.');
      }
      if (action === 'reply' && only('replyTo', 'message') && typeof replyTo === 'string') {
        const peer = recipient(session, replyTo);
        if (!peer) return error('Not sent. Use the replyTo of a request received in this session.');
        const bound = AbortSignal.any([signal, peer.signal]);
        const peers = await cli.peers(api.cwd, bound, peer.id);
        const target = peers.find(p => p.id === peer.id);
        if (!target) return error('Not sent. The terminal is no longer in this project.');
        const outbound = {service: 'Orca', to: agentName(target, peers), summary: 'Reply', message};
        try {
          const id = await cli.reply(replyTo, message, bound, peer.run);
          return {text: `Accepted by Orca: ${peer.id} · ${id}`, outbound};
        } catch {return {...error('Reply unconfirmed. Check before resending.'), outbound};}
      }
      if (action !== 'ask' || !only('to', 'subject', 'message') || !unique(to) || !to.every(t => terminalId.test(t)) ||
          typeof subject !== 'string' || !subject || clean(subject) !== subject || subject.startsWith('-')) {
        return error('Not sent. Ask with distinct terminal IDs in to, one single-line subject and a message.');
      }
      const [peers, run] = await Promise.all([cli.peers(api.cwd, signal), cli.currentRun(signal)]);
      const live = new Map(peers.map(p => [p.id, p]));
      const accepted: {peer: string; messageId: string; name: string}[] = [], issues: string[] = [];
      const names: string[] = [];
      for (const peer of to) {
        const target = live.get(peer);
        const name = target ? agentName(target, peers) : peer;
        if (!target || signal.aborted) {
          issues.push(`Not sent: ${peer} (${signal.aborted ? 'cancelled' : 'not an online agent in this project'})`);
          names.push(name + ' (not sent)');
          continue;
        }
        try {
          const messageId = await cli.ask(peer, subject, message, run, signal);
          accepted.push({peer, messageId, name});
          names.push(name);
        } catch {
          issues.push(`Unconfirmed: ${name} · ${peer}. Check before resending.`);
          names.push(name + ' (unconfirmed)');
        }
      }
      return {
        text: [...issues, ...accepted.map(({peer, name, messageId}) => `Accepted by Orca: ${name} · ${peer} · ${messageId}`)].join('\n'),
        isError: !!issues.length, outbound: {service: 'Orca', to: names.join(', '), summary: subject, message},
        ...(accepted.length ? {receipt: JSON.stringify({run, accepted})} : {}),
      };
    },
  });
}
