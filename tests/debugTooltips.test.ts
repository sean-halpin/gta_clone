import { describe, expect, it } from 'vitest';
import { DEBUG_MENU_SECTIONS } from '../src/debug/debugMenu';

describe('Debug Menu Tooltip Coverage Gate', () => {
  it('ensures 100% of registered Debug Menu controls have a meaningful tooltip (>= 15 chars)', () => {
    const missing: string[] = [];
    const tooShort: string[] = [];
    let total = 0;

    for (const section of DEBUG_MENU_SECTIONS) {
      for (const ctrl of section.controls) {
        total += 1;
        const id = `${section.persistId ?? section.id}.${ctrl.key}`;
        if (typeof ctrl.tooltip !== 'string' || ctrl.tooltip.trim().length === 0) {
          missing.push(id);
        } else if (ctrl.tooltip.trim().length < 15) {
          tooShort.push(`${id} (${ctrl.tooltip.trim().length})`);
        }
      }
    }

    expect(total).toBeGreaterThanOrEqual(280);
    expect(missing).toEqual([]);
    expect(tooShort).toEqual([]);
  });
});
