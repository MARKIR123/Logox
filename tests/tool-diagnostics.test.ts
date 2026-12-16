import test from 'node:test';
import assert from 'node:assert/strict';
import {diagnoseToolError} from '../src/tools/diagnostics.js';
import {sendMessageSchema} from '../src/tools/coordination/SendMessageTool/SendMessageTool.js';

test('EditTool diagnostics: string not found returns two-part context and Read prescription', () => {
  const result = diagnoseToolError(
    {id: '1', name: 'Edit', arguments: JSON.stringify({file_path: 'src/app.ts', old_string: 'const a = 1;'})},
    {isError: true, text: 'String to replace not found in file: const a = 1;'}
  );
  assert.equal(result.isError, true);
  assert.equal(
    result.text,
    'String "const a = 1;" not found in file "src/app.ts". Call Read("src/app.ts") on surrounding lines to verify current indentation and exact characters before retrying. Do not guess.'
  );
});

test('EditTool diagnostics: multiple matches returns two-part context and uniqueness prescription', () => {
  const result = diagnoseToolError(
    {id: '1', name: 'Edit', arguments: JSON.stringify({file_path: 'src/app.ts', old_string: 'foo'})},
    {isError: true, text: 'Multiple matches found for old_string (3); set replace_all: true'}
  );
  assert.equal(result.isError, true);
  assert.equal(
    result.text,
    'Found 3 matches for "foo" in "src/app.ts". Include 2-4 surrounding lines of context in old_string to make it uniquely identifiable, or set replace_all: true if intended.'
  );
});

test('ReadTool diagnostics: ENOENT missing file returns two-part context and Glob prescription', () => {
  const result = diagnoseToolError(
    {id: '2', name: 'Read', arguments: JSON.stringify({file_path: 'missing.ts'})},
    {isError: true, text: 'File not found: missing.ts (ENOENT)'}
  );
  assert.equal(result.isError, true);
  assert.equal(
    result.text,
    'File "missing.ts" does not exist. Call Glob to locate the actual file path before retrying. Do not guess file names.'
  );
});

test('WriteTool diagnostics: directory path error returns two-part context and file path prescription', () => {
  const result = diagnoseToolError(
    {id: '3', name: 'Write', arguments: JSON.stringify({file_path: 'src/'})},
    {isError: true, text: 'EISDIR: illegal operation on a directory'}
  );
  assert.equal(result.isError, true);
  assert.equal(
    result.text,
    'Path "src/" is a directory. Specify a full file path including filename.'
  );
});

const shellCall = (command: string) => ({id: '4', name: 'Shell', arguments: JSON.stringify({command})});

test('ShellTool diagnostics: exit 127 keeps the output and names the command the shell reported, not the first word', () => {
  const bash = diagnoseToolError(shellCall('cd /app && unknown-cli --flag'), {isError: true, facts: {command: {state: 'exited', exitCode: 127, outputStart: 15}}, text: 'Exit code: 127\n\nStderr:\nbash: line 1: unknown-cli: command not found'});
  assert.equal(bash.isError, true);
  assert.ok(bash.text.startsWith('Exit code: 127\n\nStderr:\nbash: line 1: unknown-cli: command not found\n\nHint: "unknown-cli" was not found on PATH.'), bash.text);
  assert.doesNotMatch(bash.text, /"cd"/);
  const dash = diagnoseToolError(shellCall('cd /app && python3 x.py'), {isError: true, facts: {command: {state: 'exited', exitCode: 127, outputStart: 15}}, text: 'Exit code: 127\n\nStderr:\n/bin/sh: 1: python3: not found'});
  assert.match(dash.text, /Hint: "python3" was not found on PATH/);
});

test('ShellTool diagnostics: the command output is never replaced, and words in it do not trigger hints', () => {
  for (const text of [
    'Exit code: 1\nconnect to 127.0.0.1:8080 failed',
    'Exit code: 1\nerror: timeout waiting for lock',
    'Exit code: 2\ngcc: fatal error: no such file or directory: main.c',
    'Exit code: 1\nfoo: command not found inside a script',
  ]) {
    const original = {isError: true, text};
    assert.equal(diagnoseToolError(shellCall('make'), original), original, text);
  }
});

test('ShellTool diagnostics: the runner timeout appends a hint after its own message', () => {
  const result = diagnoseToolError(shellCall('make'), {isError: true, facts: {command: {state: 'timeout', timeoutMs: 5000}}, text: 'Command timed out after 5000ms'});
  assert.match(result.text, /^Command timed out after 5000ms\n\nHint: the command hit its timeout/);
});

test('GrepTool diagnostics: 0 matches returns two-part context and regex broadening prescription', () => {
  const result = diagnoseToolError(
    {id: '5', name: 'Grep', arguments: JSON.stringify({pattern: 'myPattern'})},
    {isError: true, text: 'No matches found.'}
  );
  assert.equal(result.isError, true);
  assert.equal(
    result.text,
    'No matches found for pattern "myPattern". Do NOT repeat identical search. Check file extensions, broaden regex pattern, or try case-insensitive search with -i: true.'
  );
});

test('GlobTool diagnostics: 0 files matched returns two-part context and directory verification prescription', () => {
  const result = diagnoseToolError(
    {id: '6', name: 'Glob', arguments: JSON.stringify({pattern: '**/*.xyz'})},
    {isError: true, text: 'No files found'}
  );
  assert.equal(result.isError, true);
  assert.equal(
    result.text,
    'No files matched pattern "**/*.xyz". Verify the target directory path or use a broader pattern (e.g. "**/*needle*") to locate files.'
  );
});

test('SendMessage diagnostics: unknown target returns two-part context and ListActors prescription', () => {
  const result = diagnoseToolError(
    {id: '8', name: 'SendMessage', arguments: JSON.stringify({to: 'nobody', message: 'hello'})},
    {isError: true, text: 'Unknown recipient: nobody'}
  );
  assert.equal(result.isError, true);
  assert.match(result.text, /"nobody".*ListActors.*actor ID in to/);
  const suggestion = result.text.match(/broadcast, use ({[^}]+})/);
  assert.ok(suggestion);
  assert.deepEqual(sendMessageSchema.parse({...JSON.parse(suggestion[1]!), message: 'hello'}),
    {to: 'all', type: 'inform', message: 'hello'});
});

test('successful tool results pass through byte-identical with zero overhead', () => {
  const original = {isError: false, text: '1: line 1\n2: line 2'};
  const result = diagnoseToolError(
    {id: '9', name: 'Read', arguments: JSON.stringify({file_path: 'src/app.ts'})},
    original
  );
  assert.equal(result, original);
});

const mcpCall = (tool: string, extra: Record<string, unknown> = {}) =>
  ({id: 'm', name: 'mcp', arguments: JSON.stringify({server: 'playwright', action: 'call', tool, arguments: {}, ...extra})});

test('MCP diagnostics: blocked file: protocol prescribes serving over HTTP', () => {
  const result = diagnoseToolError(mcpCall('browser_navigate'), {isError: true, text: 'Error: Access to "file:" protocol is blocked'});
  assert.equal(result.isError, true);
  assert.match(result.text, /^Error: Access to "file:" protocol is blocked\. Serve the folder over HTTP first/);
  assert.match(result.text, /python -m http\.server <free-port>/);
  assert.match(result.text, /http:\/\/127\.0\.0\.1:<port>\/<file>/);
});

test('MCP diagnostics: additionalProperties error names the unexpected property and points at list', () => {
  const raw = 'MCP arguments do not satisfy the full schema: [{"instancePath":"","schemaPath":"#/additionalProperties","keyword":"additionalProperties","params":{"additionalProperty":"newTab"},"message":"must NOT have additional properties"}]';
  const result = diagnoseToolError(mcpCall('browser_navigate'), {isError: true, text: raw});
  assert.match(result.text, /"browser_navigate"/);
  assert.match(result.text, /unexpected properties: newTab/);
  assert.match(result.text, /"action":"list"/);
  assert.match(result.text, /"server":"playwright"/);
});

test('MCP diagnostics: missing required property is named', () => {
  const raw = 'MCP arguments do not satisfy the full schema: [{"keyword":"required","params":{"missingProperty":"url"},"message":"must have required property url"}]';
  const result = diagnoseToolError(mcpCall('browser_navigate'), {isError: true, text: raw});
  assert.match(result.text, /missing required properties: url/);
});

test('MCP diagnostics: distinguish an empty browser from an unverified close error', () => {
  const first = diagnoseToolError(mcpCall('browser_close'), {isError: true, text: 'Invalid MCP parameters or response content'});
  assert.match(first.text, /browser_tabs.*confirm.*before retrying browser_close/);
  const second = diagnoseToolError(mcpCall('browser_close'), {isError: true, text: 'No open tabs. Navigate to a URL to create one.'});
  assert.match(second.text, /do not retry close\.$/);
  const other = diagnoseToolError(mcpCall('browser_click'), {isError: true, text: 'No open tabs. Navigate to a URL to create one.'});
  assert.match(other.text, /browser_navigate.*open a page/);
});

test('MCP diagnostics: direct mcp__ names reuse the same rules and unrelated errors pass through', () => {
  const direct = diagnoseToolError({id: 'd', name: 'mcp__playwright__browser_navigate', arguments: '{"url":"file:///a.html"}'},
    {isError: true, text: 'Error: Access to "file:" protocol is blocked'});
  assert.match(direct.text, /Serve the folder over HTTP/);
  const close = diagnoseToolError({id: 'd', name: 'mcp__playwright__browser_close', arguments: '{}'}, {isError: true, text: 'boom'});
  assert.match(close.text, /browser_tabs/);
  const unrelated = diagnoseToolError(mcpCall('browser_click'), {isError: true, text: 'Timeout 5000ms exceeded'});
  assert.equal(unrelated.text, 'Timeout 5000ms exceeded');
});

test('Playwright diagnostics name the next call for stale elements and a disconnected session', () => {
  const script = diagnoseToolError(mcpCall('browser_run_code_unsafe'), {isError: true, text: '### Error\nSyntaxError: Unexpected token'});
  assert.match(script.text, /arguments\.code/);
  const stale = diagnoseToolError(mcpCall('browser_click'), {isError: true, text: '### Error\nError: Element ref e12 not found'});
  assert.match(stale.text, /Element ref e12 not found.*browser_snapshot.*exact element reference/s);
  const disconnected = diagnoseToolError(mcpCall('browser_click'), {isError: true, text: '### Error\nError: Target page, context or browser has been closed'});
  assert.match(disconnected.text, /browser_tabs.*"list".*browser_navigate/s);
});

test('Shell ENOENT output stays the command output itself: the script already names the missing path', () => {
  const original = {isError: true, text: "Exit code: 1\nError: ENOENT: no such file or directory, open '/tmp/scratch/motion-input.json'"};
  assert.equal(diagnoseToolError({id: '9', name: 'Shell', arguments: JSON.stringify({command: 'node /tmp/scratch/motion-test.cjs'})}, original), original);
});
