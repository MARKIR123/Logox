import type {EvalEstimateV1, EvalRunnerControlV1, EvalRunOptionsV1} from '../runtime/workbench-contracts.js';

export type EvalRunnerFactory = (changed: (jobId: string) => void) => EvalRunnerControlV1;
export interface EvalConfirmation extends Pick<EvalRunOptionsV1, 'provider' | 'model' | 'tier' | 'includePrograms'> {
  readonly estimate: EvalEstimateV1;
  readonly ready: EvalProgress;
  confirm(): Promise<void>;
}
export interface EvalProgress {
  readonly state: 'idle' | 'busy' | 'running';
  readonly message?: string;
  readonly warning?: boolean;
}
export interface WorkbenchEvalActions {
  subscribe(listener: () => void): () => void;
  snapshot(): EvalProgress;
  estimate(tier: EvalRunOptionsV1['tier']): Promise<EvalConfirmation | undefined>;
  cancel(): Promise<void>;
  replay(runId: string): Promise<void>;
}

/** One runner per user service set. A review belongs to the requesting page, a started job survives navigation. */
export class WorkbenchEvals {
  private readonly runner: EvalRunnerControlV1;
  private readonly listeners = new Set<() => void>();
  private readonly reports = new Set<() => Promise<void>>();
  private progress: EvalProgress = {state: 'idle'};
  private job: string | undefined;
  private cancelling = false;
  private pending: Promise<void> | undefined;
  private closed = false;

  constructor(factory: EvalRunnerFactory) {
    this.runner = factory(id => {void this.update(id);});
  }

  onReports(refresh: () => Promise<void>) {
    this.reports.add(refresh);
    return () => this.reports.delete(refresh);
  }

  private publish(progress: EvalProgress) {
    this.progress = progress;
    for (const listener of this.listeners) listener();
  }

  private async refresh() {
    await Promise.all([...this.reports].map(read => read()));
  }

  private async update(id: string) {
    if (this.closed || this.job !== id) return;
    try {
      const status = await this.runner.status(id);
      if (this.closed || this.job !== id) return;
      if (status.state === 'running') {
        if (!this.cancelling) this.publish({state: 'running', message: status.progressText || 'Running evaluation…'});
        return;
      }
      this.job = undefined;
      if (status.state === 'completed') {
        await this.refresh();
        this.publish({state: 'idle', message: 'Evaluation complete.'});
      } else if (status.state === 'cancelled') this.publish({state: 'idle', message: 'Evaluation cancelled.'});
      else this.fail(status.error ?? 'Evaluation failed.');
    } catch (error) {this.fail(error);}
  }

  private fail(error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    const message = /estimate changed/i.test(reason) ? 'Estimate changed. Re-estimate and confirm again.' :
      reason.split(/\r?\n/)[0]?.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 180) || 'Evaluation failed.';
    this.publish({state: this.job ? 'running' : 'idle', message, warning: true});
  }

  private run(message: string, work: () => Promise<void>) {
    if (this.closed || this.progress.state !== 'idle') return Promise.resolve();
    this.publish({state: 'busy', message});
    return this.pending = work().catch(error => this.fail(error));
  }

  actions(options: (tier: EvalRunOptionsV1['tier']) => Promise<EvalRunOptionsV1>): WorkbenchEvalActions {
    return {
      subscribe: listener => {this.listeners.add(listener); return () => this.listeners.delete(listener);},
      snapshot: () => this.progress,
      estimate: async tier => {
        let review: EvalConfirmation | undefined;
        await this.run('Estimating…', async () => {
          const input = await options(tier);
          const estimate = await this.runner.estimate(input);
          const ready: EvalProgress = {state: 'idle'};
          const {provider, model, includePrograms} = input;
          review = {tier, provider, model, includePrograms, estimate, ready, confirm: async () => {
            // The exact review is single-use, even when a start fails or another session acts first.
            if (this.progress !== ready) return;
            await this.run('Checking estimate…', async () => {
              const {jobId} = await this.runner.start(input, estimate.estimateFingerprint);
              this.job = jobId;
              await this.update(jobId);
            });
          }};
          this.publish(ready);
        });
        return review;
      },
      cancel: async () => {
        const id = this.job;
        if (!id || this.closed || this.progress.state !== 'running') return;
        this.cancelling = true;
        this.publish({state: 'busy', message: 'Cancelling…'});
        this.pending = this.runner.cancel(id).finally(() => {this.cancelling = false;})
          .then(() => this.update(id)).catch(error => this.fail(error));
        await this.pending;
      },
      replay: runId => this.run('Verifying offline…', async () => {
        const result = await this.runner.replay(runId);
        await this.refresh();
        this.publish({state: 'idle', message: result.ok ? 'Replay verified.' : 'Replay failed.', warning: !result.ok});
      }),
    };
  }

  async close() {
    this.closed = true;
    // start may still be revalidating the fingerprint and have no child ID yet.
    await this.pending;
    if (this.job) await this.runner.cancel(this.job);
  }
}
