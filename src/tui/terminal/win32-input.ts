// Windows win32-input-mode (ConPTY, DECSET 9001): the only key encoding Windows Terminal and conhost give that keeps Shift and Ctrl on
// Enter (kitty and modifyOtherKeys never attach them there, microsoft/terminal#530). In this mode every key arrives as one INPUT_RECORD,
// `CSI Vk;Sc;Uc;Kd;Cs;Rc _`; `Win32InputTranslator` turns each record back into the VT bytes Ink already parses, and spells Enter with
// modifiers as a kitty `CSI 13;<mods> u` (Ink parses it as `return` with `shift`/`ctrl`). Everything that is not a record (mouse, focus and
// probe replies, a VT bracketed paste) passes through untouched, and records that spell such a sequence character by character are
// reassembled into it. Field semantics and the edge cases (AltGr, surrogate pairs, Alt+numpad, VK_PACKET) follow dsh-tui's
// `ink/parse-keypress.js` (MIT, https://github.com/ccch1mneyyy/dsh-TUI).

export const WIN32_INPUT_MODE_ON = '\x1b[?9001h';
export const WIN32_INPUT_MODE_OFF = '\x1b[?9001l';

/**
 * Whether to drive the keyboard through win32-input-mode: native Windows only (never WSL), not inside a nested Vim/Neovim terminal or an
 * embedded xterm.js host (`TERM_PROGRAM=vscode` with an engine version >= 5), and not when `LOGOX_WIN32_INPUT_MODE=0`.
 */
export function win32InputModeWanted(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
  if (platform !== 'win32' || env['LOGOX_WIN32_INPUT_MODE'] === '0' || env['NVIM'] || env['VIM_TERMINAL']) return false;
  const major = Number.parseInt(env['TERM_PROGRAM_VERSION'] ?? '', 10);
  return !(env['TERM_PROGRAM'] === 'vscode' && major >= 5);
}

const RECORD = /\x1b\[(\d*);(\d*);(\d*);([01]);?(\d*);?(\d*)_/g;
/** A record (or anything else that starts with ESC [ and digits) cut off at the end of a read; held until the next read completes it. */
const PARTIAL = /\x1b(?:\[[\d;]*)?$/;
const MAX_HOLD = 64;
const CS_ALT = 0x01 | 0x02, CS_CTRL = 0x04 | 0x08, CS_SHIFT = 0x10;
const VK_PACKET = 231;
const ARROWS: Record<number, string> = {33: '5~', 34: '6~', 35: 'F', 36: 'H', 37: 'D', 38: 'A', 39: 'C', 40: 'B', 45: '2~', 46: '3~'};
const FUNCTION_KEYS: Record<number, string> = {112: 'P', 113: 'Q', 114: 'R', 115: 'S', 116: '15~', 117: '17~', 118: '18~', 119: '19~', 120: '20~', 121: '21~', 122: '23~', 123: '24~'};

const printable = (uc: number) => uc > 0x20 && !(uc >= 0x7f && uc <= 0x9f);
/** CSI for a navigation or function key, with the xterm modifier parameter when one is held. */
function csiKey(code: string, mods: number, ss3 = false): string {
  const tilde = code.endsWith('~');
  if (mods === 1) return (ss3 ? '\x1bO' : '\x1b[') + code;
  return tilde ? '\x1b[' + code.slice(0, -1) + ';' + mods + '~' : '\x1b[1;' + mods + code;
}

export class Win32InputTranslator {
  private hold = '';
  private high: number | undefined;
  private altHigh: number | undefined;

  get pending(): boolean {return this.hold.length > 0;}
  flushHold(): string {
    const text = this.hold;
    this.hold = '';
    return text;
  }

  /** Translates one read: complete records become VT bytes, other bytes pass through, a record cut at the end waits for the next read. */
  push(chunk: string): string {
    let text = this.flushHold() + chunk;
    const partial = PARTIAL.exec(text);
    if (partial && partial[0].length < MAX_HOLD) {
      this.hold = partial[0];
      text = text.slice(0, partial.index);
    }
    return text.replace(RECORD, (_match, vk: string, _sc: string, uc: string, kd: string, cs: string, rc: string) =>
      this.record(Number(vk || 0), Number(uc || 0), kd === '1', Number(cs || 0), Number(rc || 1)));
  }

  private record(vk: number, uc: number, down: boolean, cs: number, rc: number): string {
    const repeat = Math.max(1, Math.min(rc || 1, 64));
    if (!down) {
      // Alt+numpad Unicode input: the composed character rides on the Alt key-up (two rounds for a surrogate pair).
      if (vk !== 18 || uc === 0) return '';
      if (uc >= 0xd800 && uc <= 0xdbff) {this.altHigh = uc; return '';}
      if (uc >= 0xdc00 && uc <= 0xdfff) {const high = this.altHigh; this.altHigh = undefined; return high === undefined ? '' : String.fromCharCode(high, uc);}
      this.altHigh = undefined;
      return uc === 0x20 || printable(uc) ? String.fromCharCode(uc) : '';
    }
    const high = this.high;
    this.high = undefined;
    if (vk === 16 || vk === 17 || vk === 18) return '';
    const shift = (cs & CS_SHIFT) !== 0, alt = (cs & CS_ALT) !== 0, ctrl = (cs & CS_CTRL) !== 0;
    const mods = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);
    const times = (value: string) => value.repeat(repeat);
    if (uc >= 0xd800 && uc <= 0xdbff) {this.high = uc; return '';}
    if (uc >= 0xdc00 && uc <= 0xdfff) return high === undefined ? '' : String.fromCharCode(high, uc);
    if (uc === 0x20) return times(ctrl ? '\x00' : (alt ? '\x1b ' : ' '));
    if (printable(uc)) {
      const char = String.fromCharCode(uc);
      // AltGr is RightAlt plus a synthesized LeftCtrl with the character in Uc: text, not a binding.
      return times(alt && !ctrl ? '\x1b' + char : char);
    }
    // Synthesized records (conhost: Vk=0) and VK_PACKET (a paste re-encoded as key records) carry their whole payload in Uc.
    if (vk === 0 || vk === VK_PACKET) return uc ? times(String.fromCharCode(uc)) : '';
    switch (vk) {
      case 13: return times(mods === 1 ? '\r' : mods === 3 ? '\x1b\r' : '\x1b[13;' + mods + 'u');
      case 9: return times(mods === 1 ? '\t' : mods === 2 ? '\x1b[Z' : '\x1b[9;' + mods + 'u');
      case 8: return times(ctrl ? '\x08' : alt ? '\x1b\x7f' : '\x7f');
      case 27: return times(alt ? '\x1b\x1b' : '\x1b');
    }
    if (ARROWS[vk]) return times(csiKey(ARROWS[vk]!, mods));
    if (FUNCTION_KEYS[vk]) return times(csiKey(FUNCTION_KEYS[vk]!, mods, vk <= 115));
    // Ctrl combinations collapse Uc to a control code (Ctrl+C is 3); a letter with no code (Ctrl+Shift on some layouts) is recovered from Vk.
    if (ctrl && uc > 0 && uc < 0x20) return times((alt ? '\x1b' : '') + String.fromCharCode(uc));
    if (ctrl && vk >= 65 && vk <= 90) return times((alt ? '\x1b' : '') + String.fromCharCode(vk - 64));
    return '';
  }
}
