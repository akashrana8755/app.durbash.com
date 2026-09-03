export const TOKEN_STORAGE_KEY = "durbash.harness.dev-token.v1";

export function readPersistedToken(
  storage: Storage = window.localStorage,
): string {
  try {
    return storage.getItem(TOKEN_STORAGE_KEY)?.trim() ?? "";
  } catch {
    return "";
  }
}

export function persistToken(
  token: string,
  storage: Storage = window.localStorage,
): string {
  const normalized = token.trim();

  try {
    if (normalized) storage.setItem(TOKEN_STORAGE_KEY, normalized);
    else storage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // The harness still works for the current tab when storage is unavailable.
  }

  return normalized;
}
