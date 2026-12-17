import {useEffect, useMemo, useState} from 'react';
import {PassThrough} from 'node:stream';
import {useApp} from 'ink';
import {CommandSurfaces} from '../src/commands/surfaces.js';
import {App} from '../src/tui/app.js';
import {caseName, createUiCase, hint, type CaseName} from './ui-cases.js';

export class CaseInput extends PassThrough {
  isTTY = true;
  isRaw = false;
  setRawMode(value: boolean) {this.isRaw = value; return this;}
  ref() {return this;}
  unref() {return this;}
}

/** Navigation uses the normal composer, leaving terminal input, shortcuts
 * and approval focus to App. Remount on reset to drop every local fold. */
export function CaseApp({initial, picture}: {initial: CaseName; picture: string}) {
  const {exit} = useApp();
  const [scene, setScene] = useState(() => createUiCase(initial, picture));
  const surfaces = useMemo(() => new CommandSurfaces(() => {}), [scene]);
  useEffect(() => () => scene.store.interactions.close(), [scene]);
  return <App projectRoot={process.cwd()} key={scene.sessionId} stage store={scene.store} sessionId={scene.sessionId} savedView={scene.savedView} surfaces={surfaces}
    onCancel={scene.cancel} onClose={async () => scene.store.interactions.close()}
    onSubmit={async text => {
      const command = text.trim().toLowerCase();
      if (command === 'q' || command === 'quit') {exit(); return;}
      const next = command === 'r' || command === 'reset' ? scene.name : caseName(command);
      if (!next) throw Error(hint);
      // Let the outgoing composer finish its post-submit anchor reset before
      // the new App takes ownership of the same terminal plane.
      setImmediate(() => setScene(createUiCase(next, picture)));
    }}/>;
}
