import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseHarvestAnswer} from '../src/anamnesis/harvest.js';
import {HARVEST_INSTRUCTIONS, SELF_NOTE_HEADER} from '../src/anamnesis/prompts.js';
import {parseSelfNote, SELF_NOTE_MAX_CHARS, SelfNotes} from '../src/anamnesis/self-note.js';
import {recallNotice, runtimeContextText, type RuntimeContextMessage} from '../src/runtime/context-updates.js';
import type {HistoryEntry} from '../src/store/journal.js';

const entry = (time: number, rest: Partial<HistoryEntry>): HistoryEntry => ({version: 1, sessionId: 's', ownerId: 'logox', time, role: 'user', text: 'x', ...rest} as HistoryEntry);
const human = (time: number) => entry(time, {inputKind: 'human', text: 'Next task, please.'});
const stored = (time: number, message: RuntimeContextMessage) => entry(time, {role: 'context', text: message.text, message} as Partial<HistoryEntry>);

test('a note is short, closed and says something; anything else is no note', () => {
  assert.equal(parseSelfNote('<note>\nThe screenshot script was\nwritten five times.\n</note>'), 'The screenshot script was written five times.');
  for (const text of ['', '<note></note>', '<note>(none)</note>', '<note>Nothing.</note>', '<note>cut off', '<note>' + 'a'.repeat(SELF_NOTE_MAX_CHARS + 1) + '</note>',
    '<note>use api_key = "sk-ant-REDACTED"</note>']) assert.equal(parseSelfNote(text), undefined, text.slice(0, 40));
  const answer = '<memory>[]</memory>\n<note>Try a program.</note>';
  assert.equal(parseHarvestAnswer(answer, {recap: false, memory: true})!.note, 'Try a program.');
  assert.equal(parseHarvestAnswer('<recap>Done</recap>' + answer, {recap: true, memory: false})!.note, undefined, 'only a review of the memory leaves a note');
});

test('the review asks for a note with the memory, and says when to leave it empty', () => {
  for (const [parts, text] of Object.entries(HARVEST_INSTRUCTIONS)) assert.equal(text.includes('<note>'), parts.split('+').includes('memory'), parts);
  assert.match(HARVEST_INSTRUCTIONS['memory+skills']!, /leave it empty unless/);
  assert.match(HARVEST_INSTRUCTIONS['recap+memory+skills+compaction']!, /Write five blocks/);
});

test('a note reaches one later request of its own actor, survives a restart and goes once it is in the history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'logox-self-note-'));
  try {
    const notes = new SelfNotes(dir);
    await notes.set('logox', 'Try a program.', 100);
    assert.equal(await notes.next('techne', [human(200)]), undefined, 'another actor never sees it');
    assert.equal(await notes.next('logox', [human(50)]), undefined, 'not before the user has written again');
    assert.equal(await notes.next('logox', [human(50), entry(150, {inputKind: 'collaboration'})]), undefined, 'a peer message does not carry it');
    const reopened = new SelfNotes(dir), history = [human(50), human(200)];
    const message = (await reopened.next('logox', history))!;
    assert.equal(message.text, SELF_NOTE_HEADER + '\nTry a program.');
    assert.match(runtimeContextText(message), /^\[Application context: self-note; not a human request or new authorization\]/);
    assert.deepEqual(await reopened.next('logox', history), message, 'offered until the history holds it');
    assert.equal(await reopened.next('logox', [...history, stored(201, message)]), undefined);
    assert.equal(await reopened.next('logox', [human(300)]), undefined, 'gone even when a fold removed it from the view');
    assert.equal(await new SelfNotes(dir).next('logox', [human(300)]), undefined, 'and after a restart');
  } finally {await rm(dir, {recursive: true, force: true});}
});

test('the next review replaces or clears a note nobody received; an unreadable file holds none', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'logox-self-note-'));
  try {
    const notes = new SelfNotes(dir);
    await notes.set('logox', 'Old thought.', 100); await notes.set('techne', 'Mine.', 100);
    await notes.set('logox', 'New thought.', 150);
    assert.match((await notes.next('logox', [human(200)]))!.text, /New thought\.$/);
    await notes.set('logox', undefined, 160);
    assert.equal(await notes.next('logox', [human(200)]), undefined);
    assert.match((await notes.next('techne', [human(200)]))!.text, /Mine\.$/, 'the other actor keeps its own');
    await writeFile(join(dir, 'self-notes.json'), '{broken');
    assert.equal(await new SelfNotes(dir).next('techne', [human(200)]), undefined);
  } finally {await rm(dir, {recursive: true, force: true});}
});

test('the person sees the note as one dim row that opens to its text', () => {
  assert.deepEqual(recallNotice({kind: 'self-note', data: {at: 1, note: 'Try a program.'}}), {notice: {kind: 'recall', label: 'Note to self'}, text: 'Try a program.'});
});
