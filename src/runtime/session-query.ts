/** Local reads shared by slash commands and embedded clients. Exact matches only:
 * a template, a command with arguments or a settings editor must not enter this lane. */
const queries = {
  '/status': 'status', '/config': 'config', '/help': 'help', '/commands': 'help',
  '/usage': 'usage', '/cost': 'usage',
} as const;

export type SessionQuery = typeof queries[keyof typeof queries];

export function sessionQuery(input: string): SessionQuery | undefined {
  const key = input.trim().toLowerCase();
  return Object.hasOwn(queries, key) ? queries[key as keyof typeof queries] : undefined;
}
