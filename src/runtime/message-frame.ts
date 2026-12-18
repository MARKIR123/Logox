import type {Message, RuntimeSnapshot} from './contracts.js';

type Messages = RuntimeSnapshot['messages'];
const frames = new WeakMap<Pick<RuntimeSnapshot, 'messages'>, MessageFrame>();
const lists = new WeakMap<Messages, MessageFrame>();

/** A path-copied 32-way vector. A publication owns its root and only the pages
 * touched in that batch. No snapshot keeps the preceding root alive. */
type Page = (Page | Message)[];
const BITS = 5, MASK = 31;
export class MessageFrame {
  private flat?: Messages;
  private externalIndex?: MessageFrame;
  // New IDs only append within a lineage. An older frame bounds reads by
  // its own length. Sorting and removal start a new lineage.
  private readonly ids: Map<string, number>;
  private readonly activity: Map<string, number[]>;
  private readonly views: Map<string, number[]>;
  private readonly root: Page;
  private readonly shift: number;
  readonly length: number;
  readonly source?: WeakRef<MessageFrame>;
  readonly changed?: readonly number[];
  readonly appended?: readonly number[];

  private readonly external?: Messages;
  constructor(messages: Messages, update?: {previous: MessageFrame; changed: number[]; appended?: number[] | undefined} | 'external') {
    const {previous, changed, appended} = update === 'external' ? {} : update ?? {};
    this.length = messages.length;
    this.ids = previous?.ids ?? new Map();
    this.activity = previous?.activity ?? new Map();
    this.views = previous?.views ?? new Map();
    if (update === 'external') {
      this.external = messages;
      this.root = [];
      this.shift = 0;
      this.flat = messages;
      return;
    }
    const append = (map: Map<string, number[]>, key: string, i: number) => {
      const list = map.get(key);
      if (list) list.push(i);
      else map.set(key, [i]);
    };
    let shift = previous?.shift ?? 0;
    let root = previous?.root.slice() ?? [];
    while (this.length > 2 ** (shift + BITS)) {root = [root]; shift += BITS;}
    this.root = root;
    this.shift = shift;
    const owned = new Set<Page>();
    const write = (index: number) => {
      if (index >= (previous?.length ?? 0)) {
        const m = messages[index]!;
        this.ids.set(m.id, index);
        if (m.activityId) append(this.activity, m.activityId, index);
        append(this.views, m.sessionId, index);
        append(this.views, m.sessionId + '\0' + m.ownerId, index);
      }
      let page = root;
      for (let bits = shift; bits; bits -= BITS) {
        const slot = (index >>> bits) & MASK;
        let child = page[slot] as Page | undefined;
        if (!child || !owned.has(child)) {
          child = page[slot] = child?.slice() ?? [];
          owned.add(child);
        }
        page = child;
      }
      page[index & MASK] = messages[index]!;
    };
    if (previous && changed) {
      this.source = new WeakRef(previous);
      this.changed = Object.freeze(changed);
      if (appended) this.appended = Object.freeze(appended);
      for (const index of changed) write(index);
    } else {
      for (let i = 0; i < messages.length; i++) write(i);
    }
  }

  at(index: number): Message | undefined {
    if (index < 0) index += this.length;
    if (index < 0 || index >= this.length) return;
    if (this.external) return this.external[index];
    let page = this.root;
    for (let bits = this.shift; bits; bits -= BITS) page = page[(index >>> bits) & MASK] as Page;
    return page[index & MASK] as Message;
  }

  private indexed(): MessageFrame {
    return this.external ? this.externalIndex ??= new MessageFrame(this.external) : this;
  }

  byId(id: string): Message | undefined {
    const index = this.indexed().ids.get(id);
    return index === undefined ? undefined : this.at(index);
  }

  private read(positions: number[]) {
    let length = positions.length;
    if (length && positions[length - 1]! >= this.length) {
      let low = 0;
      while (low < length) {
        const mid = (low + length) >>> 1;
        if (positions[mid]! < this.length) low = mid + 1;
        else length = mid;
      }
    }
    return {length, list: () => Array.from({length}, (_, i) => this.at(positions[i]!)!)};
  }

  forActivities(ids: ReadonlySet<string>): Message[] {
    const positions = [...ids].flatMap(id => this.indexed().activity.get(id) ?? []).sort((a, b) => a - b);
    return this.read(positions).list();
  }

  forActivity(id: string) {return this.read(this.indexed().activity.get(id) ?? []).list();}
  visible(sessionId: string, ownerId?: string) {
    return this.read(this.indexed().views.get(ownerId === undefined ? sessionId : sessionId + '\0' + ownerId) ?? []);
  }

  findLast(test: (message: Message) => boolean): Message | undefined {
    for (let i = this.length - 1; i >= 0; i--) {
      const message = this.at(i)!;
      if (test(message)) return message;
    }
    return undefined;
  }

  *[Symbol.iterator](): IterableIterator<Message> {
    for (let i = 0; i < this.length; i++) yield this.at(i)!;
  }

  slice(start = 0): Message[] {
    const result: Message[] = [];
    for (let i = start; i < this.length; i++) result.push(this.at(i)!);
    return result;
  }

  /** Only callers explicitly consuming the whole array pay for flattening.
   * Keep native frozen arrays for serialization, structuredClone and tools. */
  get messages(): Messages {
    if (!this.flat) {
      this.flat = Object.freeze(this.slice());
      lists.set(this.flat, this);
    }
    return this.flat;
  }
  get materialized() {return this.flat !== undefined;}

  publish(fields: Omit<RuntimeSnapshot, 'messages'>): RuntimeSnapshot {
    const frame = this;
    const snapshot = Object.freeze({...fields, get messages() {return frame.messages;}});
    frames.set(snapshot, this);
    return snapshot;
  }
}

export function messageFrame(snapshot: Pick<RuntimeSnapshot, 'messages'>): MessageFrame {
  let frame = frames.get(snapshot);
  if (!frame) {
    // Imported snapshots already have a flat representation. Borrow it,
    // building reverse indexes only for readers that need them.
    frame = new MessageFrame(snapshot.messages, 'external');
    frames.set(snapshot, frame);
  }
  return frame;
}

export function appendedMessageIndices(before: Messages, after: Messages): readonly number[] | undefined {
  const frame = lists.get(after);
  const prior = lists.get(before);
  return prior && frame?.source?.deref() === prior ? frame.appended : undefined;
}

/** A skipped publication is safe only while its exact ancestry is available. */
export function changedIndices(before: MessageFrame, after: MessageFrame): readonly number[] | undefined {
  if (before === after) return [];
  if (after.source?.deref() === before) return after.changed;
  const indices = new Set<number>();
  let cursor: MessageFrame | undefined = after;
  for (let n = 0; cursor?.changed && n < 64; n++) {
    for (const i of cursor.changed) indices.add(i);
    cursor = cursor.source?.deref();
    if (cursor === before) return [...indices].sort((a, b) => a - b);
  }
  return undefined;
}
