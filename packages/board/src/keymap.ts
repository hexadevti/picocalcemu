/**
 * PicoCalc keyboard matrix, ported from clockworkpi/PicoCalc Code/picocalc_keyboard/keyboard.ino.
 *
 * Every physical key has a stable id (used by the UI skin and the PC-keyboard mapping).
 * The south bridge scans these exactly like the STM32 firmware does.
 */

export const KEY = {
  BACKSPACE: 0x08,
  TAB: 0x09,
  ENTER: 0x0a,
  MOD_ALT: 0xa1,
  MOD_SHL: 0xa2,
  MOD_SHR: 0xa3,
  MOD_SYM: 0xa4,
  MOD_CTRL: 0xa5,
  ESC: 0xb1,
  LEFT: 0xb4,
  UP: 0xb5,
  DOWN: 0xb6,
  RIGHT: 0xb7,
  BREAK: 0xd0,
  INSERT: 0xd1,
  HOME: 0xd2,
  DEL: 0xd4,
  END: 0xd5,
  PAGE_UP: 0xd6,
  PAGE_DOWN: 0xd7,
  CAPS_LOCK: 0xc1,
  F1: 0x81,
  F2: 0x82,
  F3: 0x83,
  F4: 0x84,
  F5: 0x85,
  F6: 0x86,
  F7: 0x87,
  F8: 0x88,
  F9: 0x89,
  F10: 0x90,
  POWER: 0x91,
} as const;

export enum Mod {
  NONE = 0,
  SYM,
  ALT,
  SHL,
  SHR,
  CTRL,
  LAST,
}

export interface KeyEntry {
  /** Stable id of the physical key. */
  id: string;
  chr: number;
  symb: number;
  mod: Mod;
}

const c = (s: string) => s.charCodeAt(0);
const k = (id: string, chr: number, symb = 0, mod = Mod.NONE): KeyEntry => ({ id, chr, symb, mod });

/** kbd_entries[row][col] */
export const KBD_ENTRIES: KeyEntry[][] = [
  [k('f5', KEY.F5, KEY.F10), k('f4', KEY.F4, KEY.F9), k('f3', KEY.F3, KEY.F8), k('f2', KEY.F2, KEY.F7), k('f1', KEY.F1, KEY.F6), k('backtick', c('`'), c('~')), k('3', c('3'), c('#')), k('2', c('2'), c('@'))],
  [k('backspace', KEY.BACKSPACE), k('del', KEY.DEL, KEY.END), k('caps', KEY.CAPS_LOCK), k('tab', KEY.TAB, KEY.HOME), k('esc', KEY.ESC, KEY.BREAK), k('4', c('4'), c('$')), k('e', c('E')), k('w', c('W'))],
  [k('p', c('P')), k('equals', c('='), c('+')), k('minus', c('-'), c('_')), k('backslash', c('\\'), c('|')), k('slash', c('/'), c('?')), k('r', c('R')), k('s', c('S')), k('1', c('1'), c('!'))],
  [k('enter', KEY.ENTER, KEY.INSERT), k('8', c('8'), c('*')), k('7', c('7'), c('&')), k('6', c('6'), c('^')), k('5', c('5'), c('%')), k('f', c('F')), k('x', c('X')), k('q', c('Q'))],
  [k('period', c('.'), c('>')), k('i', c('I')), k('u', c('U')), k('y', c('Y')), k('t', c('T')), k('v', c('V')), k('semicolon', c(';'), c(':')), k('a', c('A'))],
  [k('l', c('L')), k('k', c('K')), k('j', c('J')), k('h', c('H')), k('g', c('G')), k('c', c('C')), k('quote', c("'"), c('"')), k('z', c('Z'))],
  [k('o', c('O')), k('comma', c(','), c('<')), k('m', c('M')), k('n', c('N')), k('b', c('B')), k('d', c('D')), k('space', c(' ')), k('_unused', 0)],
];

export const NUM_OF_ROWS = 7;
export const NUM_OF_COLS = 8;

/** btn_entries[] (dedicated GPIO buttons on the STM32) */
export const BTN_ENTRIES: KeyEntry[] = [
  k('alt', 0, 0, Mod.ALT),
  k('ctrl', 0, 0, Mod.CTRL),
  k('shift_l', 0, 0, Mod.SHL),
  k('shift_r', 0, 0, Mod.SHR),
  k('0', c('0'), c(')')),
  k('9', c('9'), c('(')),
  k('rbracket', c(']'), c('}')),
  k('lbracket', c('['), c('{')),
  k('right', KEY.RIGHT),
  k('up', KEY.UP, KEY.PAGE_UP),
  k('down', KEY.DOWN, KEY.PAGE_DOWN),
  k('left', KEY.LEFT),
];

export const ALL_KEY_IDS: string[] = [...KBD_ENTRIES.flat(), ...BTN_ENTRIES]
  .map((e) => e.id)
  .filter((id) => !id.startsWith('_'));

/**
 * Maps a browser KeyboardEvent.code to the PicoCalc key(s) that must be held.
 * Characters whose shifted form differs between a PC layout and the PicoCalc are not
 * remapped: the physical key is pressed and the PicoCalc's own Shift layer applies.
 */
export const PC_CODE_TO_KEY: Record<string, string> = {
  Backquote: 'backtick',
  Digit1: '1', Digit2: '2', Digit3: '3', Digit4: '4', Digit5: '5',
  Digit6: '6', Digit7: '7', Digit8: '8', Digit9: '9', Digit0: '0',
  Minus: 'minus', Equal: 'equals', Backspace: 'backspace',
  Tab: 'tab', BracketLeft: 'lbracket', BracketRight: 'rbracket', Backslash: 'backslash',
  CapsLock: 'caps', Semicolon: 'semicolon', Quote: 'quote', Enter: 'enter', NumpadEnter: 'enter',
  Comma: 'comma', Period: 'period', Slash: 'slash', Space: 'space',
  ShiftLeft: 'shift_l', ShiftRight: 'shift_r', ControlLeft: 'ctrl', ControlRight: 'ctrl',
  AltLeft: 'alt', AltRight: 'alt',
  Escape: 'esc', Delete: 'del',
  ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
  F1: 'f1', F2: 'f2', F3: 'f3', F4: 'f4', F5: 'f5',
  ...Object.fromEntries('ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((l) => [`Key${l}`, l.toLowerCase()])),
};

/** PC keys that the PicoCalc only has on a modifier layer: [modifier key, base key]. */
export const PC_CODE_TO_COMBO: Record<string, [string, string]> = {
  F6: ['shift_l', 'f1'],
  F7: ['shift_l', 'f2'],
  F8: ['shift_l', 'f3'],
  F9: ['shift_l', 'f4'],
  F10: ['shift_l', 'f5'],
  Home: ['shift_l', 'tab'],
  End: ['shift_l', 'del'],
  PageUp: ['shift_l', 'up'],
  PageDown: ['shift_l', 'down'],
  Insert: ['alt', 'i'],
  Pause: ['shift_l', 'esc'],
};

const CHAR_KEYS = new Map<string, string[]>();
for (const e of [...KBD_ENTRIES.flat(), ...BTN_ENTRIES]) {
  if (e.id.startsWith('_')) continue;
  if (e.chr >= 0x20 && e.chr < 0x7f) {
    const ch = String.fromCharCode(e.chr);
    if (ch >= 'A' && ch <= 'Z') {
      CHAR_KEYS.set(ch.toLowerCase(), [e.id]);
      CHAR_KEYS.set(ch, ['shift_l', e.id]);
    } else {
      CHAR_KEYS.set(ch, [e.id]);
    }
  }
  if (e.symb >= 0x20 && e.symb < 0x7f) CHAR_KEYS.set(String.fromCharCode(e.symb), ['shift_l', e.id]);
}
CHAR_KEYS.set('\n', ['enter']);
CHAR_KEYS.set('\r', ['enter']);
CHAR_KEYS.set('\b', ['backspace']);
CHAR_KEYS.set('\t', ['tab']);

/**
 * The PicoCalc keys to hold (modifier first) to type a character, or undefined when the keyboard
 * cannot produce it. Used to paste text and to script input in tests.
 */
export function keysForChar(ch: string): string[] | undefined {
  return CHAR_KEYS.get(ch);
}
