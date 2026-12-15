import {existsSync} from 'node:fs';

if (!existsSync('dist/src/build-id') || !existsSync('dist/tests/ui-cases-terminal.js')) {
  console.error('UI cases need a complete build. Run npm run ui:cases:build to build and open them.');
  process.exitCode = 1;
} else await import('../dist/tests/ui-cases-terminal.js');
