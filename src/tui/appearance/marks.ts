/**
 * Every sign the interface shows, with the one thing it means. Shapes keep to their subject: a square is one tool call, a circle is a task or a connection,
 * a small triangle folds, a corner hangs a result under its cause. The Gallery's Marks page draws this list and `tests/marks.test.ts` keeps it complete:
 * a sign in the sources that is neither here nor a drawing stroke fails, and so does an entry whose `source` no longer holds the sign.
 */
import {palette} from '../../config/theme-palette.js';
import type {NodeStatus} from '../../runtime/plan.js';
import {ownerColor, ownerStyle} from './actor-style.js';
import {activityDot, tideFrame} from './animation.js';
import {callMark, callMarkColor} from './call-mark.js';
import {PLAN_GLYPHS, planStatusColor} from './plan-status.js';

export interface MarkEntry {
  readonly name: string;
  /** The sign in the active theme; `now` moves the ones that move. */
  readonly glyph: (now: number) => string;
  readonly color: (accent: string) => string;
  readonly means: string;
  /** Under `src/`. */
  readonly source: string;
  /** Moves while it is shown; `light` breathes in the actor's colour. */
  readonly moves?: 'frames' | 'light';
}
export interface MarkGroup {readonly name: string; readonly rule: string; readonly marks: readonly MarkEntry[]}

type Ink = 'muted' | 'fg' | 'strong' | 'accent' | 'user' | 'success' | 'warning' | 'error' | 'highlight' | 'automa';
const mark = (name: string, glyph: string, ink: Ink, source: string, means: string): MarkEntry =>
  ({name, glyph: () => glyph, color: accent => ink === 'accent' ? accent : palette[ink], source, means});
const call = (name: string, state: string, means: string): MarkEntry => ({name, glyph: () => callMark({state}), means, source: 'tui/appearance/call-mark.ts',
  color: accent => callMarkColor({state}, accent) ?? palette.muted, ...(state === 'running' ? {moves: 'light' as const} : {})});
const task = (name: string, status: NodeStatus, means: string): MarkEntry =>
  ({name, glyph: () => PLAN_GLYPHS[status], color: () => planStatusColor(status), means, source: 'tui/appearance/plan-status.ts'});
const person = (name: string, id: string, means: string): MarkEntry =>
  ({name, glyph: () => ownerStyle(id)?.symbol ?? '◇', color: () => ownerColor(id), means, source: `actors/profiles/${id}/config.yaml`});

export const markGroups: readonly MarkGroup[] = [
  {name: 'Tools', rule: 'A square is one tool call. Fill, colour and light tell its state.', marks: [
    call('Queued', 'queued', 'Asked for and in line. It has not started.'),
    call('Running', 'running', 'Running now: lit in the actor’s colour, and a gleam crosses the tool’s name.'),
    call('Done', 'completed', 'Finished. The quiet default.'),
    call('Failed', 'failed', 'Ended in an error or was refused. The reason hangs below on a corner.'),
    call('Needs you', 'waiting', 'Held until you answer or approve.'),
  ]},
  {name: 'Turns', rule: 'What a row in the conversation is.', marks: [
    mark('You', '❯', 'user', 'tui/retro/rows.ts', 'Your words. In a list or a field, the same sign is where you are.'),
    mark('Result', '⎿', 'muted', 'tui/timeline/corner-core.ts', 'What came of the row above: a result, a reason, a report, a round of rework.'),
    {name: 'Thinking', glyph: now => activityDot(now), color: accent => accent, moves: 'frames', source: 'tui/appearance/animation.ts', means: 'An actor is thinking. An actor may bring frames of its own.'},
    mark('Thought', '∴', 'muted', 'tui/timeline/stage.ts', 'A thought that has ended.'),
    {name: 'Waiting', glyph: tideFrame, color: accent => accent, moves: 'frames', source: 'tui/appearance/animation.ts', means: 'Nothing to do here until somebody else is finished.'},
    mark('Message', '»', 'muted', 'tui/timeline/actor-dispatch.ts', 'Words sent to somebody else.'),
    mark('News', '◌', 'muted', 'tui/timeline/notice-row.ts', 'The system says something nobody asked for. Nothing to do.'),
    mark('Retry', '↻', 'warning', 'tui/timeline/stage.ts', 'The connection dropped and is being tried again.'),
    mark('Round end', '✻', 'muted', 'tui/appearance/animation.ts', 'Everything you asked for in this round has ended, and how long it took.'),
  ]},
  {name: 'Tasks', rule: 'A circle is one task of the plan. It fills as the work goes on.', marks: [
    task('Pending', 'pending', 'Not started: a task before it is still open.'),
    task('Ready', 'ready', 'Free to start. Nobody has begun.'),
    task('Working', 'running', 'Somebody works on it now.'),
    task('Held', 'waiting', 'Handed out but standing still: it waits for a slot, another task or an answer.'),
    task('To review', 'done', 'The work has ended and nobody has accepted it yet.'),
    task('Accepted', 'accepted', 'Checked and accepted. Only this one is green.'),
    task('Failed', 'failed', 'The work ended without a result.'),
    task('Interrupted', 'interrupted', 'Cut off before the end. It can be taken up again.'),
    task('Dropped', 'abandoned', 'Taken out of the plan.'),
  ]},
  {name: 'People', rule: 'A sign and a colour stand for one person, wherever they speak.', marks: [
    person('Logox', 'logox', 'Directs the team, and does small things alone.'),
    person('Techne', 'techne', 'Builds.'),
    person('Kalon', 'kalon', 'Designs.'),
    person('Aletheia', 'aletheia', 'Checks.'),
    mark('Outside', '◇', 'muted', 'tui/retro/block.ts', 'Somebody who is not in the team.'),
    mark('Worker', '◦', 'automa', 'tui/panels/team-stage.ts', 'A helper an actor started for one task.'),
    mark('Fork', '⑂', 'automa', 'tools/orchestration/AutomaTool/prompt.ts', 'A copy of an actor working beside it, with everything it knows.'),
  ]},
  {name: 'Controls', rule: 'What a click or a key does.', marks: [
    mark('Selected', '❯', 'accent', 'tui/appearance/selection.ts', 'Enter acts on this row.'),
    mark('Folded', '▸', 'muted', 'tui/timeline/fold-mark.ts', 'There is more. Shown under the pointer only.'),
    mark('Opened', '▾', 'muted', 'tui/timeline/fold-mark.ts', 'All of it shows. Click to fold it.'),
    mark('On', '✓', 'fg', 'tui/components/toggle-marker.ts', 'Between brackets: the option is on. Empty brackets are off.'),
    mark('Chosen', '■', 'fg', 'tui/components/toggle-marker.ts', 'Between brackets: chosen in a question.'),
    mark('Stop', '■', 'muted', 'tui/timeline/stop-control.ts', 'With the word Stop: ends the work in this row.'),
    mark('Close', '✕', 'muted', 'tui/panels/image-lightbox-view.ts', 'Closes what lies on top.'),
    mark('Search', '⌕', 'muted', 'tui/input/echoes-control.ts', 'Searches earlier conversations.'),
    mark('Sidebar', '◨', 'muted', 'tui/panels/sidebar-tabs.ts', 'Opens or closes the side column.'),
    mark('Expand', '⛶', 'muted', 'tui/input/fullscreen-editor.tsx', 'Opens the field over the whole screen.'),
  ]},
  {name: 'Message', rule: 'The buttons beside a message under the pointer.', marks: [
    mark('Copy', '⧉', 'muted', 'tui/timeline/markdown.ts', 'Copies the words or the code.'),
    mark('Quote', '❝', 'muted', 'tui/timeline/message-margin.ts', 'Puts the words into your next message.'),
    mark('Rewind', '↶', 'muted', 'tui/timeline/message-margin.ts', 'Goes back to before this message.'),
    mark('Open', '↗', 'muted', 'tui/timeline/message-margin.ts', 'Opens it in the window it came from.'),
  ]},
  {name: 'Status', rule: 'Short facts in the status row, notes and lists.', marks: [
    mark('Success', '✓', 'success', 'tui/status/notification-line.ts', 'It worked.'),
    mark('Warning', '▲', 'warning', 'tui/status/notification-line.ts', 'It goes on, but you should know something.'),
    mark('Error', '✗', 'error', 'tui/status/notification-line.ts', 'It did not work.'),
    mark('Approval', '!', 'highlight', 'tui/status/actor-pills.tsx', 'Somebody needs your permission.'),
    mark('Question', '?', 'highlight', 'tui/status/actor-pills.tsx', 'Somebody asks you something.'),
    mark('Jobs', '⧗', 'muted', 'tui/status/actor-pills.tsx', 'Commands still running in the background.'),
    mark('Connected', '●', 'success', 'tui/panels/providers-layout.ts', 'The provider answers. Red: it answered with an error.'),
    mark('Untested', '○', 'muted', 'tui/panels/providers-layout.ts', 'Nobody has tried this provider yet.'),
    mark('In use', '◆', 'accent', 'tui/panels/providers-layout.ts', 'The one that is active now.'),
    mark('Pinned', '★', 'accent', 'tui/panels/session-picker-layout.ts', 'You keep this session at the top.'),
    mark('Effort', '✦', 'accent', 'tui/panels/picker.tsx', 'How hard the model thinks.'),
    mark('Vision', '◉', 'fg', 'tui/panels/picker.tsx', 'The model can see pictures.'),
  ]},
];
