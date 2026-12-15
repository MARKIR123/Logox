// Only the headless CLI and its inputs live here. No grader, real API key or direct network transport.
import {randomUUID} from 'node:crypto';
import {Socket} from 'node:net';
import {homedir} from 'node:os';

if (!process.permission || !process.send || process.env.LOGOX_EVAL !== '1') throw Error('Missing exam isolation');
Socket.prototype.connect = () => { throw Error('Direct network access is disabled in evaluations.'); };
process.on('disconnect', () => process.exit(1));
const pending = new Map();
process.on('message', ({id, status, headers, chunk, error}) => {
  const stream = pending.get(id);
  if (!stream) return;
  if (status) stream.open(status, headers);
  else if (chunk) stream.controller.enqueue(chunk);
  else {
    pending.delete(id);
    if (error) stream.fail(Error(error));
    else stream.controller.close();
  }
});

function fetcher(url, {body, headers, signal}) {
  signal.throwIfAborted();
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const stream = {
      open(status, headers) {
        const data = new ReadableStream({start(controller) {stream.controller = controller;}});
        resolve(new Response(data, {status, headers}));
      },
      fail(error) {
        if (stream.controller) stream.controller.error(error);
        else reject(error);
      },
    };
    pending.set(id, stream);
    signal.addEventListener('abort', () => {
      if (pending.delete(id)) {
        stream.fail(signal.reason);
        process.send({id, abort:true});
      }
    }, {once:true});
    process.send({id, url, body, headers});
  });
}

const {runHeadless} = await import('../../dist/src/headless.js');
const cwd = process.cwd();
process.exitCode = await runHeadless(process.argv.slice(2), {
  cwd, env:process.env, resourceOptions:{home:homedir(), boundary:cwd}, signals:process, fetcher,
  stdout:text => process.stdout.write(text), stderr:text => process.stderr.write(text),
});
process.removeAllListeners('disconnect');
process.disconnect();
