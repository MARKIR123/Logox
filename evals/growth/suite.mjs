import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {score} from './v1/score.mjs';

// Append new revisions separately. Never update an existing release in place.
const release = {
  t02: ['账单修复', 8, 5, 'f0cd9835f63baffaa34f24927a940727de11c42d14b533155601bdc7cb167218'],
  t04: ['配置迁移', 36, 12, '6db8d569939eb15d9c47fc650d64fc68abdede62de2e743a04ad9baca2532b24'],
  t06: ['响应式布局', 30, 10, '63af26108ff462cffc95902ff6625c5782850085a52e99d4bd8bc8e1719a200e'],
  t09: ['跨会话运费', 16, 0, '157e7814a6d403e8a3933a38d773d34c27e5921b5157d3e6cf6676ba47d6d4e6'],
};
const rule = '028fc8dd3b082791c93774020ab1187691048c302d4959fdf8430725b6777eab';
export const hash = data => createHash('sha256').update(data).digest('hex');
async function verify(file, digest) {
  const data = await readFile(new URL('./v1/' + file + '.mjs', import.meta.url), 'utf8');
  if (hash(data.replaceAll('\r\n','\n')) !== digest) throw Error('Frozen v1 file changed: ' + file + '. Add a new revision.');
}

export const graderHash = rule;
export async function loadSuite(filter, tier = 'full') {
  if (tier !== 'quick' && tier !== 'full') throw Error('Expected --tier quick or full.');
  if (filter === undefined && tier === 'quick') filter = 't04,t09';
  await verify('score', rule);
  const selected = filter === undefined ? Object.keys(release) : filter.toLowerCase().split(',').map(s => s.trim());
  if (selected.some(id => !Object.hasOwn(release, id)) || new Set(selected).size !== selected.length) {
    throw Error('Expected unique task IDs: ' + Object.keys(release).join(', '));
  }
  return Promise.all(selected.sort().map(async id => {
    const [title, total, baseline, digest] = release[id];
    await verify(id, digest);
    const {stages, reference, grade} = await import('./v1/' + id + '.mjs');
    const key = hash(JSON.stringify([id, digest, total, baseline, rule]));
    return {
      id, title, stages, reference, key,
      async evaluate(answers) {
        const checks = await grade(answers);
        if (Object.keys(checks).length !== total) throw Error('Check count drift: ' + id);
        return {id, title, key, total, baseline, checks, score: score(checks, baseline)};
      },
    };
  }));
}

function estimated(usage) {
  const values = (usage.costs ?? []).map(cost => cost.estimated.toFixed(6) + ' ' + cost.currency);
  if (usage.unpricedCalls) values.push(usage.unpricedCalls + ' 次未定价');
  return values.join(' + ') || '—';
}

function completed(report, id) {
  const row = report.rows.find(r => r.id === id);
  if (!row?.key || report.interruptedAt === id || !Number.isFinite(row.score)) return;
  if (row.status !== undefined && row.status !== 'completed') return;
  if (report.fingerprint?.taskKeys && report.fingerprint.taskKeys[id] !== row.key) return;
  return row;
}

function checkDelta(old, now) {
  const keys = Object.keys(old.checks ?? {});
  if (!keys.length || keys.length !== old.total || keys.length !== now.total ||
      Object.keys(now.checks ?? {}).length !== keys.length ||
      keys.some(k => typeof old.checks[k] !== 'boolean' || typeof now.checks[k] !== 'boolean')) {
    return '检查点不全或不一致，未逐项比较';
  }
  const groups = {改善:[], 退步:[], 仍失败:[], 持续通过:[]};
  for (const k of keys) {
    const label = old.checks[k] ? (now.checks[k] ? '持续通过' : '退步') : (now.checks[k] ? '改善' : '仍失败');
    groups[label].push(k);
  }
  return Object.entries(groups).map(([label, items]) => {
    const names = label === '持续通过' ? [] : items.map(k => '`' + k + '`');
    return [label, items.length, ...names].join(' ');
  }).join('；');
}

export function compare(before, after) {
  if (before.format !== 1 || after.format !== 1) throw Error('Unsupported growth report format');
  const lines = ['# 成长对比', ''];
  if (before.reusedFromRunId) lines.push('fresh* 来自 ' + before.reusedFromRunId + '，基准用量未计入本次实耗。');
  for (const field of ['provider','model','endpointHash','reasoningEffort','promptConfigHash','cliHash','runnerHash','graderHash','seed','budget','environment','protocol']) {
    if (before.fingerprint?.[field] !== after.fingerprint?.[field]) lines.push('运行条件有变化（' + field + '），分差同时包含运行条件的影响。');
  }
  lines.push('', '| 题目 | 前次 | 本次 | 分差 | 请求次数 | 估算费用 |', '|---|---:|---:|---:|---:|---:|');
  const shared = [], details = [];
  const ids = new Set([...(before.selected ?? []), ...(after.selected ?? []), ...[...before.rows, ...after.rows].map(row => row.id)]);
  for (const id of ids) {
    const old = completed(before,id), now = completed(after,id);
    if (!old || old.key !== now?.key) {
      lines.push('| ' + id + ' | — | — | 未共同完成或版本不同 | — | — |');
      continue;
    }
    const pair = field => [old, now].map(r => r.usage[field] ?? '—').join(' → ');
    lines.push('| ' + [id, old.score, now.score, (now.score - old.score).toFixed(2), pair('requests'), [old,now].map(r => estimated(r.usage)).join(' → ')].join(' | ') + ' |');
    shared.push([old.score, now.score]);
    details.push('- ' + id + '：' + checkDelta(old, now));
  }
  if (before.interruptedAt || after.interruptedAt) lines.push('', '运行中断，只对比已完成的题目。');
  if (!shared.length) throw Error('No completed tasks with a common revision');
  const mean = index => (shared.reduce((sum,pair) => sum + pair[index],0) / shared.length).toFixed(2);
  lines.push('', '同版本共同题目 ' + shared.length + '/' + ids.size + ' 道，等权平均分 ' + mean(0) + ' → ' + mean(1));
  lines.push('', '## 检查点对照', '', ...details);
  return lines.join('\n');
}

export function markdown(report) {
  const lines = ['# Logox 成长评测 v1', '', report.started + ' · ' + report.mode + ' · ' + report.provider + ' / ' + report.model,
    '', '| 题目 | 状态 | 得分 | 通过检查 | 模型请求 | 输入 / 输出 Token | 估算费用 | 秒 |',
    '|---|---|---:|---:|---:|---:|---:|---:|'];
  if (report.reusedFromRunId) lines.splice(2,0,'历史基准来自 ' + report.reusedFromRunId + '，以下用量属于原运行。');
  for (const r of report.rows) {
    const u = r.usage;
    lines.push('| ' + [r.id + ' ' + r.title, r.status, r.score ?? '—', Object.values(r.checks).filter(Boolean).length + '/' + r.total,
      u.requests ?? '—', (u.inputTokens ?? '—') + ' / ' + (u.outputTokens ?? '—'), estimated(u), (u.durationMs/1000).toFixed(1)].join(' | ') + ' |');
  }
  if (report.rows.length === report.selected.length && report.rows.every(r => Number.isFinite(r.score))) {
    lines.push('', '所选题等权平均分 ' + (report.rows.reduce((n,r) => n+r.score,0)/report.rows.length).toFixed(2));
  } else lines.push('', '本次未完整结束，只列已记录的任务。');
  if (report.interruptedAt) lines.push('', '中断题目 ' + report.interruptedAt + '，本题的用量和结果未计入。');
  for (const r of report.rows) {
    const failed = Object.keys(r.checks).filter(k => !r.checks[k]);
    if (failed.length) lines.push('', '未通过（' + r.id + '） ' + failed.map(k => '`'+k+'`').join('、'));
  }
  return lines.join('\n') + '\n';
}
