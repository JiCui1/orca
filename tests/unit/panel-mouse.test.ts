import { describe, expect, it } from 'vitest';
import { parseMouse, rowKeyAt } from '../../src/panel/mouse.ts';
import { ordered, selectedText } from '../../src/panel/selection.ts';

describe('panel mouse', () => {
  it('reads wheel and left-button press, drag and release from SGR mouse reports', () => {
    const chunk = '\x1b[<64;10;5M\x1b[<65;10;6M\x1b[<0;3;7M\x1b[<32;4;7M\x1b[<0;5;8m\x1b[<2;3;7M\x1b[<80;1;1M';
    expect(parseMouse(chunk)).toEqual([
      { kind: 'wheel-up', x: 10, y: 5 },
      { kind: 'wheel-down', x: 10, y: 6 },
      { kind: 'press', x: 3, y: 7 },
      { kind: 'drag', x: 4, y: 7 },
      { kind: 'release', x: 5, y: 8 },
      // right click ignored
      { kind: 'wheel-up', x: 1, y: 1 }, // ctrl+wheel
    ]);
    expect(parseMouse('jk')).toEqual([]);
  });

  it('maps a screen row to the task row under it', () => {
    const lines = [{ key: 'h-attention' }, { key: 'r-T1' }, { key: 'd-T1' }, { key: 'r-T2' }, { key: 'd-T2' }];
    // Body starts at screen row 5, scrolled by 1.
    expect(rowKeyAt(lines, 5, 1, 5)).toBe('T1');
    expect(rowKeyAt(lines, 5, 1, 6)).toBe('T1');
    expect(rowKeyAt(lines, 5, 1, 7)).toBe('T2');
    expect(rowKeyAt(lines, 5, 0, 5)).toBeNull(); // section header
    expect(rowKeyAt(lines, 5, 1, 4)).toBeNull(); // the header box
    expect(rowKeyAt(lines, 5, 1, 20)).toBeNull();
  });

  it('copies a drag selection in reading order, like a terminal', () => {
    const screen = ['  $ php artisan test   ', '  ⠹ T3 blog Rates   ', 'third line'];
    expect(selectedText(screen, { x: 5, y: 1 }, { x: 20, y: 1 })).toBe('php artisan test');
    // Dragged backwards over two lines: from T3 back to "artisan".
    expect(selectedText(screen, { x: 6, y: 2 }, { x: 9, y: 1 })).toBe('artisan test\n  ⠹ T3');
    expect(selectedText(screen, { x: 1, y: 1 }, { x: 5, y: 3 })).toBe('  $ php artisan test\n  ⠹ T3 blog Rates\nthird');
    expect(ordered({ x: 9, y: 2 }, { x: 1, y: 2 })).toEqual([{ x: 1, y: 2 }, { x: 9, y: 2 }]);
  });
});
