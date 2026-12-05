import {appendFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {monitorEventLoopDelay, performance} from 'node:perf_hooks';

interface MetricBucket {
  count: number;
  sumMs: number;
  maxMs: number;
  samples: number[];
}

interface StreamBucket {
  chunks: number;
  chars: number;
  storeSumMs: number;
  storeMaxMs: number;
  gapMaxMs: number;
  lastChunkAt: number;
}

const MAX_SAMPLES = 256;
const STALL_MS = 50;
const SUMMARY_INTERVAL_MS = 1000;

function readEnabled(): boolean {
  const value = process.env['LOGOX_PERF'];
  return Boolean(value) && value !== '0' && value !== 'false';
}

/** Path for opt-in performance diagnostics (`LOGOX_PERF=1`), under the OS temp dir by default. */
export function perfLogPath(): string {
  return process.env['LOGOX_PERF_FILE']?.trim() || join(tmpdir(), 'logox-perf.log');
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (!sorted.length) return 0;
  return +sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))]!.toFixed(2);
}

class PerfRecorder {
  private enabled = readEnabled();
  private loop: ReturnType<typeof monitorEventLoopDelay> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private monitors = 0;
  private readonly renders = new Map<string, MetricBucket>();
  private readonly streams = new Map<string, StreamBucket>();
  private readonly pendingLines: string[] = [];

  get active(): boolean {
    return this.enabled;
  }

  /** Re-reads `LOGOX_PERF` (or overrides in tests) and resets buffered buckets. */
  configure(enabled?: boolean): void {
    const next = enabled ?? readEnabled();
    if (!next && this.enabled) this.flush();
    this.enabled = next;
    if (!next) this.stopLoop();
  }

  /** Starts event-loop delay monitoring and periodic summary flushes while a UI session is live. */
  acquireMonitor(): () => void {
    if (!this.enabled) return () => {};
    this.monitors++;
    if (!this.loop) {
      this.loop = monitorEventLoopDelay({resolution: 10});
      this.loop.enable();
    }
    if (!this.timer) {
      this.timer = setInterval(() => this.flush(), SUMMARY_INTERVAL_MS);
      this.timer.unref?.();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.monitors = Math.max(0, this.monitors - 1);
      if (this.monitors === 0) {
        this.flush();
        this.stopLoop();
      }
    };
  }

  private stopLoop(): void {
    if (this.timer) {clearInterval(this.timer); this.timer = undefined;}
    if (this.loop) {this.loop.disable(); this.loop = undefined;}
  }

  recordRender(name: string, ms: number, detail?: Record<string, number | string | boolean>): void {
    if (!this.enabled) return;
    let bucket = this.renders.get(name);
    if (!bucket) {bucket = {count: 0, sumMs: 0, maxMs: 0, samples: []}; this.renders.set(name, bucket);}
    bucket.count++;
    bucket.sumMs += ms;
    if (ms > bucket.maxMs) bucket.maxMs = ms;
    if (bucket.samples.length < MAX_SAMPLES) bucket.samples.push(ms);
    if (ms >= STALL_MS) {
      this.pendingLines.push(JSON.stringify({
        ts: new Date().toISOString(),
        kind: 'stall',
        name,
        ms: +ms.toFixed(2),
        ...(detail ? {detail} : {}),
      }));
    }
  }

  recordStreamChunk(streamId: string, storeMs: number, chars: number, now = performance.now()): void {
    if (!this.enabled) return;
    let bucket = this.streams.get(streamId);
    if (!bucket) {
      bucket = {chunks: 0, chars: 0, storeSumMs: 0, storeMaxMs: 0, gapMaxMs: 0, lastChunkAt: now};
      this.streams.set(streamId, bucket);
    } else {
      const gap = now - bucket.lastChunkAt;
      if (gap > bucket.gapMaxMs) bucket.gapMaxMs = gap;
      bucket.lastChunkAt = now;
    }
    bucket.chunks++;
    bucket.chars += chars;
    bucket.storeSumMs += storeMs;
    if (storeMs > bucket.storeMaxMs) bucket.storeMaxMs = storeMs;
  }

  /** Flushes accumulated summaries and stall events to the perf log file in one write. */
  flush(): void {
    if (!this.enabled) return;
    const hasLoop = Boolean(this.loop && this.loop.count > 0);
    if (!hasLoop && !this.renders.size && !this.streams.size && !this.pendingLines.length) return;
    const lines = this.pendingLines.splice(0, this.pendingLines.length);
    const renders: Record<string, {count: number; sumMs: number; p95Ms: number; maxMs: number}> = {};
    for (const [name, bucket] of this.renders) {
      const sorted = [...bucket.samples].sort((a, b) => a - b);
      renders[name] = {
        count: bucket.count,
        sumMs: +bucket.sumMs.toFixed(2),
        p95Ms: percentile(sorted, 0.95),
        maxMs: +bucket.maxMs.toFixed(2),
      };
    }
    this.renders.clear();
    const streams: Record<string, {chunks: number; chars: number; storeSumMs: number; storeMaxMs: number; gapMaxMs: number}> = {};
    for (const [id, bucket] of this.streams) {
      streams[id] = {
        chunks: bucket.chunks,
        chars: bucket.chars,
        storeSumMs: +bucket.storeSumMs.toFixed(2),
        storeMaxMs: +bucket.storeMaxMs.toFixed(2),
        gapMaxMs: +bucket.gapMaxMs.toFixed(2),
      };
    }
    this.streams.clear();
    const loop = this.loop && this.loop.count > 0 ? {
      count: this.loop.count,
      meanMs: +(this.loop.mean / 1e6).toFixed(2),
      p95Ms: +(this.loop.percentile(95) / 1e6).toFixed(2),
      p99Ms: +(this.loop.percentile(99) / 1e6).toFixed(2),
      maxMs: +(this.loop.max / 1e6).toFixed(2),
    } : undefined;
    if (this.loop) this.loop.reset();
    if (loop || Object.keys(renders).length || Object.keys(streams).length) {
      lines.push(JSON.stringify({
        ts: new Date().toISOString(),
        kind: 'summary',
        ...(loop ? {loop} : {}),
        ...(Object.keys(renders).length ? {renders} : {}),
        ...(Object.keys(streams).length ? {streams} : {}),
      }));
    }
    if (!lines.length) return;
    try {
      appendFileSync(perfLogPath(), lines.join('\n') + '\n');
    } catch {
      /* diagnostics only */
    }
  }
}

export const perf = new PerfRecorder();
