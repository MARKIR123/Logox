import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {act} from 'react';
import {initialDemoSceneState} from '../src/demo/scene.js';
import {RuntimeStore} from '../src/runtime/store.js';
import {classicFooter} from '../src/tui/status/classic-footer.js';
import {useFooterFacts, type FooterFacts, type FooterSource} from '../src/tui/status/footer-facts.js';
import {useFooterLayout, type FooterPlan, type FooterShell} from '../src/tui/status/footer-shell.js';
import {renderTerminal} from '../src/tui/terminal/terminal.js';
import {TerminalScreen} from './terminal-screen.js';

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
class TerminalInput extends PassThrough {
  isTTY = true; setRawMode(): this {return this;} ref(): this {return this;} unref(): this {return this;}
}

test('one footer projection survives shell changes, exposes no style, and reads a companion only on demand', async () => {
  const store = new RuntimeStore(), output = new TerminalScreen(), reads: string[] = [];
  output.columns = 100; output.rows = 10;
  store.activities.create({sessionId: 's', activityId: 'review', ownerId: 'kalon', kind: 'actor',
    title: 'Color review', status: 'waiting_input', stage: 'Reviewing', detail: ''});
  const source: FooterSource = {getStatus: ownerId => {
    reads.push(ownerId); return {ownerId, name: ownerId, symbol: 'Z', color: 'red', state: 'busy'};
  }, currentView: 'logox', structureRev: 0, themeVersion: 0, statusRevision: 0, layout: null,
    snapshot: store.getSnapshot(), sessionId: 's', shellJobs: undefined, noticeBoard: undefined, backgroundWaiting: 2, roles: {},
    demoScene: false, own: false, request: undefined, scenario: undefined, pending: [], activities: [], scene: initialDemoSceneState,
    notice: '', noticeTone: 'info', closing: false};
  let plan!: FooterPlan, facts!: FooterFacts;
  function Frame({shell = classicFooter, rows = 8, hover = false, notice = '', width = 96}: {shell?: FooterShell; rows?: number; hover?: boolean; notice?: string; width?: number}) {
    const data = useFooterFacts({...source, notice});
    facts = data.facts;
    plan = useFooterLayout(shell, data, {width, footerHeight: shell.height(rows, true), roles: source.roles, windowColor: 'red',
      hoveredPill: hover ? 'kalon' : null, hoveredWidget: null, hoveredNotice: null, menuHeight: 0, queuedHere: 0, theaterHover: undefined});
    return plan.bar;
  }
  let app!: ReturnType<typeof renderTerminal>;
  await act(async () => {app = renderTerminal(<Frame/>, {stdin: new TerminalInput(), stdout: output, stderr: output,
    interactive: true, alternateScreen: true, patchConsole: false, exitOnCtrlC: false});});
  try {
    assert.deepEqual(facts.actors, [{ownerId: 'kalon', id: 'review', state: 'question'}]);
    assert.deepEqual(facts.status, {ownerId: 'logox', name: 'logox', state: 'busy'});
    const mark = plan.activePills[0]!, row = output.lines.find(line => line.includes('kalon answer'))!;
    assert.equal(row.slice(mark.startX, mark.endX).trim(), mark.icon + ' kalon answer');
    assert.equal(mark.endX, 96);
    const notice = plan.footerNote.notice!, part = notice.regions[0]!;
    assert.match(output.lines.find(line => line.includes('Ctrl+R'))!.slice(part.x0, part.x1), /2 sessions need input/);
    assert.deepEqual(notice.effect(part.id), {kind: 'action', action: {kind: 'command', name: 'resume'}});
    const original = plan.footerLayout;
    await act(async () => app.rerender(<Frame hover/>));
    await app.waitUntilRenderFlush();
    assert.equal(plan.footerLayout, original);
    assert.match(output.lines.join('\n'), /Color review.*Awaiting your answer/);
    assert.equal(plan.footerNote.notice, undefined);
    const other: FooterShell = {...classicFooter, pills: () => []};
    await act(async () => app.rerender(<Frame shell={other}/>));
    assert.equal(plan.activePills.length, 0);
    assert.equal(facts.actors.length, 1);
    await act(async () => app.rerender(<Frame rows={7} width={20} notice="Paused"/>));
    assert.equal(plan.footerStatusText, 'Paused');
    assert.equal(plan.activePills[0]?.compact, true);
    assert.equal(plan.footerNote.notice, undefined);
    assert.equal(plan.noticeInline, true);
    assert.deepEqual(reads, ['logox', 'kalon']);
    assert.equal(classicFooter.height(1, true), 0);
  } finally {await act(async () => app.unmount());}
});
