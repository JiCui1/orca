// Mouse support for `orca panel`: wheel scrolling, click to select, drag
// to copy (selection.ts). The panel asks the terminal for button events in
// SGR form. Ink drops these
// sequences from useInput, so we read them off stdin ourselves: Ink pulls
// stdin with read(), which also emits 'data' for each chunk.

export type MouseEvent = { kind: 'wheel-up' | 'wheel-down' | 'press' | 'drag' | 'release'; x: number; y: number };

// 1002: button presses, releases and motion while a button is held (for
// drag-select); no plain motion. 1006: SGR coordinates.
export const MOUSE_ON = '\x1b[?1002h\x1b[?1006h';
export const MOUSE_OFF = '\x1b[?1006l\x1b[?1002l';

// ESC [ < button ; column ; row (M = press/motion, m = release)
// eslint-disable-next-line no-control-regex
const SGR = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;

/** Wheel and left-button events in a chunk of terminal input (1-based x/y). */
export function parseMouse(chunk: string): MouseEvent[] {
  const out: MouseEvent[] = [];
  for (const m of chunk.matchAll(SGR)) {
    const button = Number(m[1]);
    const x = Number(m[2]);
    const y = Number(m[3]);
    const left = (button & 3) === 0;
    if (button & 64) {
      // Wheel: 64 up, 65 down (modifier bits 4/8/16 may be added).
      if (left) out.push({ kind: 'wheel-up', x, y });
      else if ((button & 3) === 1) out.push({ kind: 'wheel-down', x, y });
    } else if (left) {
      out.push({ kind: m[4] === 'm' ? 'release' : button & 32 ? 'drag' : 'press', x, y });
    }
  }
  return out;
}

/**
 * The task row under screen row `y` in a list drawn from screen row `top`
 * (1-based) scrolled to `offset`: the key of its title or detail line.
 */
export function rowKeyAt(lines: readonly { key: string }[], top: number, offset: number, y: number): string | null {
  const key = lines[offset + y - top]?.key;
  const m = key && y >= top ? /^[rd]-(.+)$/.exec(key) : null;
  return m ? (m[1] as string) : null;
}
