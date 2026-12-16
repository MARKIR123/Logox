// Offline only. Usage: npm run perf:context -- <session directory> [--limit=628] [--windows=128000,272000] [--ttl=1800] [--restore=0] [--json]
import {parseArgs} from 'node:util';
import {resolve} from 'node:path';
import {readFileSync} from 'node:fs';
import {loadConfig} from '../../dist/src/config/config.js';
import {ProviderRegistry} from '../../dist/src/providers/registry.js';
import {readTrace} from './context-trace.mjs';
import {strategies, replay} from './context-replay.mjs';

const {values, positionals} = parseArgs({allowPositionals: true, options: {
  json: {type: 'boolean'}, limit: {type: 'string'}, windows: {type: 'string'}, ttl: {type: 'string'}, restore: {type: 'string'},
  from: {type: 'string'}, write: {type: 'string'}, calibrate: {type: 'boolean'}, target: {type: 'string'}, help: {type: 'boolean'},
}});
if (positionals.length !== 1 || values.help) {
  console.log('Usage: npm run perf:context -- <session directory> [--limit=N] [--from=activity] [--target=provider/model] [--windows=128000,272000] [--ttl=seconds] [--restore=tokens] [--write=none|short|1h] [--calibrate] [--json]');
  process.exit(values.help ? 0 : 1);
}
function number(raw, name, min = 0) {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min) throw new Error(`Invalid --${name}`);
  return n;
}
const trace = readTrace(resolve(positionals[0]), number(values.limit, 'limit', 1));
const config = await loadConfig(process.cwd());
const registry = new ProviderRegistry(config, {}, async () => {throw new Error('Network disabled for replay');});
const target = values.target ?? `${trace.provider}/${trace.model}`, split = target.indexOf('/');
if (split < 1 || split === target.length - 1) throw new Error('Use --target=provider/model');
const profile = registry.modelProfile(target.slice(0, split), target.slice(split+1));
const windows = values.windows?.split(',').map(w => number(w, 'windows', 256)) ?? [profile.context.effective];
if (windows.includes(undefined)) throw new Error('No offline window found. Supply --windows or declare the local model context_window.');
if (values.write && !['none', 'short', '1h'].includes(values.write)) throw new Error('Invalid --write');
const params = {write: values.write ?? 'none', calibrate: Boolean(values.calibrate), restore: number(values.restore, 'restore'),
  ttl: values.ttl === undefined ? undefined : number(values.ttl, 'ttl') * 1000};
const from = number(values.from, 'from', 1) ?? 1;
const sample = trace.frames.filter(frame => frame.round >= from);
if (!sample.length) throw new Error('No such activity in this sample');
if (from > 1) sample[0] = {...sample[0], tail: undefined, chunks: sample[0].chunks.filter(c => c.round >= from)};
const scope = {from, requests: sample.length, policy: config.context};
const simulations = windows.flatMap(window => strategies.map(name => replay(sample, profile, config.context, name, {...params, window})));
const build = readFileSync(new URL('../../dist/src/build-id', import.meta.url), 'utf8').trim();
const {frames, ...observed} = trace;
const assumptions = 'Estimated replay: fixed outputs and activities. Large = lost warm suffix >= high/4; repeat = within 5 requests; ' +
  (params.calibrate ? 'rolling trace tail adjustment' : 'ideal reuse') + '; writes: ' + params.write + '. No server calls. Not billing.';
if (values.json) console.log(JSON.stringify({build, observed, profile, scope, assumptions, params, simulations}, null, 2));
else {
  console.log('Observed task requests:', observed);
  console.log('Target (offline profile):', profile);
  console.log(assumptions, 'From activity', from, '· requests', sample.length);
  console.table(simulations.map(s => ({window: s.window, strategy: s.strategy, input: s.input, uncached: s.uncached, peak: s.peak,
    routine: s.routine, pressure: s.pressure, emergency: s.emergency, invalidated: s.invalidated,
    hotRewrites: s.hotRewrites, largeRewrites: s.largeRewrites, repeatLarge: s.repeatLarge,
    results: s.totalResults ? Math.round(100*s.retainedResults/s.totalResults) + '%' : '—', status: s.blockedAt ? `${s.reason} blocked #${s.blockedAt}` : 'ok',
    estimate: s.estimatedCost ? `${s.estimatedCost.currency} ${s.estimatedCost.amount.toFixed(2)}${s.estimatedCost.partial ? ' partial' : ''}` : '—'})));
}
