/**
 * Diagnostic handler for MCP calls: the generic `mcp` tool (`server`/`action`/`tool`/`arguments`)
 * and direct `mcp__<server>__<tool>` names, for which `diagnoseToolError` supplies `__server`/`__tool`.
 */
const FILE_PROTOCOL = /protocol is blocked|"file:"[^\n]*blocked|blocked[^\n]*"file:"/i;
const SCHEMA_ERROR = /do not satisfy the full schema|additionalProperties|must have required property/i;
const PLAYWRIGHT_MISSING = /Executable doesn't exist|browserType\.launch.*executable|playwright.*install/i;

function schemaProblems(rawError: string): {unexpected: string[]; missing: string[]} {
  const unexpected = new Set<string>(), missing = new Set<string>();
  for (const match of rawError.matchAll(/"additionalProperty"\s*:\s*"([^"]+)"/g)) unexpected.add(match[1]!);
  for (const match of rawError.matchAll(/"missingProperty"\s*:\s*"([^"]+)"/g)) missing.add(match[1]!);
  return {unexpected: [...unexpected], missing: [...missing]};
}

export function diagnoseMcp(args: Record<string, unknown>, rawError: string): string | undefined {
  const tool = String(args.tool ?? args.__tool ?? '');
  const server = String(args.server ?? args.__server ?? '');
  const base = rawError.trim().replace(/\.+$/, '');

  if (server === 'playwright' && PLAYWRIGHT_MISSING.test(rawError)) {
    return `${base}. Playwright Chromium is not installed. Run \`npm run browser:install\` in the project root, then retry.`;
  }

  if (FILE_PROTOCOL.test(rawError)) {
    return `${base}. Serve the folder over HTTP first (e.g. \`npx -y serve -l <free-port> <dir>\` or \`python -m http.server <free-port>\`), confirm the port is listening, then navigate to \`http://127.0.0.1:<port>/<file>\`.`;
  }

  if (/no open tabs/i.test(rawError)) {
    return tool === 'browser_close' ? `${base}. The browser is already closed; do not retry close.`
      : `${base}. Use browser_navigate with the intended URL to open a page.`;
  }

  if (SCHEMA_ERROR.test(rawError)) {
    const {unexpected, missing} = schemaProblems(rawError);
    const named = [
      unexpected.length ? `unexpected properties: ${unexpected.join(', ')}` : '',
      missing.length ? `missing required properties: ${missing.join(', ')}` : '',
    ].filter(Boolean).join('; ');
    const listing = `mcp(${JSON.stringify({server: server || '<server>', action: 'list', ...(tool ? {tool} : {})})})`;
    return `${tool ? `Arguments for MCP tool "${tool}" are invalid` : 'MCP arguments are invalid'}${named ? ` (${named})` : ''}. Run ${listing} to read the tool's exact parameter schema, then retry with only the listed properties.`;
  }

  if (server === 'playwright' && /strict mode violation|(?:element|ref|locator).*(?:not found|stale)|(?:locator\.|waiting for .*locator).*timeout|timeout.*locator/is.test(rawError)) {
    return `${base}. Call browser_snapshot on the current page and use the exact element reference it returns before retrying the interaction.`;
  }
  if (server === 'playwright' && /(?:page|context|browser).*(?:closed|disconnected)|no pages/i.test(rawError)) {
    return `${base}. Call browser_tabs with action "list" to check the session, or browser_navigate with the intended HTTP URL to reopen the page.`;
  }
  if (server === 'playwright' && tool === 'browser_close') {
    return `${base}. Call browser_tabs with action "list" to confirm whether a page is still open before retrying browser_close.`;
  }
  if (server === 'playwright' && /^(?:browser_evaluate|browser_run_code(?:_unsafe)?)$/.test(tool) &&
    /(?:SyntaxError|ReferenceError|TypeError|unexpected token|already defined)/i.test(rawError)) {
    return `${base}. Fix the error in ${tool === 'browser_evaluate' ? 'arguments.function' : 'arguments.code'}. Use browser_snapshot first if the code depends on the current page.`;
  }
  if (server === 'playwright' && tool === 'browser_navigate' && /ERR_|timeout|failed to navigate/i.test(rawError)) {
    return `${base}. Check arguments.url. For a local page, confirm the HTTP server and port before navigating again. For a remote page, use a working URL or another source.`;
  }
  if (/^MCP request exceeds 1 MiB\b/i.test(base)) {
    return `${base}. Reduce the data in arguments or send a smaller request with the same tool.`;
  }
  if (/^(?:MCP closed|MCP server disabled|Only MCP stdio|MCP server did not declare|MCP tool catalog too large|Duplicate MCP pagination cursor|MCP pagination exceeds|Invalid MCP response ID|Invalid RPC response)\b/i.test(base)) {
    return `${base}. Use an available built-in or another enabled server. If this MCP server is required, report the server error to the user.`;
  }
  if (/^### Error\b/m.test(base)) {
    return `${base}\n\nThe server returned an error for ${tool || 'this call'}. Use mcp(${JSON.stringify({server: server || '<server>', action: 'list'})}) to check its supported arguments. If the server reports a service failure, tell the user and use another available tool.`;
  }

  return undefined;
}
