// Synchronous ESM/CJS module hook (Node >= 22.15) to count and time every loaded module.
// Prints a single JSON summary line prefixed with "__IMPORT_AUDIT__:" on process exit.
import {registerHooks} from 'node:module';
import {performance} from 'node:perf_hooks';

if (process.env.LOGOX_IMPORT_AUDIT_ACTIVE === '1' && typeof registerHooks === 'function') {
  const loaded = [];
  const start = performance.now();
  registerHooks({
    load(url, context, nextLoad) {
      const t0 = performance.now();
      const result = nextLoad(url, context);
      const dt = performance.now() - t0;
      const bytes = result?.source
        ? (typeof result.source === 'string' ? Buffer.byteLength(result.source) : result.source.byteLength ?? 0)
        : 0;
      loaded.push({url, loadMs: dt, bytes});
      return result;
    },
  });
  process.on('exit', () => {
    const totalMs = performance.now() - start;
    const dist = loaded.filter(m => m.url.includes('/dist/src/'));
    const nodeMods = loaded.filter(m => m.url.includes('/node_modules/'));
    const builtin = loaded.filter(m => m.url.startsWith('node:'));
    const topSlow = [...loaded].sort((a, b) => b.loadMs - a.loadMs).slice(0, 25).map(m => ({
      module: m.url.replace(/^file:\/\/\/.*?\/(dist|node_modules)\//, '$1/'),
      loadMs: +m.loadMs.toFixed(2),
      bytes: m.bytes,
    }));
    // Also group node_modules by package name
    const byPkg = new Map();
    for (const m of nodeMods) {
      const match = /\/node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(m.url);
      const pkg = match ? match[1] : 'unknown';
      const cur = byPkg.get(pkg) ?? {files: 0, loadMs: 0, bytes: 0};
      cur.files++;
      cur.loadMs += m.loadMs;
      cur.bytes += m.bytes;
      byPkg.set(pkg, cur);
    }
    const topPackages = [...byPkg.entries()]
      .map(([pkg, s]) => ({pkg, files: s.files, loadMs: +s.loadMs.toFixed(2), kb: +(s.bytes / 1024).toFixed(1)}))
      .sort((a, b) => b.loadMs - a.loadMs)
      .slice(0, 20);
    const totalBytes = loaded.reduce((s, m) => s + m.bytes, 0);
    const distBytes = dist.reduce((s, m) => s + m.bytes, 0);
    process.stdout.write('\n__IMPORT_AUDIT__:' + JSON.stringify({
      totalMs: +totalMs.toFixed(2),
      totalModules: loaded.length,
      distModules: dist.length,
      nodeModules: nodeMods.length,
      builtinModules: builtin.length,
      totalBytes,
      distBytes,
      topPackages,
      topSlow,
    }) + '\n');
  });
}
