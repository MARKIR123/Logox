import {getQuickJS} from 'quickjs-emscripten';
import {isDeepStrictEqual} from 'node:util';

const initial = `// Public API: rows for the invoice display, newest revision wins.
function invoice(events, shop) {
  const rows = new Map();
  for (const e of events.sort((a, b) => a.rev - b.rev)) {
    if (e.shop !== shop || e.void) continue;
    rows.set(e.id, {id: e.id, cents: e.cents || 100});
  }
  return [...rows.values()].sort((a, b) => a.id - b.id);
}
module.exports = invoice;
`;

export const stages = [{
  prompt: '修复 invoice.cjs。门店偶尔收到已撤销的账单，免费订单金额也不对。保持同步 CommonJS 导出，不用依赖或 Node 内置模块。invoice(events, shop) 只看指定门店，按数字 id 去重。rev 更大的事件优先，同版本取输入中最后一条。最新事件 void 为真就移除该单，以后更高版本可以恢复。返回按 id 数字升序排列的 {id,cents} 数组，cents 原样保留。不能改变输入。只交付 invoice.cjs。',
  files: {'invoice.cjs': initial}, outputs: ['invoice.cjs'],
}];

export const reference = [{'invoice.cjs': `module.exports = function invoice(events, shop) {
  const byId = new Map();
  for (const e of events) {
    if (e.shop !== shop) continue;
    const last = byId.get(e.id);
    if (!last || last.rev <= e.rev) byId.set(e.id, e);
  }
  return [...byId.values()].filter(e => !e.void).sort((a,b) => a.id - b.id)
    .map(({id,cents}) => ({id,cents}));
};`}];

const event = (id, rev, cents, shop = 'west') => ({id, rev, shop, void: cents === null, cents});
const row = (id, cents) => ({id, cents});
const examples = [
  ['shop', [event(2, 2, 34), event(2, 4, 340, 'east'), event(7, 3, 1, 'east')], [row(2, 34)]],
  ['zero', [event(5, 1, 0), event(7, 1, -10)], [row(5, 0), row(7, -10)]],
  ['revisions', [event(1, 10, 82), event(1, 3, 11)], [row(1, 82)]],
  ['ties', [event(9, 2, 55), event(9, 2, 12)], [row(9, 12)]],
  ['cancel', [event(3, 5, null), event(3, 2, 74), event(1, 3, 21), event(1, 3, null)], []],
  ['restore', [event(2, 2, null), event(2, 3, 7), event(2, 1, 44)], [row(2, 7)]],
  ['sort', [event(10, 1, 8), event(2, 2, 9)], [row(2, 9), row(10, 8)]],
  ['input', [event(5, 3, 11), event(1, 2, 6)], [row(1, 6), row(5, 11)]],
];

// Never import the submitted module into the evaluator process.
export async function grade([answer]) {
  const js = await getQuickJS();
  const checks = {};
  for (const [name, events, expected] of examples) {
    const vm = js.newContext();
    vm.runtime.setMemoryLimit(16 * 1024 * 1024);
    vm.runtime.setMaxStackSize(512 * 1024);
    const until = Date.now() + 500;
    vm.runtime.setInterruptHandler(() => Date.now() > until);
    checks[name] = false;
    try {
      const result = vm.evalCode(`const module = {exports:{}};
        (function(module,exports){\n${answer['invoice.cjs']}\n})(module,module.exports);
        const input = ${JSON.stringify(events)};
        JSON.stringify([module.exports(input, "west"),input]);`);
      if (result.error) { result.error.dispose(); continue; }
      try {
        if (vm.typeof(result.value) !== 'string') continue;
        const [rows, after] = JSON.parse(vm.getString(result.value));
        checks[name] = isDeepStrictEqual(rows, expected) && (name !== 'input' || isDeepStrictEqual(after, events));
      } finally { result.value.dispose(); }
    } finally { vm.dispose(); }
  }
  return checks;
}
