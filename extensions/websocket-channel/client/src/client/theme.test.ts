// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  APPEARANCE_STORAGE_KEY,
  LEGACY_THEME_STORAGE_KEY,
  initializeAppearance,
  selectAppearance,
} from './theme';

function createMediaQuery(matches: boolean) {
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const query = {
    matches,
    media: '(prefers-color-scheme: dark)',
    onchange: null,
    addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
      listeners.add(listener as (event: MediaQueryListEvent) => void);
    },
    removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
      listeners.delete(listener as (event: MediaQueryListEvent) => void);
    },
    change(nextMatches: boolean) {
      this.matches = nextMatches;
      for (const listener of listeners) listener({ matches: nextMatches } as MediaQueryListEvent);
    },
  };
  return query as MediaQueryList & { change(matches: boolean): void };
}

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');
let mediaQuery: ReturnType<typeof createMediaQuery>;

beforeEach(() => {
  localStorage.clear();
  mediaQuery = createMediaQuery(false);
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => mediaQuery });
});

afterEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.appearance;
  if (originalMatchMedia) Object.defineProperty(window, 'matchMedia', originalMatchMedia);
  else Reflect.deleteProperty(window, 'matchMedia');
});

describe('appearance preference', () => {
  it.each(['classic', 'botanical'])('migrates the legacy %s preference to Light and removes it', theme => {
    localStorage.setItem(LEGACY_THEME_STORAGE_KEY, theme);

    expect(initializeAppearance()).toBe('light');
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe('light');
    expect(localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBeNull();
    expect(document.documentElement.dataset.appearance).toBe('light');
  });

  it('uses a valid appearance preference ahead of a legacy value', () => {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, 'dark');
    localStorage.setItem(LEGACY_THEME_STORAGE_KEY, 'classic');

    expect(initializeAppearance()).toBe('dark');
    expect(localStorage.getItem(LEGACY_THEME_STORAGE_KEY)).toBeNull();
    expect(document.documentElement.dataset.appearance).toBe('dark');
  });

  it('defaults to System and applies system changes until a manual choice is selected', () => {
    expect(initializeAppearance()).toBe('system');
    expect(document.documentElement.dataset.appearance).toBe('light');

    mediaQuery.change(true);
    expect(document.documentElement.dataset.appearance).toBe('dark');

    selectAppearance('light');
    mediaQuery.change(false);
    expect(document.documentElement.dataset.appearance).toBe('light');
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe('light');

    selectAppearance('system');
    mediaQuery.change(true);
    expect(document.documentElement.dataset.appearance).toBe('dark');
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe('system');
  });
});
