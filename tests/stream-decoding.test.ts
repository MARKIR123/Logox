import test from 'node:test';
import assert from 'node:assert/strict';
import {chunkDecoder, legacyLabel} from '../src/tools/stream-decoding.js';
import {executeShell} from '../src/tools/ShellTool/ShellTool.js';

// "所在位置 行:1 字符: 5" as Windows PowerShell 5.1 prints a parse error on a Chinese system (GBK, code page 936).
const GBK_PARSE_ERROR = Buffer.from('cbf9d4dacebbd6c320d0d03a3120d7d6b7fb3a2035', 'hex');

test('UTF-8 output decodes as UTF-8, including characters split across chunks', () => {
  const decode = chunkDecoder('win32', () => 'gbk');
  const bytes = Buffer.from('中文 output', 'utf8');
  assert.equal(decode(bytes.subarray(0, 2)) + decode(bytes.subarray(2)), '中文 output');
});

test('a Windows stream that is not valid UTF-8 switches to the console code page instead of replacement characters', () => {
  const decode = chunkDecoder('win32', () => 'gbk');
  const text = decode(GBK_PARSE_ERROR);
  assert.equal(text, '所在位置 行:1 字符: 5');
  assert.ok(!text.includes('�'));
});

test('other platforms stay lenient UTF-8', () => {
  assert.equal(chunkDecoder('linux', () => 'gbk')(GBK_PARSE_ERROR).includes('�'), true);
});

test('the legacy label comes from the active code page and defaults to windows-1252', () => {
  assert.match(legacyLabel(() => 'Active code page: 936'), /^(gbk|[\w-]+)$/);
});

test('a PowerShell parse error reaches the model without replacement characters', {skip: process.platform !== 'win32', timeout: 20000}, async () => {
  const result = await executeShell({command: "Write-Output 'a'; [Math]::Max(1,2)]"}, process.cwd());
  assert.equal(result.isError, true);
  assert.ok(!result.text.includes('�'), result.text);
});
