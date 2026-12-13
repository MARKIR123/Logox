import {parentPort, workerData} from 'node:worker_threads';
import {getQuickJS, type QuickJSDeferredPromise} from 'quickjs-emscripten';

const port = parentPort!;
const {code, names, stop} = workerData as {code: string; names: string[]; stop: Int32Array};
const vm = (await getQuickJS()).newContext();
vm.runtime.setMemoryLimit(64 * 1024 * 1024);
vm.runtime.setMaxStackSize(512 * 1024);
vm.runtime.setInterruptHandler(() => Atomics.load(stop, 0) !== 0);

// The bridge only exchanges JSON strings. Keep the resolver and the full image data outside the guest.
const pending = new Map<number, QuickJSDeferredPromise>();
let sequence = 0, volume = 0;
const request = vm.newFunction('request', (name, args) => {
  if (++sequence > 100) {
    if (sequence === 101) port.postMessage({error: 'Script exceeded 100 calls.'});
    throw new Error('Call limit exceeded.');
  }
  const tool = vm.getString(name!), input = vm.getString(args!);
  volume += tool.length + input.length;
  if (volume > 32 * 1024 * 1024) {
    if (!Atomics.exchange(stop, 0, 1)) port.postMessage({error: 'Script argument memory limit exceeded.'});
    throw new Error('Argument memory limit exceeded.');
  }
  const deferred = vm.newPromise();
  pending.set(sequence, deferred);
  port.postMessage({id: sequence, name: tool, args: input});
  return deferred.handle;
});
let completed = false;
const finish = vm.newFunction('finish', value => {
  if (completed) return;
  completed = true;
  port.postMessage({output: vm.getString(value!)});
});

// Compile the body separately so it cannot capture the private bridge or its completion callback.
const start = vm.unwrapResult(vm.evalCode(`(function(request, finish, source, names) {
  const stringify = JSON.stringify, parse = JSON.parse;
  const logs = [], images = [], refs = new WeakMap();
  class ToolError extends Error {
    constructor(tool, reason) {
      super(tool + ': ' + reason);
      this.name = 'ToolError';
      this.tool = tool;
      this.reason = reason;
    }
  }
  const call = async (name, args) => {
    if (typeof name !== 'string') throw new TypeError('Expected tool name');
    const {id, result, error} = parse(await request(name, stringify(args) ?? 'null'));
    if (error !== undefined) throw new ToolError(name, error);
    const items = (result.images || []).map((item, index) => {
      const ref = [id, index];
      refs.set(item, [ref]);
      return ref;
    });
    refs.set(result, items);
    return result;
  };
  const tools = {call};
  for (const name of parse(names)) tools[name] = args => call(name, args);
  const log = (...values) => { logs.push(values.map(x => typeof x === 'string' ? x : stringify(x)).join(' ')); };
  const image = value => {
    const items = refs.get(value);
    if (!items?.length) throw new TypeError('Expected a tool result with images or one of its images');
    images.push(...items);
  };
  const AsyncFunction = (async () => {}).constructor;
  const run = new AsyncFunction('tools', 'log', 'image', 'ToolError', source);
  run(tools, log, image, ToolError)
    .then(value => finish(stringify({logs, images, returned: value})))
    .catch(error => finish(stringify({logs, images, error: String(error)})));
})`));
const source = vm.newString(code), tools = vm.newString(JSON.stringify(names));
function pump(): void {
  const jobs = vm.runtime.executePendingJobs();
  if (jobs.error) throw new Error(String(vm.dump(jobs.error)));
  if (!completed && !pending.size) port.postMessage({error: 'Script left an unresolved promise.'});
}
port.on('message', ({id, reply}: {id: number; reply: string}) => {
  const deferred = pending.get(id)!;
  pending.delete(id);
  const value = vm.newString(reply);
  deferred.resolve(value);
  value.dispose();
  deferred.dispose();
  pump();
});
vm.unwrapResult(vm.callFunction(start, vm.undefined, request, finish, source, tools)).dispose();
for (const handle of [source, tools, start, request, finish]) handle.dispose();
pump();
// The host terminates this one-shot worker on completion, including if the guest spins or exhausts its heap.
