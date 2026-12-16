/** Compact report and team-event text without interpreting the first line. */
export function oneLine(text: string, limit = 240): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > limit ? flat.slice(0, limit - 1).trimEnd() + '…' : flat;
}
