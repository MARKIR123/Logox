import {clipEllipsis, displayWidth} from './text.js';

const suffix = ' — Logox';

/** OSC 0 bypasses the screen compositor, like the OSC 52 clipboard channel. */
export function setTerminalTitle(title: string, stdout: NodeJS.WritableStream & {isTTY?: boolean},
  plane: {writeRaw(text: string): void} | null) {
  if (!stdout.isTTY) return;
  const label = clipEllipsis(title, 64 - displayWidth(suffix));
  const temporary = !label || label === 'New session' || /^Temporary session · [\da-f]{8}$/i.test(label);
  const payload = '\x1b]0;' + (temporary ? 'Logox' : label + suffix) + '\x07';
  if (plane) plane.writeRaw(payload);
  else stdout.write(payload);
}
