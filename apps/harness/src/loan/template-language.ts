export const templateLanguageOptions = [
  ["en", "English"],
  ["en_US", "English (US)"],
  ["en_GB", "English (UK)"],
  ["hi", "Hindi"],
  ["mr", "Marathi"],
  ["ta", "Tamil"],
  ["te", "Telugu"],
  ["kn", "Kannada"],
  ["bn", "Bengali"],
  ["gu", "Gujarati"],
  ["ml", "Malayalam"],
  ["pa", "Punjabi"],
] as const;

const languageNames = new Map<string, string>(
  templateLanguageOptions.map(([code, name]) => [
    name.toLowerCase(),
    code.split("_")[0]!,
  ]),
);

function capabilityLanguage(value: string): string | undefined {
  const normalized = value.trim().toLowerCase();
  return (
    languageNames.get(normalized) ??
    (/^[a-z]{2,3}(?:[_-][a-z]{2})?$/u.test(normalized)
      ? normalized.split(/[_-]/u)[0]
      : undefined)
  );
}

/** Agent capability only. Never use this to identify a provider template or
 * rewrite its approved language code, which must retain its exact locale. */
export function supportsTemplateLanguage(
  supportedLanguages: readonly string[],
  templateLanguage: string,
): boolean {
  const language = capabilityLanguage(templateLanguage);
  return (
    language !== undefined &&
    supportedLanguages.some(
      (supported) => capabilityLanguage(supported) === language,
    )
  );
}

/** Display only; select values and API payloads keep the original language. */
export function templateLanguageLabel(language: string): string {
  const known = templateLanguageOptions.find(([code]) => code === language);
  if (known) return `${known[1]} (${language})`;
  if (!/^[a-z]{2,3}(?:_[A-Z]{2})?$/u.test(language)) return language;
  try {
    const name = new Intl.DisplayNames(["en"], { type: "language" }).of(
      language.replace("_", "-"),
    );
    return name && name !== language ? `${name} (${language})` : language;
  } catch {
    return language;
  }
}
