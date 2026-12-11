/** The memory section every actor's system prompt carries (kept per actor by `src/app/anamnesis.ts` and re-read only when that actor's prompt cache has expired, so a warm prefix stays byte-identical). */
export const MEMORY_SECTION = `# Memory

Long-term memory is two folders of Markdown records: \`{{projectMemoryDir}}\` (this project) and \`{{userMemoryDir}}\` (every project of this user). {{listing}}

- A record states what was true when it was written. Before you rely on a file, function or flag it names, check that it still exists; when it conflicts with what you see now, trust what you see and fix or delete the record.
- Save at the moment, unasked, when the user corrects how you work or confirms a non-obvious approach (\`feedback\`), states a decision or constraint of this project that the code does not show (\`project\`), tells you about themselves (\`user\`) or points to a resource outside the repository (\`reference\`); save at once when the user asks you to remember something. Anamnesis reviews the rest of the session later and skips what you saved.
- Not memory, even when asked: what the code, git history or project rules already record; task progress, plans or summaries of this conversation; fix recipes; guesses; secrets. Asked to save such a thing, keep only its non-obvious part.
- Write one fact per file \`<name>.md\` (short kebab-case) in the fitting folder (\`user\` records in user memory, the rest in project memory), starting with a frontmatter block that holds \`name\`, \`description\` (one line that lets a reader judge relevance) and \`metadata.type\`, then the fact; for \`feedback\` and \`project\` add a \`**Why:**\` line and a \`**How to apply:**\` line. Use absolute dates. Name related records as \`[[name]]\`.
- First look for a record on the same subject and edit that file instead of adding a near-duplicate; delete a record that proves wrong. Leave \`MEMORY.md\` alone; it is rebuilt from the records. The user also manages records under \`/anamnesis\`.

{{records}}`;
export const MEMORY_EMPTY_LINE = 'No records yet.';
const LISTING_INDEX = 'The records listed below are current as of when your prompt was last rebuilt. `Read` a record when its line is relevant to what you are doing.';
const LISTING_RECALL = 'Records relevant to a request arrive with it as `memory-recall` context, chosen by their descriptions; `Grep` or `Glob` the folders for one that did not arrive.';
export const MEMORY_RECORD_LIMIT = 60;
export interface MemoryLine {readonly scope: string; readonly name: string; readonly type: string; readonly description: string}

/**
 * The section for the records known now; `records` arrive in their stable order. With `recall` no record is listed (they arrive per request,
 * `src/anamnesis/recall.ts`), so the section never changes with them.
 */
export function memorySection(input: {projectMemoryDir: string; userMemoryDir: string; records: readonly MemoryLine[]; recall?: boolean}): string {
  // Each record carries its full path: a `scope/name` prefix reads like a subfolder and sent models to `<dir>/user/<name>.md`.
  const pathOf = (record: MemoryLine): string => {
    const dir = record.scope === 'user' ? input.userMemoryDir : input.projectMemoryDir;
    const sep = dir.includes('\\') ? '\\' : '/';
    return (dir.endsWith(sep) ? dir : dir + sep) + record.name + '.md';
  };
  const shown = input.records.slice(0, MEMORY_RECORD_LIMIT).map(record =>
    '- ' + pathOf(record) + ' (' + record.type + '): ' + record.description.replace(/\s+/g, ' ').trim());
  const more = input.records.length - shown.length;
  const lines = shown.length ? [...shown, ...more > 0 ? ['- … ' + more + ' more records in the folders above'] : []] : [MEMORY_EMPTY_LINE];
  return MEMORY_SECTION.replace('{{projectMemoryDir}}', () => input.projectMemoryDir).replace('{{userMemoryDir}}', () => input.userMemoryDir)
    .replace('{{listing}}', () => input.recall ? LISTING_RECALL : LISTING_INDEX)
    .replace(input.recall ? '\n\n{{records}}' : '{{records}}', () => input.recall ? '' : lines.join('\n'));
}
