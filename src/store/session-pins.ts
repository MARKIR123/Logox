import {join} from 'node:path';
import {z} from 'zod';
import {StateFile} from '../config/model-preferences.js';

const schema = z.strictObject({version: z.literal(1), ids: z.array(z.string().min(1))});

/** Project-local preferences, separate from session ledgers and the checkout. */
export class SessionPins {
  private readonly file: StateFile<z.infer<typeof schema>>;
  constructor(projectDataDir: string) {
    this.file = new StateFile(join(projectDataDir, 'state', 'session-pins.json'), schema);
  }
  async read() {
    return new Set((await this.file.read())?.ids);
  }
  async set(id: string, pinned: boolean) {
    await this.file.update(previous => {
      const ids = new Set(previous?.ids);
      if (pinned) ids.add(id);
      else ids.delete(id);
      return {version: 1, ids: [...ids]};
    });
  }
}
