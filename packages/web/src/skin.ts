/**
 * PicoCalc device skin: the product photo (public/picocalc.webp, 955×1580) with the LCD canvas
 * laid over its screen and invisible hotspot buttons laid over each key. All geometry below is in
 * photo pixels and converted to percentages, so the skin scales with the device element.
 */

export const PHOTO_W = 955;
export const PHOTO_H = 1580;

/** Hotspot rectangles: [id, x0, y0, x1, y1] in photo pixels (key faces, inclusive). */
type Rect = [id: string, x0: number, y0: number, x1: number, y1: number];

// Row bands (y) and column bands (x), measured from the photo.
const Y = {
  fn: [867, 910],
  nav: [931, 973],
  sym: [994, 1055],
  num: [1076, 1136],
  q: [1157, 1218],
  a: [1239, 1299],
  z: [1320, 1381],
  bottom: [1402, 1463],
} as const;
const FN_X = [
  [326, 418],
  [437, 529],
  [547, 639],
  [657, 749],
  [767, 860],
];
const COL_X = [
  [90, 150],
  [169, 229],
  [247, 308],
  [326, 387],
  [405, 465],
  [484, 544],
  [563, 623],
  [642, 702],
  [720, 781],
  [799, 860],
];

function band(ids: string[], xs: number[][], y: readonly [number, number]): Rect[] {
  return ids.map((id, i) => [id, xs[i][0], y[0], xs[i][1], y[1]]);
}

export const KEY_RECTS: Rect[] = [
  ...band(['f1', 'f2', 'f3', 'f4', 'f5'], FN_X, Y.fn),
  ...band(['esc', 'tab', 'caps', 'del', 'backspace'], FN_X, Y.nav),
  ...band(['backtick', 'slash', 'backslash', 'minus', 'equals', 'lbracket', 'rbracket'], COL_X.slice(3), Y.sym),
  ...band(['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'], COL_X, Y.num),
  ...band(['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'], COL_X, Y.q),
  ...band(['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'], COL_X, Y.a),
  ...band(['z', 'x', 'c', 'v', 'b', 'n', 'm', 'comma', 'period'], COL_X, Y.z),
  ['enter', 799, Y.a[0], 860, Y.z[1]],
  ['shift_l', 108, Y.bottom[0], 209, Y.bottom[1]],
  ['ctrl', 228, Y.bottom[0], 288, Y.bottom[1]],
  ['alt', 307, Y.bottom[0], 367, Y.bottom[1]],
  ['space', 386, Y.bottom[0], 564, Y.bottom[1]],
  ['semicolon', 582, Y.bottom[0], 642, Y.bottom[1]],
  ['quote', 661, Y.bottom[0], 721, Y.bottom[1]],
  ['shift_r', 740, Y.bottom[0], 841, Y.bottom[1]],
];

/** D-pad square; each arrow is the triangle from the centre to one side. */
const DPAD = { x0: 100, y0: 850, x1: 275, y1: 1025 };

/** LCD area (the photo's screen is 641×629; the 320×320 panel is centred as a square). */
export const LCD_RECT = { x0: 157, y0: 146, x1: 786, y1: 775 };
export const LED_POS = { x: 835, y: 198, r: 8 };
/** Volume thumbwheel on the left edge (extended a little past the photo's edge so it is easy to grab). */
export const VOL_RECT = { x0: -6, y0: 196, x1: 26, y1: 300 };
export const POWER_RECT = { x0: 690, y0: 0, x1: 800, y1: 72 };

export const MODIFIERS = new Set(['shift_l', 'shift_r', 'ctrl', 'alt']);

/** Small margin so the hotspot covers the key's bevel too. */
const PAD = 3;

const pctX = (x: number) => `${(x / PHOTO_W) * 100}%`;
const pctY = (y: number) => `${(y / PHOTO_H) * 100}%`;

/** Positions `el` absolutely over a photo-pixel rectangle. */
export function placeRect(el: HTMLElement, x0: number, y0: number, x1: number, y1: number) {
  el.style.left = pctX(x0);
  el.style.top = pctY(y0);
  el.style.width = pctX(x1 - x0 + 1);
  el.style.height = pctY(y1 - y0 + 1);
}

function hotspot(id: string, cls = ''): HTMLButtonElement {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = `key ${cls}`.trim();
  el.dataset.key = id;
  el.tabIndex = -1;
  el.setAttribute('aria-label', id);
  return el;
}

/** Builds the key hotspots into `root`, which must cover the whole photo. */
export function buildKeyboard(root: HTMLElement) {
  root.textContent = '';
  for (const [id, x0, y0, x1, y1] of KEY_RECTS) {
    const cls = MODIFIERS.has(id) ? `mod${id === 'alt' ? ' alt' : ''}` : '';
    const el = hotspot(id, cls);
    placeRect(el, x0 - PAD, y0 - PAD, x1 + PAD, y1 + PAD);
    root.append(el);
  }
  // Triangles via clip-path (clip-path also clips hit-testing, so the diagonals split the pad).
  const tri: Record<string, string> = {
    up: 'polygon(0 0, 100% 0, 50% 50%)',
    down: 'polygon(0 100%, 100% 100%, 50% 50%)',
    left: 'polygon(0 0, 0 100%, 50% 50%)',
    right: 'polygon(100% 0, 100% 100%, 50% 50%)',
  };
  for (const [id, clip] of Object.entries(tri)) {
    const el = hotspot(id, 'dkey');
    placeRect(el, DPAD.x0, DPAD.y0, DPAD.x1, DPAD.y1);
    el.style.clipPath = clip;
    root.append(el);
  }
}

/** Places the LCD canvas, LED, power and volume hotspots over the photo. */
export function layoutDevice(canvas: HTMLElement, led: HTMLElement, power: HTMLElement, volume: HTMLElement) {
  placeRect(volume, VOL_RECT.x0, VOL_RECT.y0, VOL_RECT.x1, VOL_RECT.y1);
  placeRect(canvas, LCD_RECT.x0, LCD_RECT.y0, LCD_RECT.x1, LCD_RECT.y1);
  placeRect(led, LED_POS.x - LED_POS.r, LED_POS.y - LED_POS.r, LED_POS.x + LED_POS.r, LED_POS.y + LED_POS.r);
  placeRect(power, POWER_RECT.x0, POWER_RECT.y0, POWER_RECT.x1, POWER_RECT.y1);
}
