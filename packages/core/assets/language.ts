// RFC 5646 language-tag grammar, including grandfathered and private-use tags.
// Intl supplies canonical spelling where supported, but is not the validator.
const grandfathered = new Set(
  "en-gb-oed i-ami i-bnn i-default i-enochian i-hak i-klingon i-lux i-mingo i-navajo i-pwn i-tao i-tay i-tsu sgn-be-fr sgn-be-nl sgn-ch-de art-lojban cel-gaulish no-bok no-nyn zh-guoyu zh-hakka zh-min zh-min-nan zh-xiang".split(
    " ",
  ),
);
export function languageTag(input: unknown): string {
  if (typeof input !== "string" || !input.length || input.length > 128)
    throw new Error("Invalid language tag");
  const lower = input.toLowerCase(),
    parts = lower.split("-");
  const validPart = (part: string | undefined, min: number, max: number) =>
    part !== undefined &&
    part.length >= min &&
    part.length <= max &&
    /^[a-z0-9]+$/.test(part);
  let valid = grandfathered.has(lower);
  if (!valid && parts[0] === "x")
    valid = parts.length > 1 && parts.slice(1).every((p) => validPart(p, 1, 8));
  else if (!valid) {
    let i = 0;
    if (!/^[a-z]{2,8}$/.test(parts[i])) throw new Error("Invalid language tag");
    const primary = parts[i++];
    if (primary.length <= 3)
      for (let n = 0; n < 3 && /^[a-z]{3}$/.test(parts[i] ?? ""); n++) i++;
    if (/^[a-z]{4}$/.test(parts[i] ?? "")) i++;
    if (/^(?:[a-z]{2}|[0-9]{3})$/.test(parts[i] ?? "")) i++;
    const variants = new Set<string>(),
      extensions = new Set<string>();
    while (/^(?:[a-z0-9]{5,8}|[0-9][a-z0-9]{3})$/.test(parts[i] ?? "")) {
      if (variants.has(parts[i])) throw new Error("Duplicate language variant");
      variants.add(parts[i++]);
    }
    while (/^[0-9a-wy-z]$/.test(parts[i] ?? "")) {
      if (extensions.has(parts[i]))
        throw new Error("Duplicate language extension");
      extensions.add(parts[i++]);
      const start = i;
      while (validPart(parts[i], 2, 8)) i++;
      if (start === i) throw new Error("Empty language extension");
    }
    if (parts[i] === "x") {
      i++;
      const start = i;
      while (validPart(parts[i], 1, 8)) i++;
      if (start === i) throw new Error("Empty private language");
    }
    valid = i === parts.length;
  }
  if (!valid) throw new Error("Invalid language tag");
  try {
    return Intl.getCanonicalLocales(input)[0];
  } catch {
    return lower;
  }
}
export function languageName(language: string) {
  try {
    return (
      new Intl.DisplayNames(["en"], { type: "language" }).of(language) ??
      language
    );
  } catch {
    return language;
  }
}
