import type {Provider} from '../runtime/messages.js';
import type {ToolModel} from '../tools/tool-models.js';

export interface ApprovalModelDeps {
  /** The `approval` binding of `~/.logox/tool-models.json`, read at each review. */
  binding(): ToolModel | undefined;
  /** The session's own approval model (today's behaviour); `model` is the usage identity string. */
  session(): {provider: Provider; model: string};
  /** Whether the provider is set up (configured, custom or keyed by environment). */
  providerKnown(provider: string): boolean;
  /** Whether the model pool lists the model (true when it lists nothing for that provider). */
  modelKnown(provider: string, model: string): boolean;
  /** Builds the bound model's provider with thinking off; throws when it cannot be set up. */
  build(provider: string, model: string): Provider;
  /** Receives the one-per-session notice. */
  notify(text: string): void;
}

/** The approval model: the `approval` binding when usable, else the session model (one notice per session when a binding is unusable). */
export function createApprovalModel(deps: ApprovalModelDeps) {
  let warned = false;
  const usable = (bound: ToolModel) => deps.providerKnown(bound.provider) && deps.modelKnown(bound.provider, bound.model);
  return {
    review: (): {provider: Provider; model: string} => {
      const bound = deps.binding();
      if (bound) {
        try {
          if (usable(bound)) return {provider: deps.build(bound.provider, bound.model), model: JSON.stringify([bound.provider, bound.model])};
        } catch {}
        if (!warned) {warned = true; deps.notify('[Approval] ' + bound.provider + '/' + bound.model + ' unavailable; using the session model.');}
      }
      return deps.session();
    },
    /** `<provider>/<model>` of a usable bound model, else `session model`; never builds a provider or warns. */
    label: (): string => {
      const bound = deps.binding();
      return bound && usable(bound) ? bound.provider + '/' + bound.model : 'session model';
    },
  };
}
