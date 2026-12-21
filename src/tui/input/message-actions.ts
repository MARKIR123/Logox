import {useEffect, useRef, useState} from 'react';
import type {Key} from 'ink';
import type {MessageRewindPreview} from '../../application-sessions.js';
import {userLabel} from '../../config/user-profile.js';
import {parseSynopsis} from '../../context/synopsis.js';
import {formatFinishTime} from '../appearance/animation.js';
import {copyToClipboard} from '../terminal/clipboard.js';
import type {SgrMouseEvent} from '../terminal/mouse.js';
import type {EchoesQuote} from '../panels/echoes-types.js';
import type {OverlaidView} from '../timeline/timeline-overlay.js';
import {marginAt, previewRows, verbs, withMargin, type Confirmation, type DecisionRow, type MarginFocus, type MarginRow, type MarginTarget, type Verb} from '../timeline/message-margin.js';
import type {ShellContext} from './shell-context.js';

export interface MessageRewind {
  preview(messageId: string): Promise<MessageRewindPreview>;
  confirm(preview: MessageRewindPreview): Promise<void>;
}
export interface MessageControls {
  key(ctx: ShellContext, input: string, key: Key): boolean;
  mouse(ctx: ShellContext, event: SgrMouseEvent): boolean;
}

export function messageExcerpt(target: MarginTarget, ctx: Pick<ShellContext, 'roles'>): EchoesQuote {
  const text = target.kind !== 'reply' ? target.text :
    target.replies.map(m => parseSynopsis(m.text).answer.trimEnd()).filter(Boolean).join('\n\n');
  const time = target.kind === 'peer' ? undefined : target.time;
  const name = target.kind === 'user' ? userLabel() : ctx.roles[target.owner]?.name ?? target.owner;
  return {text, source: time ? `${name} · ${formatFinishTime(time)}` : name};
}

type Picked = {target: MarginTarget; verb: Verb} | 'Confirm' | 'Cancel';
interface Block {id: string; text: string}

export function useMessageActions(enabled: boolean, owner: string, width: number, height: number, color: string,
    rewind: MessageRewind | undefined, quote: (value: EchoesQuote) => void) {
  const [focus, setFocus] = useState<MarginFocus>();
  const [decision, setDecision] = useState<Confirmation>();
  const ticket = useRef<object | undefined>(undefined);
  const hold = useRef<{id: string; timer: ReturnType<typeof setTimeout>} | undefined>(undefined);
  const pressed = useRef<Picked | undefined>(undefined);
  const cancelTimer = () => {if (hold.current) {clearTimeout(hold.current.timer); hold.current = undefined;}};
  const reset = () => {
    cancelTimer(); pressed.current = undefined; ticket.current = undefined;
    setDecision(undefined); setFocus(undefined);
  };
  useEffect(() => {
    reset();
    return () => {cancelTimer(); ticket.current = undefined;};
  }, [owner, enabled]);
  const decorateView = (view: OverlaidView): OverlaidView => {
    if (!enabled) return view;
    if (decision) return {...view, rows: previewRows(view.rows, decision, width, height)};
    if (!focus || !view.rows.some(r => (r as MarginRow).marginTarget?.id === focus.id)) return view;
    return {...view, rows: view.rows.map(row => withMargin(row as MarginRow, width, focus, color, !!rewind))};
  };
  const fail = (ctx: ShellContext, error: unknown) => {
    reset(); ctx.flash(error instanceof Error ? error.message : String(error), 5000, 'warning');
  };
  const occupied = (ctx: ShellContext) => !!ctx.latestDrafts.current[owner]?.text;
  const clearDraft = 'Clear or save your draft before rewinding.';
  const confirm = (ctx: ShellContext) => {
    if (!decision || decision.busy || !rewind || ticket.current) return;
    if (occupied(ctx)) return fail(ctx, clearDraft);
    if (!ctx.readingRows().some(row => (row as DecisionRow).choices?.length)) return fail(ctx, 'Make room for the rewind preview and try again.');
    ticket.current = decision;
    setDecision({...decision, busy: true});
    void rewind.confirm(decision.preview).then(reset, e => fail(ctx, e));
  };
  const copy = (ctx: ShellContext, text: string) => {
    if (text && copyToClipboard(ctx, text)) ctx.flash('Copied to clipboard', 1600, 'success');
  };
  const activate = (ctx: ShellContext, pick: Picked) => {
    if (pick === 'Cancel') return reset();
    if (pick === 'Confirm') return confirm(ctx);
    const {verb, target} = pick;
    reset();
    if (verb === 'Rewind' && rewind && target.kind === 'user') {
      if (occupied(ctx)) return fail(ctx, clearDraft);
      const request = ticket.current = {};
      void rewind.preview(target.id).then(preview => {
        if (ticket.current !== request) return;
        ticket.current = undefined;
        if (occupied(ctx)) return fail(ctx, clearDraft);
        if (preview.ownerId !== owner || !ctx.readingRows().some(r => (r as MarginRow).marginTarget?.id === target.id))
          return fail(ctx, 'The selected message moved. Select it again.');
        setDecision({preview, busy: false});
      }, e => {if (ticket.current === request) fail(ctx, e);});
    } else if (verb === 'Open' && target.kind === 'peer') ctx.switchView(target.owner);
    else {
      const excerpt = messageExcerpt(target, ctx);
      if (verb === 'Quote') quote(excerpt);
      if (verb === 'Copy') copy(ctx, excerpt.text);
    }
  };
  const pickAt = (row: (MarginRow & DecisionRow) | undefined, x: number): Picked | undefined => {
    if (decision) return row?.choices?.find(b => x >= b.left && x < b.right)?.name;
    const button = row?.buttons?.find(b => x >= b.left && x < b.right);
    if (button && row?.marginTarget) return {target: row.marginTarget, verb: button.verb};
    return;
  };
  const same = (a: Picked, b: Picked | undefined) => a === b || typeof a === 'object' && typeof b === 'object' && a.target.id === b.target.id && a.verb === b.verb;
  const controls: MessageControls = {
    mouse(ctx, event) {
      if (!enabled) return false;
      if (decision?.busy) return true;
      if (event.action.startsWith('wheel')) {
        if (!decision) reset();
        return !!decision;
      }
      if (ctx.gesture.current || ctx.inputDrag.current || ctx.scrollerDragRef.current || ctx.theater.pointerCaptured()) return false;
      const {x, y, action} = event;
      const rows = ctx.readingRows() as readonly (MarginRow & DecisionRow)[];
      const row = x < width && y < height && !ctx.theater.hit(x, y) ? rows[y] : undefined;
      const here = pickAt(row, x);
      if (pressed.current && (action === 'drag' || action === 'release')) {
        const start = pressed.current;
        pressed.current = undefined;
        if (action === 'release' && same(start, here)) activate(ctx, start);
        return true;
      }
      if (action === 'press' && event.button === 0) {
        cancelTimer(); pressed.current = here;
        if (here) return true;
        if (!decision && focus) setFocus(undefined);
      }
      if (decision) {
        const hot = typeof here === 'string' ? here : undefined;
        if (hot !== decision.hot) setDecision({...decision, hot});
        return true;
      }
      if (action !== 'move') return false;
      if (ctx.selection) {cancelTimer(); if (focus) setFocus(undefined); return false;}
      const target = row && marginAt(rows, y);
      const id = target?.id;
      if (hold.current?.id !== id) cancelTimer();
      if (id && focus?.id === id) {
        const verb = typeof here === 'object' ? here.verb : undefined;
        if (focus.verb !== verb || focus.keyboard) setFocus({id, verb});
        if (verb) return true;
      } else {
        if (focus) setFocus(undefined);
        if (id && !hold.current) hold.current = {id, timer: setTimeout(() => {
          hold.current = undefined;
          setFocus({id});
        }, 140)};
      }
      return false;
    },
    key(ctx, input, key) {
      if (!enabled) return false;
      cancelTimer();
      if (decision || ticket.current) {
        if (key.ctrl && input === 'c' && !decision?.busy) {reset(); return true;}
        if (key.escape && !decision?.busy) reset();
        else if (decision && key.return && key.eventType !== 'repeat') confirm(ctx);
        return true;
      }
      const enter = key.meta && input === 'm';
      if (!enter && !focus?.keyboard) {
        if (focus) setFocus(undefined);
        return false;
      }
      const rows = ctx.readingRows() as readonly MarginRow[];
      const options: (MarginTarget | Block)[] = [];
      for (const row of rows) {
        if (row.marginTarget) options.push(row.marginTarget);
        const block = row.hits?.find(hit => hit.action.kind === 'copy_text');
        if (block && block.action.value && row.hover) options.push({id: row.hover.foldId, text: block.action.value});
      }
      const i = options.findIndex(t => t.id === focus?.id);
      const current = options[i];
      const select = (next?: MarginTarget | Block, verb?: Verb) => {
        const hover = next && !('kind' in next) ? next.id : null;
        ctx.hoveredFoldIdRef.current = hover; ctx.setHoveredFoldId(hover);
        if (!next) return reset();
        setFocus({id: next.id, keyboard: true, verb: verb ?? 'Copy'});
      };
      if (enter) {
        if (current && focus?.keyboard) select();
        else if (options.length) select(options.at(-1));
        else ctx.flash('No message actions in view', 1800);
      } else if (!current || key.escape) select();
      else if (key.upArrow || key.downArrow) select(options[i + (key.upArrow ? -1 : 1)] ?? current);
      else if ((key.leftArrow || key.rightArrow) && 'kind' in current) {
        const items = verbs(current, !!rewind);
        select(current, items[items.indexOf(focus?.verb ?? 'Copy') + (key.leftArrow ? -1 : 1)] ?? focus?.verb);
      } else if (key.return && key.eventType !== 'repeat') {
        select();
        if ('kind' in current) activate(ctx, {target: current, verb: focus?.verb ?? 'Copy'});
        else copy(ctx, current.text);
      } else if (!key.leftArrow && !key.rightArrow) {select(); return false;}
      return true;
    },
  };
  return {controls, decorateView, modal: !!decision};
}
