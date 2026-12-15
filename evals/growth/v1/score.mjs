// Fixed 0 = unchanged, 100 = all checks. A regression cancels a repair.
export function score(checks, baseline) {
  const keys = Object.keys(checks);
  const missing = keys.length - baseline;
  if (missing <= 0 || !Object.values(checks).every(value => typeof value === 'boolean')) throw Error('Invalid check vector');
  const passed = keys.filter(key => checks[key]).length;
  return Math.round(10000 * Math.max(0, passed - baseline) / missing) / 100;
}
