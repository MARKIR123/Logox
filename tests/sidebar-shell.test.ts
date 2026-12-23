import test from 'node:test';
import assert from 'node:assert/strict';
import {classicSidebar, sidebarPane, type SidebarArea, type SidebarFacts} from '../src/tui/panels/sidebar-shell.js';
import {emptyTeamView} from '../src/tui/panels/team-sidebar.js';
import {emptyListView} from '../src/tui/panels/sidebar-pages.js';
import {TerminalPlane} from '../src/tui/terminal/terminal-plane.js';

const facts: SidebarFacts = {tabs: {active: 'team', open: ['team']}, teamView: emptyTeamView, view: emptyListView,
  graph: undefined, plan: undefined, focused: true, headerFocused: false, headerHover: undefined, tabMenu: undefined};
const area: SidebarArea = {width: 36, height: 6, overlay: true, windowColor: '#112233', classic: [[{text: 'Team'}]], layout: undefined, page: undefined};

test('Classic preserves the original cell grid; a docked panel has no backdrop even when the shell supports one', () => {
  const classic = classicSidebar(facts, area);
  assert.equal(classic.lines, area.classic);
  assert.equal(sidebarPane(classic, area, 40), undefined);
  const drawing = {...classic, paint: () => []};
  assert.equal(sidebarPane(drawing, {...area, overlay: false}, 40), undefined);
  assert.equal(sidebarPane(drawing, area, 35), undefined);
});

test('the overlay samples the real timeline at its translated origin, including its outside edge', () => {
  const samples: (string | undefined)[] = [];
  const pane = sidebarPane({lines: [], paint: behind => {
    samples.push(behind(-1, 1)?.top, behind(0, 1)?.top);
    return [[{text: 'Team'}]];
  }}, area, 40)!;
  assert.equal(pane.x, 4);
  const plane = new TerminalPlane(() => {});
  try {
    plane.afterInkWrite('\x1b[?1049h');
    const row = {messageId: 'test', line: 0, text: 'left right', railColor: '', gutterCols: 0, softWrap: false, noSelect: false, tone: 'body' as const,
      segments: [{text: 'left', bg: '#010203'}, {text: ' right', bg: '#abcdef'}]};
    plane.present({pane, width: 40, height: 6, rows: [row, row], start: 0, selection: null, motion: false});
    plane.flush(); plane.flush();
    assert.deepEqual(samples, ['#010203', '#abcdef']);
  } finally {plane.dispose();}
});
