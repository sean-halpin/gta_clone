export const COLLAPSIBLES_STORAGE_KEY = 'citySim.debugMenu.collapsibles.v1';

function getSafeStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

/**
 * Safely loads persisted Debug Menu collapsible section states (`Record<string, boolean>`).
 * Returns an empty map on missing keys, private browsing restrictions, or malformed JSON.
 */
export function loadCollapsibleStates(storage?: Storage | null): Record<string, boolean> {
  const store = storage === undefined ? getSafeStorage() : storage;
  if (!store) return {};
  try {
    const raw = store.getItem(COLLAPSIBLES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean: Record<string, boolean> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (typeof val === 'boolean') {
        clean[key] = val;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

/** Persists Debug Menu collapsible section states inside a try/catch guard. */
export function saveCollapsibleStates(
  states: Record<string, boolean>,
  storage?: Storage | null,
): void {
  const store = storage === undefined ? getSafeStorage() : storage;
  if (!store) return;
  try {
    store.setItem(COLLAPSIBLES_STORAGE_KEY, JSON.stringify(states));
  } catch {
    // Ignore quota / privacy errors cleanly.
  }
}
