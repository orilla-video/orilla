import { SaxesParser } from "saxes";
export const xmlError = () => new Error("Invalid S3 multipart response.");
export function content(xml: string, name: string) {
  if (/<!|<(?:\w+:)?Error(?:\s|>)/i.test(xml)) throw xmlError();
  // Validate the entire bounded document, including siblings not used below.
  try {
    new SaxesParser({ xmlns: true }).write(xml).close();
  } catch {
    throw xmlError();
  }
  const clean = xml.replace(/^\s*<\?xml[^?]*\?>/, "").trim();
  const match = new RegExp(
    `^<${name}(?:\\s[^<>]*)?>([\\s\\S]*)</${name}>$`,
  ).exec(clean);
  if (!match) throw xmlError();
  return match[1];
}
export function field(xml: string, name: string) {
  const matches = Array.from(
    xml.matchAll(new RegExp(`<${name}>([^<>]*)</${name}>`, "g")),
  );
  if (matches.length !== 1) throw xmlError();
  return matches[0][1];
}
export function decode(value: string) {
  if (/&(?!amp;|quot;|apos;|lt;|gt;|#\d+;|#x[\da-f]+;)/i.test(value))
    throw xmlError();
  return value.replace(
    /&(amp|quot|apos|lt|gt|#\d+|#x[\da-f]+);/gi,
    (_all, entity: string) => {
      if (entity[0] === "#") {
        const n =
          entity[1].toLowerCase() === "x"
            ? parseInt(entity.slice(2), 16)
            : Number(entity.slice(1));
        if (n < 32 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff))
          throw xmlError();
        return String.fromCodePoint(n);
      }
      return (
        { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" } as Record<
          string,
          string
        >
      )[entity];
    },
  );
}
export const encode = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (v) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&apos;",
      })[v]!,
  );
