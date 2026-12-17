import type {ReactNode} from 'react';
import type {Answer, Interaction, Message} from '../runtime/contracts.js';
import type {ToolCall} from '../runtime/messages.js';
import type {ToolResult} from './types.js';
import {type QuestionDraft} from '../tui/interactions/choice-style.js';
import type {createBuilder, insetFrame} from '../tui/timeline/scene.js';
import type {ActorActivityContext} from './orchestration/ActorTool/UI.js';
import type {SendPairing} from './coordination/SendMessageTool/pairing.js';

export type ToolFrame = Parameters<typeof insetFrame>[0];
export interface ToolRenderContext {
  cwd?: string | undefined;
  builder: ReturnType<typeof createBuilder>;
  message: Message;
  call?: ToolCall;
  result?: ToolResult;
  frame?: ToolFrame;
  open: boolean;
  /** This native header replaces a folded control and must still be able to close it. */
  ownsFold?: boolean;
  /** Fold state of ids the tool owns inside its card (for example swarm jobs). */
  isOpen?: (id: string) => boolean;
  renderApproval?(callId: string, frame: ToolFrame): void;
  accent: string;
  /** The symbol of the actor that owns the call (a fork row of the Automa card wears it with `⑂`). */
  ownerSymbol?: string;
  /** Run state of the call's `■ Stop` control (stoppable running tools only). */
  stop?: {readonly disabled: boolean; readonly focused: boolean; readonly hovered: boolean};
  /** SendMessage only: the question this message answers and the reply that closed it, from the whole session. */
  pairing?: SendPairing;
}
export interface ToolInteractionState {
  request: Interaction;
  draft: QuestionDraft;
  answers: Readonly<Record<string, Answer>>;
}
export interface ToolInteractionContext extends ToolInteractionState {
  builder: ReturnType<typeof createBuilder>;
  frame?: ToolFrame;
  open: boolean;
  accent: string;
}
export type ToolInteractionAction =
  | {kind: 'submit' | 'defer' | 'back'}
  | {kind: 'select'; index: number}
  | {kind: 'move'; delta: number}
  | {kind: 'text'; text: string}
  /** Go straight to question `index` (the tab bar); `index` equal to the question count opens the review page. */
  | {kind: 'jump'; index: number};
export interface ToolInteractionTransition {
  draft: QuestionDraft;
  answers: Record<string, Answer>;
  complete?: boolean;
  deferred?: boolean;
}
export interface ToolInteractionAdapter {
  describe(context: ToolInteractionState): {editing: boolean; hint: string};
  render(context: ToolInteractionContext): void;
  renderInline?(context: {request: Interaction; draft: QuestionDraft; focused: boolean}): ReactNode;
  reduce(context: ToolInteractionState, action: ToolInteractionAction): ToolInteractionTransition;
}
export interface ToolUI {
  readonly visibility: 'visible' | 'hidden';
  /** A visible tool may decline particular calls (the Plan tool draws only its `create` and `abandon`); a failed call still draws its one quiet row. */
  drawn?(message: Message): boolean;
  /** Live state beyond the message that its rows depend on (the plan a Plan card shows); it changes exactly when the rows would. Never set for a stable card. */
  layoutKey?(message: Message): string | undefined;
  title(call: ToolCall): string;
  /** The runtime's fallback stage label for the activity line between tool calls (`Reading src/a.ts`). Display only: never written to the timeline, the ledger or any model-facing text. */
  stageLabel?(call: ToolCall, cwd?: string): string | undefined;
  render?(context: ToolRenderContext): void;
  renderActivity?(context: ActorActivityContext): void;
  readonly interaction?: ToolInteractionAdapter;
}
