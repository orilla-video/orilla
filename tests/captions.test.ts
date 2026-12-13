import { it, expect } from "vitest";
import { normalizeCaptions } from "../packages/media/processing/captions.js";
import { languageTag, languageName } from "../packages/core/assets/language.js";
const parse = (s: string) => normalizeCaptions(Buffer.from(s));
it("converts UTF-8 SRT with BOM, CRLF, overlapping cues and inline tags", () => {
  const result = parse(
    "\ufeff1\r\n00:00:00,000 --> 00:00:02,000\r\nHola <i>mundo</i>\r\n\r\n2\r\n00:00:01,000 --> 00:00:03,000\r\nSegunda línea\r\n",
  );
  expect(result.cues).toBe(2);
  expect(result.text).toContain("00:00:00.000 --> 00:00:02.000");
  expect(result.text).toContain("Hola <i>mundo</i>");
});
it("preserves WebVTT identifiers, settings, regions, style and notes", () => {
  const result = parse(
    "WEBVTT\n\nSTYLE\n::cue { color: lime; }\n\nNOTE editor\nA note\n\nREGION\nid:r1\nwidth:50%\n\nintro\n00:00.000 --> 00:03.000 position:90% align:right region:r1\n<v Ana>Hello\n",
  );
  expect(result.cues).toBe(1);
  expect(result.text).toContain("position:90% align:right region:r1");
  expect(result.text).toContain("::cue { color: lime; }");
  expect(result.text).toContain("intro\n");
});
it("rejects malformed timestamps, empty documents, invalid UTF-8 and excessively large files", () => {
  for (const text of [
    "",
    "WEBVTT\n\nNOTE nothing",
    "<html>error</html>",
    "1\n00:60:00,000 --> 00:60:02,000\nBad",
    "WEBVTT\n\n00:02.000 --> 00:01.000\nBad",
    "WEBVTT\n\n00:01.000 --> 00:02.000\nFirst\n\n00:00.000 --> 00:01.000\nUnsorted",
  ])
    expect(() => parse(text)).toThrow("INVALID_CAPTION_FILE");
  expect(() => normalizeCaptions(Uint8Array.from([0xff, 0xfe]))).toThrow(
    "INVALID_CAPTION_FILE",
  );
  expect(() => normalizeCaptions(new Uint8Array(5 * 1024 * 1024 + 1))).toThrow(
    "CAPTION_FILE_TOO_LARGE",
  );
});
it("preserves valid empty WebVTT cues alongside populated cues", () => {
  const result = parse(
    "WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n\n00:01.000 --> 00:02.000\n",
  );
  expect(result.cues).toBe(2);
  expect(result.text).toContain("Hello");
  expect(result.text).toContain("00:01.000 --> 00:02.000");
});
it("accepts BCP47 private/grandfathered/extensions while rejecting malformed or duplicate subtags", () => {
  for (const input of [
    "x-private",
    "i-klingon",
    "en-GB-oed",
    "zh-cmn-Hans-CN",
    "de-CH-1901",
    "en-a-hello-x-private",
    "es-419",
  ])
    expect(languageTag(input)).toBeTruthy();
  expect(languageName("x-private")).toBe("x-private");
  for (const input of [
    "en_US",
    "x",
    "en--US",
    "en-a",
    "en-a-hello-a-world",
    "de-1901-1901",
    "abcde-abc",
    "en-x-",
    "en-1234-1234",
  ])
    expect(() => languageTag(input)).toThrow();
});
