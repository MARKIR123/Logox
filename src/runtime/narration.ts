/** Compact report and team-event text without interpreting the first line. */
export function oneLine(text: string, limit = 240): string {
  if (text.length <= limit) return text.replace(/\s+/g, ' ').trim();
  let flat = '';
  for (const word of text.matchAll(/\S+/g)) {
    if (flat) flat += ' ';
    flat += word[0].slice(0, Math.max(1, limit + 1 - flat.length));
    if (flat.length > limit) break;
  }
  return flat.length > limit ? flat.slice(0, limit - 1).trimEnd() + '…' : flat;
}
