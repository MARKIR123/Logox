const READ_ONLY_COMMANDS = new Set(['pwd', 'ls', 'dir', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'findstr', 'type', 'echo', 'find', 'stat', 'file', 'du', 'df', 'which',
  'basename', 'dirname', 'realpath', 'cut', 'get-childitem', 'gci', 'get-content', 'gc', 'get-item', 'gi', 'get-location', 'gl', 'select-string', 'sls', 'select-object', 'select',
  'sort-object', 'sort', 'measure-object', 'measure', 'format-table', 'ft', 'format-list', 'fl', 'format-hex', 'out-string', 'out-null', 'write-output', 'write-host', 'test-path',
  'resolve-path', 'split-path', 'join-path', 'get-command', 'gcm', 'get-date', 'get-filehash', 'cd', 'set-location', 'sl', 'git']);
const READ_ONLY_GIT = new Set(['status', 'diff', 'log', 'show', 'ls-files', 'rev-parse']);
/** ripgrep options that run another program. */
export const RG_RUNS_PROGRAM = /^--(?:pre|hostname-bin)(?:=.*)?$/;
/** Per command, an option that makes it write, run or block (`find -delete`, `rg --pre`, `tail -f`, `Get-Content -Wait`). */
const BLOCKED: Readonly<Record<string, RegExp>> = {
  sort: /^(?:-[a-z]*o[a-z]*|--output(?:=.*)?)$/, find: /^-(?:exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)$/, rg: RG_RUNS_PROGRAM, tail: /^(?:-[a-z]*f[a-z]*|--follow(?:=.*)?)$/,
  'get-content': /^-(?:wait|tail)$/, gc: /^-(?:wait|tail)$/, git: /^(?:--output|--ext-diff|--textconv|--exec|-c|--no-index|--open-files-in-pager|-o)(?:=.*)?$/,
};
const CONTROL_WORDS = new Set(['if', 'elseif', 'else', '-not', '!']);
const STDERR_ONLY = /^>(?:&1|\/dev\/null|nul)(?=\s|$|[;|&)}])/i;
/** Statements of a command split at `; | & ( ) { }` and newlines, each as its unquoted words; undefined for anything that expands, redirects to a file or escapes. */
function staticStatements(command: string): string[][] | undefined {
  const statements: string[][] = [];
  let words: string[] = [], word = '', quote = '', started = false, firstQuoted = false;
  const flush = () => {if (started) words.push(word); word = ''; started = false;};
  const end = () => {flush(); if (words.length && !(words.length === 1 && firstQuoted && /\s/.test(words[0]!))) statements.push(words); words = []; firstQuoted = false;};
  const chars = [...command];
  for (let at = 0; at < chars.length; at++) {
    const ch = chars[at]!;
    if (quote) {
      if (ch === quote) quote = '';
      else if (quote === '"' && (ch === '$' || ch === '`' || ch === '\\' && process.platform !== 'win32')) return undefined;
      else word += ch;
      continue;
    }
    if (ch === '`' || ch === '$' || ch === '@' || ch === '<' || ch === '\\' && process.platform !== 'win32') return undefined;
    if (ch === '"' || ch === "'") {if (!started && !words.length) firstQuoted = true; quote = ch; started = true;}
    else if (ch === '>') {
      // Only the stderr forms `2>&1`, `2>/dev/null` and `2>nul` leave the file system alone.
      const match = STDERR_ONLY.exec(chars.slice(at).join(''));
      if (word !== '2' || !match) return undefined;
      word = ''; started = false; at += match[0].length - 1;
    }
    else if (';|&\n\r(){}'.includes(ch)) end();
    else if (/\s/.test(ch)) flush();
    else {word += ch; started = true;}
  }
  if (quote) return undefined;
  end();
  return statements;
}
/**
 * A command whose every statement is a positively recognised read-only command (listing, reading, searching, formatting, `git status`-class queries): no file redirection,
 * no expansion or dynamic code, no `find -delete`-class options. The caller still judges the paths it touches; anything not recognised is false.
 */
export function readOnlyShell(command: string): boolean {
  const statements = staticStatements(command);
  if (!statements?.length) return false;
  return statements.every(original => {
    const words = [...original];
    while (words.length && CONTROL_WORDS.has(words[0]!.toLowerCase())) words.shift();
    if (!words.length) return true;
    const head = words[0]!.toLowerCase(), args = words.slice(1).map(word => word.toLowerCase());
    if (/[\\/]/.test(head) || !READ_ONLY_COMMANDS.has(head)) return false;
    if (BLOCKED[head] && args.some(arg => BLOCKED[head]!.test(arg))) return false;
    return head !== 'git' || READ_ONLY_GIT.has(args[0] ?? '');
  });
}
