// The footer notice: a held one-line message with a tone, `flash` to show one for a while, and the observer that turns new
// system status messages of the current window into notices. Every record present at mount or session change is baselined,
// so replays and window switches never re-toast history.
import {useEffect, useRef, useState} from 'react';
import {isDirector} from '../../runtime/director-id.js';
import {messageFrame} from '../../runtime/message-frame.js';
import type {RuntimeSnapshot} from '../../runtime/contracts.js';
import type {RuntimeStore} from '../../runtime/store.js';
import {safeText} from '../terminal/text.js';
import type {NoticeTone} from './notification-line.js';

export function useNotices({store, sessionId, currentView, snapshot}: {store: RuntimeStore; sessionId: string; currentView: string; snapshot: RuntimeSnapshot}) {
  const [notice, setNoticeText] = useState('');
  const [noticeTone, setNoticeTone] = useState<NoticeTone>('info');
  const setNotice = (text: string, tone: NoticeTone = 'info') => {setNoticeText(text); setNoticeTone(tone);};
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flash = (text: string, duration = 3500, tone: NoticeTone = 'info') => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    setNotice(text, tone); noticeTimer.current = setTimeout(() => setNotice(''), duration);
  };
  useEffect(() => () => {if (noticeTimer.current) clearTimeout(noticeTimer.current);}, []);
  // Baseline every record already present at mount or session change. Replays and window switches never re-toast history.
  const observedSystems = useRef<{store: RuntimeStore; sessionId: string; view: string; checkedLength: number; lastId: string; ids: Set<string>} | null>(null);
  if (observedSystems.current === null) {
    observedSystems.current = {store, sessionId, view: currentView, checkedLength: snapshot.messages.length, lastId: snapshot.messages.at(-1)?.id ?? '', ids: new Set(snapshot.messages.map(message => message.id))};
  }
  useEffect(() => {
    const previous = observedSystems.current!;
    if (previous.store !== store || previous.sessionId !== sessionId) {
      observedSystems.current = {store, sessionId, view: currentView, checkedLength: snapshot.messages.length, lastId: snapshot.messages.at(-1)?.id ?? '', ids: new Set(snapshot.messages.map(message => message.id))};
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
      setNotice('');
      return;
    }
    if (previous.view !== currentView) {
      previous.view = currentView;
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
      setNotice('');
    }
    // Fast path: when no new messages were appended to the end, skip scanning the whole history.
    const msgs = messageFrame(snapshot);
    const prefixStable = msgs.length >= previous.checkedLength &&
      (previous.checkedLength === 0 || msgs.at(previous.checkedLength - 1)?.id === previous.lastId);
    const startIndex = prefixStable ? previous.checkedLength : 0;
    previous.checkedLength = msgs.length;
    previous.lastId = msgs.at(-1)?.id ?? '';
    if (startIndex >= msgs.length) return;
    let latest = '', latestTone: NoticeTone = 'info';
    for (let i = startIndex; i < msgs.length; i++) {
      const message = msgs.at(i)!;
      if (previous.ids.has(message.id)) continue;
      previous.ids.add(message.id);
      if (message.role === 'system' && message.systemPresentation === 'status' && !message.systemReplay &&
          message.sessionId === sessionId && (isDirector(currentView) || message.ownerId === currentView)) {
        latest = message.text;
        latestTone = message.systemEventKind === 'command_error' || message.systemEventKind === 'model_error' ? 'error' : message.systemEventKind === 'command_result' ? 'success' : 'info';
      }
    }
    if (latest) flash(safeText(latest).replace(/\n/g, ' '), 3500, latestTone);
  }, [store, sessionId, currentView, messageFrame(snapshot)]);
  return {notice, noticeTone, setNotice, flash};
}
