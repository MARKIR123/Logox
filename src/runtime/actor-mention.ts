/** Consume the whole ASCII id before looking it up, so @kalonfoo never routes to Kalon. */
export function leadingActorMention(text: string) {
  const match = /^@([a-z][a-z0-9_-]*)/i.exec(text);
  if (!match) return;
  const body = text.slice(match[0].length).replace(/^[:：,，\s]+/, '');
  return {owner: match[1]!.toLowerCase(), body};
}
