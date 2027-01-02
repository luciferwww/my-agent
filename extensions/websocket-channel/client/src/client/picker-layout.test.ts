import { describe, expect, it } from 'vitest';
import { effortPickerWidth } from './picker-layout';

describe('effort picker width', () => {
  it('uses the minimum width when the groups fit and grows with the widest group', () => {
    expect(effortPickerWidth(300, 30, 1024)).toBe(344);
    expect(effortPickerWidth(400, 30, 1024)).toBe(430);
  });

  it('caps growth at 600px and stays inside the viewport', () => {
    expect(effortPickerWidth(700, 30, 1024)).toBe(600);
    expect(effortPickerWidth(560, 30, 650)).toBe(590);
    expect(effortPickerWidth(700, 30, 620)).toBe(344);
    expect(effortPickerWidth(700, 30, 360)).toBe(328);
  });
});
