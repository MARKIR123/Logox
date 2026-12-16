// Reduce a local session to append-only size deltas. No prompt, credentials, tool arguments or host in the report.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {readFingerprints, comparePrefix} from '../cache-analysis.mjs';
import {blockSizes} from '../../dist/src/providers/fingerprint.js';
import {IMAGE_TOKENS} from '../../dist/src/context/budget.js';

export function readTrace(dir, limit) {
  const requests = readFingerprints(dir)?.logox?.filter(r => r.purpose === 'task' && !r.result?.error && r.result?.usage);
  if (!requests?.length) throw new Error('Expected a session directory containing requests/logox.fingerprints.jsonl');
  const entries = [];
  for (const line of readFileSync(join(dir, 'director.jsonl'), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {entries.push(JSON.parse(line));} catch {throw new Error('Unreadable Director ledger; use a complete snapshot.');}
  }
  if (limit && limit > requests.length) throw new Error('Not enough metered task requests for --limit.');
  return alignTrace(requests.slice(0, limit), entries);
}

export function alignTrace(requests, entries) {
  const actual = {input: 0, output: 0, cached: 0, peak: 0, earlyChanges: 0, unknownCache: 0};
  let offset = 0, group = 0, results = 0, rounds = 0;
  const frames = [], activities = new Set(), models = new Set();
  for (const [i, r] of requests.entries()) {
    const u = r.result.usage;
    let end = i ? offset + 1 : 0;
    while (end < entries.length && !(entries[end].role === 'assistant' && entries[end].usage)) end++;
    const a = entries[end], last = requests[i - 1];
    if (!a || !r.activityId || a.activityId !== r.activityId || !Number.isFinite(r.time) || !Number.isSafeInteger(u.input) || !Number.isSafeInteger(u.output) ||
      ['input', 'output', 'cacheRead', 'cacheWrite'].some(k => (a.usage[k] ?? 0) !== (u[k] ?? 0))) {
      throw new Error(`Request ${i+1}: usage or activity mismatch. A complete ledger and matching fingerprints are required.`);
    }
    models.add(JSON.stringify([a.usage.provider, a.usage.model]));
    const start = last?.activityId !== r.activityId;
    if (start) {
      if (activities.has(r.activityId)) throw new Error('Interleaved activities are not supported.');
      activities.add(r.activityId); rounds++;
    }
    const chunks = [], pending = new Set();
    // The previous response and its entire batch become input only on the next request.
    for (let j = offset; j < end; j++) {
      const m = entries[j].message;
      if (!m) throw new Error(`Missing message at ledger line ${j+1}`);
      const sizes = blockSizes(m, r.sizes.thinking > 0);
      const tokens = 8 + sizes.user + sizes.assistantText + sizes.thinking + sizes.toolArgs + sizes.context + sizes.toolResult + sizes.images * IMAGE_TOKENS;
      if (m.toolCalls?.length) {
        if (pending.size || (start && j === offset && i)) throw new Error(`Tool batch crosses a boundary at request ${i+1}`);
        group++;
        for (const call of m.toolCalls) {
          if (!call.id || pending.has(call.id)) throw new Error('Invalid tool call identifier');
          pending.add(call.id);
        }
      }
      if (m.role === 'tool') {
        if (!pending.delete(m.callId)) throw new Error(`Orphan tool result at request ${i+1}`);
        results++;
      }
      const previousRound = i && start && j === offset;
      chunks.push({id: j, round: rounds - Number(Boolean(previousRound)), tokens, user: m.role === 'user',
        batch: m.role === 'tool' || m.toolCalls?.length ? group : 0, result: m.role === 'tool', discovery: m.name === 'LoadTools'});
    }
    if (pending.size) throw new Error(`Incomplete tool batch before request ${i+1}`);
    const discoveries = new Set(chunks.filter(c => c.discovery).map(c => c.batch));
    for (const c of chunks) if (discoveries.has(c.batch)) c.discovery = true;
    offset = end;
    actual.input += u.input; actual.output += u.output; actual.peak = Math.max(actual.peak, u.input);
    if (u.cacheRead === undefined) actual.unknownCache++;
    actual.cached += u.cacheRead ?? 0;
    // Guard against assuming perfect hits: estimate a recurring uncached tail on stable pairs only.
    // Scale the observed retained fraction to provider tokens. Never copy a historical compaction miss.
    let tail;
    if (last) {
      const diff = comparePrefix(last, r);
      if (diff.kept < diff.total - 1) actual.earlyChanges++;
      else if (u.cacheRead > 0 && r.sizes.total > 0) tail = Math.max(0, Math.round(u.input * diff.keptTokens / r.sizes.total) - u.cacheRead);
    }
    const {thinking, retention, ttlMs, cacheKey, discovery} = r.fields ?? {};
    frames.push({time: r.time, round: rounds, start, chunks, tail, output: u.output, base: r.sizes.tools + r.sizes.system,
      key: JSON.stringify([r.host, r.protocol, r.model, r.system, r.tools, thinking, retention, ttlMs, cacheKey, discovery])});
  }
  if (models.size !== 1) throw new Error('Use a single-model trace or a shorter --limit.');
  const [provider, model] = JSON.parse([...models][0]);
  if (!provider || !model) throw new Error('No model identity in ledger usage.');
  if (actual.unknownCache) actual.cached = null;
  else actual.uncached = actual.input - actual.cached;
  return {provider, model, frames, actual, counts: {requests: frames.length, rounds, batches: group, results}};
}
