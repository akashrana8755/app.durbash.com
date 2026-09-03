import { describe, expect, it } from "vitest";
import {
  persistToken,
  readPersistedToken,
  TOKEN_STORAGE_KEY,
} from "./tokenStore";

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();

  get length() {
    return this.values.size;
  }

  clear() {
    this.values.clear();
  }

  getItem(key: string) {
    return this.values.get(key) ?? null;
  }

  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }

  removeItem(key: string) {
    this.values.delete(key);
  }

  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
}

describe("tokenStore", () => {
  it("trims and persists a development token", () => {
    const storage = new MemoryStorage();

    expect(persistToken("  dev-token  ", storage)).toBe("dev-token");
    expect(storage.getItem(TOKEN_STORAGE_KEY)).toBe("dev-token");
    expect(readPersistedToken(storage)).toBe("dev-token");
  });

  it("removes storage when the token is blank", () => {
    const storage = new MemoryStorage();
    storage.setItem(TOKEN_STORAGE_KEY, "old-token");

    expect(persistToken("   ", storage)).toBe("");
    expect(readPersistedToken(storage)).toBe("");
  });
});
