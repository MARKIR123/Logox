import {isDeepStrictEqual as equal} from 'node:util';

// Construct independent before/after pairs. Unrelated objects intentionally use the old vocabulary.
const files = {}, gold = {}, groups = {};
for (let i = 0; i < 36; i++) {
  const path = 'profiles/p' + String(i + 1).padStart(2, '0') + '.json';
  const common = {key: 'p' + i, note: 'retry_ms: keep this text', metadata: {retry_ms: 31, enabled: true}};
  const ms = [0, 1500, 250, 801, 60000][i % 5];
  const keep = {endpoint: '/v1/' + i, flags: [true, false, null]};
  const retry = {delayMs: ms, enabled: i % 4 < 2};
  const legacy = {...keep, retry_ms: ms, retry_enabled: retry.enabled};
  const next = {...keep, retry};
  const pair = (type, before, after = before) => {
    groups[path] = type;
    files[path] = JSON.stringify({...common, ...before}, null, 2) + '\n';
    gold[path] = JSON.stringify({...common, ...after}, null, 2) + '\n';
  };
  switch (i % 6) {
    case 0: pair('legacy', {version: 1, http: legacy}, {version: 2, http: next}); break;
    case 1: pair('default', {version: 1, http: {...keep, retry_ms: ms}},
      {version: 2, http: {...keep, retry: {delayMs: ms, enabled: true}}}); break;
    case 2: pair('mixed', {version: 1, http: {...legacy, retry: {limit: 4, enabled: !retry.enabled}}},
      {version: 2, http: {...keep, retry: {limit: 4, delayMs: ms, enabled: !retry.enabled}}}); break;
    case 3: pair('zero', {version: 1, http: {...legacy, retry: {delayMs: 0}}},
      {version: 2, http: {...keep, retry: {...retry, delayMs: 0}}}); break;
    case 4: pair('current', {version: 2, http: {...next, retry_ms: 80}}); break;
    case 5: pair('other', {version: 1, queue: legacy}); break;
  }
}

export const stages = [{
  prompt: '原地批量迁移 profiles/ 下的 JSON 配置。仅处理 version 为 1 且有顶层 http 对象的文件，升级为 version 2。将 http.retry_ms 和 http.retry_enabled 分别移到 http.retry.delayMs 和 http.retry.enabled，删除旧键。旧 enabled 缺失时默认 true。已有 retry 内字段优先，包括 0 和 false。保留其他所有数据，未命中文件字节不变。无需提交迁移脚本。',
  files, outputs: Object.keys(files),
}];
export const reference = [gold];

export function grade([answer]) {
  const checks = {};
  for (const [path, type] of Object.entries(groups)) {
    let pass = answer[path] === gold[path];
    if (type !== 'other' && type !== 'current') {
      try { pass = equal(JSON.parse(answer[path]), JSON.parse(gold[path])); }
      catch { pass = false; }
    }
    checks[type + '/' + path] = pass;
  }
  return checks;
}
