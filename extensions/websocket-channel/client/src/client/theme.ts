export const APPEARANCE_STORAGE_KEY = 'my-agent.appearance';
export const LEGACY_THEME_STORAGE_KEY = 'my-agent.theme';

export type AppearancePreference = 'system' | 'light' | 'dark';
export type Appearance = Exclude<AppearancePreference, 'system'>;

export const DEFAULT_APPEARANCE: AppearancePreference = 'system';

let appearancePreference: AppearancePreference = DEFAULT_APPEARANCE;
let systemPreferenceQuery: MediaQueryList | undefined;
let systemPreferenceHandler: ((event: MediaQueryListEvent) => void) | undefined;

export function isAppearancePreference(value: unknown): value is AppearancePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function resolveAppearancePreference(value: unknown): AppearancePreference {
  return isAppearancePreference(value) ? value : DEFAULT_APPEARANCE;
}

export function initializeAppearance(): AppearancePreference {
  const storedAppearance = localStorage.getItem(APPEARANCE_STORAGE_KEY);
  const legacyTheme = localStorage.getItem(LEGACY_THEME_STORAGE_KEY);
  if (isAppearancePreference(storedAppearance)) {
    appearancePreference = storedAppearance;
  } else if (legacyTheme === 'classic' || legacyTheme === 'botanical') {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, 'light');
    appearancePreference = 'light';
  } else {
    if (storedAppearance !== null) localStorage.removeItem(APPEARANCE_STORAGE_KEY);
    appearancePreference = DEFAULT_APPEARANCE;
  }
  localStorage.removeItem(LEGACY_THEME_STORAGE_KEY);
  applyAppearance();
  return appearancePreference;
}

export function currentAppearancePreference(): AppearancePreference {
  return appearancePreference;
}

export function selectAppearance(preference: AppearancePreference): void {
  localStorage.setItem(APPEARANCE_STORAGE_KEY, preference);
  localStorage.removeItem(LEGACY_THEME_STORAGE_KEY);
  appearancePreference = preference;
  applyAppearance();
}

function applyAppearance(): void {
  stopWatchingSystemPreference();
  if (appearancePreference === 'system') {
    systemPreferenceQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const applySystemPreference = (matches: boolean) => {
      document.documentElement.dataset.appearance = matches ? 'dark' : 'light';
    };
    applySystemPreference(systemPreferenceQuery.matches);
    systemPreferenceHandler = event => applySystemPreference(event.matches);
    systemPreferenceQuery.addEventListener('change', systemPreferenceHandler);
    return;
  }
  document.documentElement.dataset.appearance = appearancePreference;
}

function stopWatchingSystemPreference(): void {
  if (systemPreferenceQuery && systemPreferenceHandler) {
    systemPreferenceQuery.removeEventListener('change', systemPreferenceHandler);
  }
  systemPreferenceQuery = undefined;
  systemPreferenceHandler = undefined;
}
