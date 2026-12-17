export const DEFAULT_AGENTS_MD_STORAGE_KEY = 'colatex_default_agents_md_v1';
export const MAX_AGENTS_MD_BYTES = 256 * 1024;

function getBrowserStorage(
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  if (storage !== undefined) return storage;
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readSavedDefaultAgentsMd(
  storage?: Pick<Storage, 'getItem'> | null,
): string | null {
  const store = storage !== undefined ? storage : getBrowserStorage();
  if (!store) return null;
  try {
    const val = store.getItem(DEFAULT_AGENTS_MD_STORAGE_KEY);
    return val && val.trim().length > 0 ? val : null;
  } catch {
    return null;
  }
}

export function writeSavedDefaultAgentsMd(
  content: string,
  storage?: Pick<Storage, 'setItem' | 'removeItem'> | null,
): void {
  const store = storage !== undefined ? storage : getBrowserStorage();
  if (!store) return;
  try {
    if (!content.trim()) {
      store.removeItem(DEFAULT_AGENTS_MD_STORAGE_KEY);
    } else if (
      !content.includes('\0') &&
      new TextEncoder().encode(content).byteLength <= MAX_AGENTS_MD_BYTES
    ) {
      store.setItem(DEFAULT_AGENTS_MD_STORAGE_KEY, content);
    }
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function clearSavedDefaultAgentsMd(
  storage?: Pick<Storage, 'removeItem'> | null,
): void {
  const store = storage !== undefined ? storage : getBrowserStorage();
  if (!store) return;
  try {
    store.removeItem(DEFAULT_AGENTS_MD_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}
