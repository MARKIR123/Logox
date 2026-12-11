/**
 * Mount a scripted promo scene in the real TUI for screen recording.
 *   npm run build && node dist/tests/promo/record.js <team|recruit> [--manual] [--speed 1] [--keep]
 * The scene prompt is submitted by itself three seconds after start; --manual leaves it to you (type or paste it on camera).
 * Every run uses a fresh sandbox project and home, so nothing touches your own projects or ~/.logox (only config.toml is copied, for your theme).
 */
import {createElement} from 'react';
import {rm} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {applyTheme} from '../../src/tui/appearance/theme.js';
import {renderTerminal} from '../../src/tui/terminal/terminal.js';
import {ApplicationStage} from '../../src/tui/application.js';
import {sandbox, sceneApplication, sceneConfig, SCENE_PROMPTS, SCENES, type SceneName} from './script.js';

const {values, positionals} = parseArgs({allowPositionals: true, options: {manual: {type: 'boolean'}, speed: {type: 'string'}, keep: {type: 'boolean'}}});
const scene = positionals[0] as SceneName | undefined;
if (!scene || !SCENES.includes(scene)) {
  process.stderr.write(`Usage: node dist/tests/promo/record.js <${SCENES.join('|')}> [--manual] [--speed 1] [--keep]\n`);
  process.exit(2);
}
const speed = Number(values.speed ?? 1);
const box = await sandbox(scene, {copyUserConfig: true});
const application = await sceneApplication(box, {speed: Number.isFinite(speed) && speed >= 0 ? speed : 1});
applyTheme((await sceneConfig(box)).theme);
process.stderr.write(`Scene "${scene}". Prompt:\n  ${SCENE_PROMPTS[scene]}\n`);
const instance = renderTerminal(createElement(ApplicationStage, {application}), {alternateScreen: true, incrementalRendering: true, maxFps: 60, exitOnCtrlC: false});
if (!values.manual) setTimeout(() => {void application.submit(SCENE_PROMPTS[scene]);}, 3000);
try {await instance.waitUntilExit();}
finally {
  await application.close();
  if (!values.keep) await rm(box.root, {recursive: true, force: true});
  else process.stderr.write(`Sandbox kept: ${box.root}\n`);
}
