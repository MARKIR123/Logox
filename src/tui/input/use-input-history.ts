// Per-session, per-window input history: the human messages already in the store are recorded as they appear, so Up/Down
// recall survives a session restore and a window switch. History objects live in refs and are never recreated.
import {useRef} from 'react';
import {messageFrame} from '../../runtime/message-frame.js';
import type {RuntimeSnapshot} from '../../runtime/contracts.js';
import {inputKind} from '../../runtime/provenance.js';
import {InputHistory} from './editor.js';

export function useInputHistory(snapshot: RuntimeSnapshot, sessionId: string) {
  const inputHistories = useRef(new Map<string, InputHistory>());
  const historyMessages = useRef(new Set<string>());
  const scanned = useRef({sessionId: '', length: 0, lastId: ''});
  const historyFor = (ownerId: string) => {
    const key = sessionId + ':' + ownerId;
    let history = inputHistories.current.get(key);
    if (!history) {history = new InputHistory(); inputHistories.current.set(key, history);}
    return history;
  };
  const msgs = messageFrame(snapshot);
  const prev = scanned.current;
  const prefixStable = prev.sessionId === sessionId && msgs.length >= prev.length &&
    (prev.length === 0 || msgs.at(prev.length - 1)?.id === prev.lastId);
  const startIndex = prefixStable ? prev.length : 0;
  scanned.current = {sessionId, length: msgs.length, lastId: msgs.at(-1)?.id ?? ''};
  for (let i = startIndex; i < msgs.length; i++) {
    const message = msgs.at(i)!;
    if (message.sessionId !== sessionId || historyMessages.current.has(message.id)) continue;
    historyMessages.current.add(message.id);
    if (message.role === 'user' && inputKind(message) === 'human') historyFor(message.ownerId).record(message.text, message.attachments);
  }
  return historyFor;
}
