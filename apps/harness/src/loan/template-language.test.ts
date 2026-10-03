import { describe, expect, it } from "vitest";
import {
  supportsTemplateLanguage,
  templateLanguageLabel,
  templateLanguageOptions,
} from "./template-language";

describe("agent template language compatibility", () => {
  it.each(["en", "en_US", "en_GB", "en-US", "English"])(
    "accepts %s for an English-speaking agent",
    (language) => {
      expect(supportsTemplateLanguage(["Hindi", "English"], language)).toBe(
        true,
      );
    },
  );

  it.each(templateLanguageOptions)(
    "recognizes the agent language name for %s",
    (code, name) => {
      expect(supportsTemplateLanguage([name], code)).toBe(true);
    },
  );

  it("handles legacy casing, whitespace and regional codes on the agent", () => {
    expect(supportsTemplateLanguage([" english "], "en_US")).toBe(true);
    expect(supportsTemplateLanguage(["EN-gb"], "en_US")).toBe(true);
    expect(supportsTemplateLanguage(["Hindi"], "hi-IN")).toBe(true);
  });

  it("rejects unsupported, missing and malformed languages", () => {
    expect(supportsTemplateLanguage(["Hindi"], "en")).toBe(false);
    expect(supportsTemplateLanguage(["English"], "hi")).toBe(false);
    expect(supportsTemplateLanguage([], "en")).toBe(false);
    for (const unknown of ["", "unknown", "en_invalid", "English-ish"]) {
      expect(supportsTemplateLanguage([unknown], unknown)).toBe(false);
      expect(supportsTemplateLanguage(["English"], unknown)).toBe(false);
    }
  });
});

describe("template language display", () => {
  it.each([
    ["en", "English (en)"],
    ["en_US", "English (US) (en_US)"],
    ["en_GB", "English (UK) (en_GB)"],
    ["hi", "Hindi (hi)"],
    ["es", "Spanish (es)"],
    ["English", "English"],
    ["unknown", "unknown"],
  ])("labels %s without changing its code", (code, label) => {
    expect(templateLanguageLabel(code)).toBe(label);
  });
});
