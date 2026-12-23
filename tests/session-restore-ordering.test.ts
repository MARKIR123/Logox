import {formatRetryNotice, type RetryNotice} from '../src/runtime/retry-notice.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {loadConfig} from '../src/config/config.js';
import {Journal} from '../src/store/journal.js';
import {buildStageRows} from '../src/tui/timeline/stage.js';
import {useClassicStyle, createTestApplication, projectData} from './runtime-fixture.js';
import type {Provider} from '../src/runtime/messages.js';

const noopProvider: Provider = {
  async respond() {
    return {message: {role: 'assistant', text: 'Done'}, stop: 'complete'};
  },
};

/**
 * Reproduces the live session ordering bug from session `09a732bb-aba8-4c22-804a-76dbf7a42c19`:
 * Techne emitted a timeline-visible `events.json` `task_notice` mid-task (`1796716658596`, > 5 min after the user's
 * first prompt at `1796716312453`). Previously `systems.restore()` ran before `replaySession()`, prepending Techne's
 * event at `store.messages[1]` ahead of `director.jsonl`, which caused `buildStageRows()` to render Techne's actor card
 * at row 0 above the user's first prompt.
 */
test('restoring a session with mid-task actor events.json notices keeps the user first prompt at row 0 and actor cards in chronological order', async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-restore-order-')));
  await useClassicStyle(cwd);
  const sessionId = '09a732bb-aba8-4c22-804a-76dbf7a42c19';
  const dirActId = '4f0470ba-2254-4b09-90e6-acb5b89e7357';
  const techneActId = 'c1069ab2-6cf8-431f-935d-4e223ab47ba6';

  try {
    const dataDir = await projectData(cwd, cwd);
    const journal = new Journal(join(dataDir, 'state', 'sessions'));

    // Trimmed copy of the live session's `tasks.json`, `events.json`, `director.jsonl`, and `subagents/techne.jsonl`.
    await journal.checkpoint(sessionId, {
      activityId: dirActId,
      ownerId: 'logox',
      prompt: '创建一个HTML，内容是SVG绘制一个鹈鹕骑自行车的2D动画，请尝试和团队合作完成。',
      source: 'logox',
      status: 'completed',
      time: 1796716312339,
      rootActivityId: dirActId,
      inputKind: 'human',
      stopReason: 'completed',
    });
    await journal.checkpoint(sessionId, {
      activityId: techneActId,
      ownerId: 'techne',
      prompt: '为 pelican-bike.html 补上运动层（轮转/踩踏/路面滚动）。',
      source: 'logox',
      status: 'completed',
      time: 1796716466819,
      parentActivityId: dirActId,
      rootActivityId: dirActId,
      batchId: '7687ded6-19ab-47fa-a97f-752c6977f075',
      taskTitle: '鹈鹕骑行运动层：轮转/踩踏/路面滚动',
      inputKind: 'director',
      stopReason: 'completed',
    });

    await journal.appendSystem({
      version: 1,
      id: 'a73c3b31-49c6-4a9a-95b8-0bdc03b1ec1f',
      sessionId,
      ownerId: 'logox',
      time: 1796716428484,
      kind: 'environment_change',
      text: 'Execution environment updated:\nService connections: playwright:connected',
      activityId: dirActId,
      presentation: 'silent',
    });
    await journal.appendSystem({
      version: 1,
      id: '455a8167-89b7-434b-aabb-139a778cee0e',
      sessionId,
      ownerId: 'techne',
      time: 1796716658596,
      kind: 'task_notice',
      text: '[Output] Reasoning reached the soft limit. Retrying with thinking effort lowered to low...',
      activityId: techneActId,
      presentation: 'timeline',
    });

    await journal.append({
      version: 1,
      sessionId,
      time: 1796716312453,
      ownerId: 'logox',
      role: 'user',
      activityId: dirActId,
      source: 'logox',
      inputKind: 'human',
      text: '创建一个HTML，内容是SVG绘制一个鹈鹕骑自行车的2D动画，请尝试和团队合作完成。',
      message: {role: 'user', text: '创建一个HTML，内容是SVG绘制一个鹈鹕骑自行车的2D动画，请尝试和团队合作完成。'},
    });
    await journal.append({
      version: 1,
      sessionId,
      time: 1796716330403,
      ownerId: 'logox',
      role: 'assistant',
      activityId: dirActId,
      text: '我先安排团队协作完成这个鹈鹕骑自行车动画。',
      message: {role: 'assistant', text: '我先安排团队协作完成这个鹈鹕骑自行车动画。'},
    });
    await journal.append({
      version: 1,
      sessionId,
      time: 1796717700000,
      ownerId: 'logox',
      role: 'assistant',
      activityId: dirActId,
      text: '已完成 `pelican-bike.html`。\n\n<synopsis title="鹈鹕骑行动画完成">\n静态美术与运动层已整合完成。\n</synopsis>',
      message: {role: 'assistant', text: '已完成 `pelican-bike.html`。\n\n<synopsis title="鹈鹕骑行动画完成">\n静态美术与运动层已整合完成。\n</synopsis>'},
    });

    await journal.append({
      version: 1,
      sessionId,
      time: 1796716467039,
      ownerId: 'techne',
      role: 'user',
      activityId: techneActId,
      source: 'logox',
      inputKind: 'director',
      text: '为 pelican-bike.html 补上运动层（轮转/踩踏/路面滚动）。',
      message: {role: 'user', text: '为 pelican-bike.html 补上运动层（轮转/踩踏/路面滚动）。'},
    });
    await journal.append({
      version: 1,
      sessionId,
      time: 1796717692000,
      ownerId: 'techne',
      role: 'assistant',
      activityId: techneActId,
      text: '运动层已接入完成。',
      message: {role: 'assistant', text: '运动层已接入完成。'},
    });

    const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
    const app = await createTestApplication({
      cwd,
      config,
      provider: noopProvider,
      resourceOptions: {home: cwd, boundary: cwd},
      env: {},
      authPath: join(cwd, 'auth.json'),
      sessionId,
      resume: true,
    });
    try {
      const snapshot = app.store.getSnapshot();
      const restoredNotice = snapshot.messages.find(m => m.id === '455a8167-89b7-434b-aabb-139a778cee0e');
      assert.ok(restoredNotice, 'persisted Techne events.json notice is restored');
      assert.equal(restoredNotice.systemReplay, true, 'restored system event keeps systemReplay flag');

      const promptIdx = snapshot.messages.findIndex(m => m.ownerId === 'logox' && m.role === 'user');
      const techneStartIdx = snapshot.messages.findIndex(m => m.ownerId === 'techne' && m.role === 'user');
      const techneNoticeIdx = snapshot.messages.findIndex(m => m.id === '455a8167-89b7-434b-aabb-139a778cee0e');
      assert.ok(promptIdx >= 0 && techneStartIdx > promptIdx && techneNoticeIdx > techneStartIdx,
        `expected chronological store order: prompt(${promptIdx}) < techneStart(${techneStartIdx}) < techneNotice(${techneNoticeIdx})`);

      // Director timeline (folded): user's first prompt MUST be at the very top, NEVER below Techne's actor card!
      const foldedRows = buildStageRows(snapshot, sessionId, 'logox', 100, {}, null);
      const foldedText = foldedRows.map(r => r.text);
      const userPromptRow = foldedText.findIndex(t => t.includes('创建一个HTML，内容是SVG绘制一个鹈鹕骑自行车的2D动画'));
      const logoxHeaderRow = foldedText.findIndex(t => t.includes('Logox'));
      const techneCardRow = foldedText.findIndex(t => t.includes('Techne') && t.includes('鹈鹕骑行运动层：轮转/踩踏/路面滚动'));
      assert.equal(foldedRows[0]?.turnStart, true, 'row 0 is the first user turn header');
      assert.ok(userPromptRow >= 0 && userPromptRow <= 2, `user first prompt sits at top of timeline (got row ${userPromptRow})`);
      assert.ok(logoxHeaderRow > userPromptRow, `Logox header (${logoxHeaderRow}) follows user first prompt (${userPromptRow})`);
      assert.ok(techneCardRow > logoxHeaderRow, `Techne actor card (${techneCardRow}) renders chronologically after Logox header (${logoxHeaderRow}), never above user prompt`);

      // Director timeline (Techne card expanded): prompt stays at row 0 and the restored soft-limit notice renders inside Techne's card.
      const cardFoldId = foldedRows[techneCardRow]!.hits?.find(h => h.action.foldId)?.action.foldId;
      assert.ok(cardFoldId, 'Techne actor card exposes a foldId');
      const expandedRows = buildStageRows(snapshot, sessionId, 'logox', 100, {[cardFoldId!]: true}, null);
      const expandedText = expandedRows.map(r => r.text);
      const expandedPromptRow = expandedText.findIndex(t => t.includes('创建一个HTML，内容是SVG绘制一个鹈鹕骑自行车的2D动画'));
      const expandedCardRow = expandedText.findIndex(t => t.includes('Techne') && t.includes('鹈鹕骑行运动层：轮转/踩踏/路面滚动'));
      const noticeRow = expandedText.findIndex(t => /Reasoning reached the soft limit|Output/i.test(t));
      assert.equal(expandedRows[0]?.turnStart, true, 'row 0 stays first user turn header when actor card is expanded');
      assert.ok(expandedCardRow > expandedPromptRow, 'expanded Techne card stays below user prompt');
      assert.ok(noticeRow > expandedCardRow, `restored events.json notice renders inside Techne expanded card (rows: ${JSON.stringify(expandedText)})`);
    } finally {
      await app.close();
    }
  } finally {
    await rm(cwd, {recursive: true, force: true});
  }
});

test('multi-round session restore interleaves actor events.json notices cleanly across rounds without hoisting later actor cards', async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'logox-restore-multi-')));
  const sessionId = 'multi-round-order';

  try {
    const dataDir = await projectData(cwd, cwd);
    const journal = new Journal(join(dataDir, 'state', 'sessions'));

    await journal.checkpoint(sessionId, {activityId: 'dir-1', ownerId: 'logox', prompt: 'Round 1 prompt', source: 'logox', status: 'completed', time: 1000, rootActivityId: 'dir-1', inputKind: 'human', stopReason: 'completed'});
    await journal.checkpoint(sessionId, {activityId: 'dir-2', ownerId: 'logox', prompt: 'Round 2 prompt', source: 'logox', status: 'completed', time: 5000, rootActivityId: 'dir-2', inputKind: 'human', stopReason: 'completed'});
    await journal.checkpoint(sessionId, {activityId: 'kalon-2', ownerId: 'kalon', prompt: 'Design visual pass', source: 'logox', status: 'completed', time: 6000, parentActivityId: 'dir-2', rootActivityId: 'dir-2', taskTitle: 'Visual polish pass', inputKind: 'director', stopReason: 'completed'});
    const networkNotice: RetryNotice = {kind: 'retry', attempt: 1, max: 5, reason: 'Connection interrupted'};
    await journal.appendSystem({version: 1, id: '22222222-2222-4222-8222-222222222222', sessionId, ownerId: 'kalon', time: 6500, kind: 'task_notice', text: formatRetryNotice(networkNotice), networkNotice, activityId: 'kalon-2', presentation: 'timeline'});

    await journal.append({version: 1, sessionId, time: 1050, ownerId: 'logox', role: 'user', activityId: 'dir-1', source: 'logox', inputKind: 'human', text: 'Round 1 prompt', message: {role: 'user', text: 'Round 1 prompt'}});
    await journal.append({version: 1, sessionId, time: 2000, ownerId: 'logox', role: 'assistant', activityId: 'dir-1', text: 'Round 1 answer.', message: {role: 'assistant', text: 'Round 1 answer.'}});
    await journal.append({version: 1, sessionId, time: 5050, ownerId: 'logox', role: 'user', activityId: 'dir-2', source: 'logox', inputKind: 'human', text: 'Round 2 prompt', message: {role: 'user', text: 'Round 2 prompt'}});
    await journal.append({version: 1, sessionId, time: 5500, ownerId: 'logox', role: 'assistant', activityId: 'dir-2', text: 'Delegating visual polish to Kalon.', message: {role: 'assistant', text: 'Delegating visual polish to Kalon.'}});
    await journal.append({version: 1, sessionId, time: 7500, ownerId: 'logox', role: 'assistant', activityId: 'dir-2', text: 'Round 2 complete.', message: {role: 'assistant', text: 'Round 2 complete.'}});

    await journal.append({version: 1, sessionId, time: 6100, ownerId: 'kalon', role: 'user', activityId: 'kalon-2', source: 'logox', inputKind: 'director', text: 'Design visual pass', message: {role: 'user', text: 'Design visual pass'}});
    await journal.append({version: 1, sessionId, time: 7000, ownerId: 'kalon', role: 'assistant', activityId: 'kalon-2', text: 'Visual polish finished.', message: {role: 'assistant', text: 'Visual polish finished.'}});

    const config = await loadConfig(cwd, {permissions: {mode: 'default'}, provider: {model: 'fixture', context_window: 131072}}, {}, cwd, cwd);
    const app = await createTestApplication({
      cwd, config, provider: noopProvider, resourceOptions: {home: cwd, boundary: cwd}, env: {}, authPath: join(cwd, 'auth.json'), sessionId, resume: true,
    });
    try {
      const rows = buildStageRows(app.store.getSnapshot(), sessionId, 'logox', 100, {}, null);
      const texts = rows.map(r => r.text);
      const r1Row = texts.findIndex(t => t.includes('Round 1 prompt'));
      const r2Row = texts.findIndex(t => t.includes('Round 2 prompt'));
      const kalonCardRow = texts.findIndex(t => t.includes('Kalon') && t.includes('Visual polish pass'));
      assert.ok(r1Row >= 0 && r2Row > r1Row && kalonCardRow > r2Row,
        `expected Round 1 (${r1Row}) < Round 2 (${r2Row}) < Round 2 Kalon card (${kalonCardRow})`);
    } finally {
      await app.close();
    }
  } finally {
    await rm(cwd, {recursive: true, force: true});
  }
});
