/**
 * Diagnostic handler for ShellTool. A Shell result is the command's own output, which the model must always see: the hint returned here is
 * appended after it (see `diagnostics.ts:diagnoseToolError`), never put in its place. Each check keys on the runner's own result shape
 * (`Exit code: <n>` first line, the runner's timeout error) rather than on words the command happened to print.
 */
export function diagnoseShell(args: Record<string, unknown>, rawError: string): string | undefined {
  const command = String(args.command ?? '').trim();
  const isWindows = process.platform === 'win32';
  const exitCode = /^Exit code: (-?\d+)/.exec(rawError)?.[1];

  // Command not found: sh and bash exit 127. The name comes from the shell's own message, never from the command's first word,
  // which is often `cd` or a variable assignment.
  if (exitCode === '127') {
    const name = /(?:^|\n)[^\n:]*?:(?: line)? ?\d*:? ?([^\s:]+): (?:command )?not found/.exec(rawError)?.[1];
    return name
      ? `Hint: "${name}" was not found on PATH. Check with \`command -v ${name}\`, install it, or use an available alternative; other commands are unaffected.`
      : 'Hint: exit code 127 means a command was not found. Use the shell output to identify it, then check it with command -v or choose an installed equivalent.';
  }
  if (isWindows && rawError.includes('is not recognized as the name of a cmdlet')) {
    return 'Hint: a command named above is unavailable in PowerShell. Check its name with Get-Command, then use an installed command or ask the user to install it.';
  }

  // Windows PowerShell cross-platform syntax traps
  if (isWindows) {
    if (command.startsWith('export ') || /\bexport\s+[A-Za-z_]/.test(command)) {
      return `Hint: the shell is Windows PowerShell. Set environment variables with $env:VAR = 'val' instead of export.`;
    }
    if (command.startsWith('source ') || /\bsource\s+/.test(command)) {
      return `Hint: the shell is Windows PowerShell. Run scripts directly with .\\script.ps1 instead of source.`;
    }
    if (/\bcat\b.*\|\s*\bgrep\b/.test(command)) {
      return `Hint: the shell is Windows PowerShell. Use the Grep tool to search content and Read to inspect files instead of cat | grep.`;
    }
  }

  // The runner's own timeout (`process.ts`), not the word "timeout" in the command's output.
  if (/^Command timed out after \d+ms/.test(rawError)) {
    return `Hint: the command hit its timeout. Do not rerun it unchanged: check whether it waits for input, give it a longer timeout in seconds (maximum 600), or run it with run_in_background.`;
  }

  // Git hook rejection
  if (rawError.includes('pre-commit hook') || rawError.includes('hook failed') || rawError.includes('hook declined')) {
    return `Hint: a Git hook rejected the action. Fix the linter or test errors printed above with Edit, then create a new commit.`;
  }

  if (exitCode === '-1') return 'Hint: the command ended without an exit code. Check its last output and whether it was stopped before starting another run.';
  if (exitCode === '2' && /^\s*(?:usage:|[^\n]*unrecognized (?:option|argument))/im.test(rawError)) {
    return 'Hint: the command rejected its arguments. Use the usage shown above or run the program with --help, then retry with the supported flags.';
  }
  if (exitCode && exitCode !== '0' && !rawError.split('\n').slice(1).join('\n').trim()) {
    return 'Hint: the program gave no diagnostic. Check the command and working directory, then use the program’s documented verbose or help option to isolate the failure.';
  }

  return undefined;
}
