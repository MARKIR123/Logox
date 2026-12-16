import type {ModelProfile} from '../providers/model-profile.js';
import type {CommandTab, TabRow} from '../runtime/command-surface.js';

const count = (value?: number) => value?.toLocaleString('en-US');
function duration(ms: number): string {
  if (ms === 0) return '0 s';
  if (ms % 3600000 === 0) return ms / 3600000 + ' h';
  if (ms % 60000 === 0) return ms / 60000 + ' min';
  return ms / 1000 + ' s';
}

/** Project only public profile fields. Never pass connection settings to the surface. */
export function modelDetails(profile: ModelProfile): CommandTab {
  const {catalog, prices, cache} = profile;
  const rows: TabRow[] = [];
  const field = (label: string, value?: string, missing = 'Unknown') => {
    rows.push({kind: 'field', label, value: value ?? missing, ...(!value ? {tone: 'muted'} : {})});
  };
  const note = (text: string) => rows.push({kind: 'text', text, tone: 'muted'});
  const section = (text: string) => rows.push({kind: 'blank'}, {kind: 'heading', text});
  field('Model', profile.provider + ' / ' + profile.model);
  field('Catalog', catalog && `${catalog.name}/${catalog.id} (${catalog.confidence})`);
  if (catalog) note('Catalog version: ' + catalog.version);
  field('Parameters', profile.parameters === undefined ? undefined : count(profile.parameters) + (profile.parameterSource ? ` (${profile.parameterSource})` : ''));

  function limit(title: string, value: ModelProfile['context']) {
    section(title);
    field('Nominal', count(value.nominal));
    if (value.server !== undefined) field('Server', count(value.server));
    field('Configured', count(value.configured), 'Not set');
    field('Effective', value.effective === undefined ? undefined : count(value.effective) + (value.source ? ` (${value.source})` : ''));
  }
  limit('Context window in tokens', profile.context);
  limit('Output limit in tokens', profile.output);
  field('Request budget', count(profile.maxTokens));
  if (profile.explicitMaxTokens !== undefined) field('Requested', count(profile.explicitMaxTokens));

  section('Prompt cache');
  field('Retention', cache && duration(cache.ms));
  if (cache) {
    const basis = cache.source === 'estimate' ? 'estimated' : cache.confidence + ' · ' + cache.source;
    note('Source: ' + basis + '. Cache hits are not guaranteed.');
  }

  section('Rates per million tokens');
  if (prices) {
    note(prices.subscription ? 'API equivalent only, not your subscription bill.' : 'Reference rates, not a bill.');
    field('Currency', prices.currency + ' (' + prices.source + ')');
    if (prices.tiers?.length) note('Tiered rates. Base rates first.');
    function rates(values: Pick<NonNullable<ModelProfile['prices']>, 'input' | 'output' | 'cache_read' | 'cache_write' | 'cache_write_1h'>) {
      field('Input', values.input?.toString());
      field('Output', values.output?.toString());
      field('Cache read', values.cache_read?.toString());
      field('Cache write', values.cache_write?.toString());
      if (values.cache_write_1h !== undefined) field('Cache write 1h', values.cache_write_1h.toString());
    }
    rates(prices);
    for (const tier of prices.tiers ?? []) {
      section('Above ' + count(tier.above) + ' input tokens');
      rates(tier);
    }
  } else note('Unknown');
  return {id: 'details', title: 'Model details', lines: [], rows};
}
