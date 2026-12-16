import {fork} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {presets} from '../../dist/src/config/config.js';

export function providerEndpoint(options) {
  const preset = Object.hasOwn(presets, options.provider) && presets[options.provider];
  if (preset?.account) throw Error('Evaluation requires an API endpoint.');
  const endpoint = options.endpoint ?? preset?.base_url;
  if (!endpoint) throw Error('Specify an endpoint for this provider.');
  const url = new URL(endpoint);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw Error('Expected an HTTP(S) endpoint without credentials, query or fragment.');
  }
  return endpoint.replace(/\/$/, '');
}

export function examEnvironment(home, options) {
  if (options.contextWindow !== undefined && (!Number.isSafeInteger(options.contextWindow) || options.contextWindow < 256)) {
    throw Error('Invalid --context-window. Specify the deployed window in tokens.');
  }
  return {
    ...(options.contextWindow ? {LOGOX__PROVIDER__CONTEXT_WINDOW:String(options.contextWindow)} : {}),
    ...(process.platform === 'win32' ? {SystemRoot:process.env.SystemRoot} : {}),
    HOME:home, USERPROFILE:home, APPDATA:join(home,'roaming'), LOCALAPPDATA:join(home,'local'),
    TMP:home, TEMP:home, TMPDIR:home, LOGOX_EVAL:'1', LOGOX__TOOLS__SCRIPT:'true',
    LOGOX__MCP__PLAYWRIGHT:'false', LOGOX__HOOKS__ENABLED:'false', LOGOX__KERNEL__CACHE_KEEPALIVE:'false',
    LOGOX__PROVIDER__THINKING_EFFORT:options.reasoningEffort ?? 'auto',
    LOGOX__PROVIDER__API_KEY_ENV:'EXAM_PLACEHOLDER', EXAM_PLACEHOLDER:'isolated',
  };
}

// Only this parent can authorize an outbound request. Keep the real URL in the CLI for model routing.
async function forward(request, endpoint, key, signal, send) {
  const {id, url, headers, body} = request;
  if (!['/messages','/responses','/chat/completions'].some(path => url === endpoint + path)) {
    throw Error('Unexpected provider route');
  }
  delete headers.authorization;
  delete headers['x-api-key'];
  if (key) {
    if (url.endsWith('/messages')) headers['x-api-key'] = key;
    else headers.authorization = 'Bearer ' + key;
  }
  const response = await fetch(url, {method:'POST', headers, body, signal, redirect:'error'});
  send({id, status:response.status, headers:{'content-type':response.headers.get('content-type') ?? ''}});
  if (response.body) for await (const chunk of response.body) send({id, chunk});
  send({id});
}

export async function runExam({home, cwd, prompt, options}) {
  const endpoint = providerEndpoint(options);
  const preset = presets[options.provider];
  const key = preset?.api_key_env && preset.base_url === endpoint
    ? process.env[preset.api_key_env] : process.env.LOGOX_EVAL_API_KEY;
  if (preset?.api_key_env && !key && !['localhost','127.0.0.1','[::1]'].includes(new URL(endpoint).hostname)) {
    throw Error('Set the provider API key, or LOGOX_EVAL_API_KEY for a custom endpoint.');
  }
  const base = fileURLToPath(new URL('../../', import.meta.url)), root = dirname(cwd);
  const entry = fileURLToPath(new URL('./exam.mjs', import.meta.url));
  const child = fork(entry, ['-p', prompt, '--output','json','--permission-mode','auto',
    '--session','growth-eval-' + randomUUID(), '--provider',options.provider, '--model',options.model, '--base-url',endpoint], {
    cwd, env:examEnvironment(home, options), silent:true, windowsHide:true, serialization:'advanced',
    execArgv:['--permission','--allow-worker','--allow-fs-write=' + root,
      ...[root,entry,join(base,'dist','src'),join(base,'node_modules'),join(base,'package.json')]
        .map(path => '--allow-fs-read=' + path)],
  });
  const requests = new Map();
  const send = message => {if (child.connected) child.send(message, () => {});};
  child.on('message', request => {
    const {id} = request;
    if (request.abort) return requests.get(id)?.abort();
    const controller = new AbortController();
    requests.set(id,controller);
    forward(request,endpoint,key,controller.signal,send)
      .catch(() => send({id, error:'Evaluation provider request failed.'}))
      .finally(() => requests.delete(id));
  });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {stdout += chunk;});
  child.stderr.pipe(process.stderr,{end:false});
  const cancel = () => {
    for (const controller of requests.values()) controller.abort();
    child.kill('SIGKILL');
  };
  options.signal?.addEventListener('abort',cancel,{once:true});
  try {
    const [code] = await once(child,'close');
    if (code !== 0) throw Error('Headless run exited with code ' + code + '. No valid score.');
    return JSON.parse(stdout);
  } finally {
    options.signal?.removeEventListener('abort',cancel);
    for (const controller of requests.values()) controller.abort();
  }
}
