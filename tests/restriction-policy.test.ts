import { it, expect } from "vitest";
import {
  normalizeDomains,
  restrictionAllows,
  type RestrictionSettings,
} from "../packages/core/identity/restrictions.js";
const rules: RestrictionSettings = {
  referrer: {
    allowed_domains: ["example.com", "*.example.com", "xn--bcher-kva.example"],
    allow_no_referrer: false,
  },
  user_agent: { allow_no_user_agent: false, allow_high_risk_user_agent: false },
};
it.each([
  ["https://example.com/path", true],
  ["https://shop.example.com/", true],
  ["https://a.shop.example.com/", false],
  ["https://EXAMPLE.COM.:443/", true],
  ["http://example.com:3000/", true],
  ["https://example.com.evil/", false],
  ["https://notexample.com/", false],
  ["https://bücher.example/", true],
  ["https://evil@example.com/", false],
  ["https://example.com\\@evil/", false],
  ["data:text/plain,example.com", false],
  ["null", false],
  ["", false],
])(
  "matches parsed referrer host with one wildcard level: %s",
  (referer, want) => {
    expect(
      restrictionAllows(rules, { referer, "user-agent": "Mozilla/5.0" }),
    ).toBe(want);
  },
);
it("distinguishes absent headers from malformed referrers and wildcard domains from no-referrer permission", () => {
  const wildcard = {
    ...rules,
    referrer: { allowed_domains: ["*"], allow_no_referrer: false },
  };
  expect(restrictionAllows(wildcard, { "user-agent": "Mozilla/5.0" })).toBe(
    false,
  );
  expect(
    restrictionAllows(
      {
        ...wildcard,
        referrer: { ...wildcard.referrer, allow_no_referrer: true },
      },
      { "user-agent": "Mozilla/5.0" },
    ),
  ).toBe(true);
  expect(
    restrictionAllows(
      {
        ...wildcard,
        referrer: { ...wildcard.referrer, allow_no_referrer: true },
      },
      { referer: "not a URL", "user-agent": "Mozilla/5.0" },
    ),
  ).toBe(false);
  expect(
    restrictionAllows(
      {
        ...wildcard,
        referrer: { allowed_domains: [], allow_no_referrer: true },
      },
      { referer: "https://example.com", "user-agent": "Mozilla/5.0" },
    ),
  ).toBe(false);
  expect(
    restrictionAllows(
      {
        ...wildcard,
        referrer: { allowed_domains: [], allow_no_referrer: true },
      },
      { "user-agent": "Mozilla/5.0" },
    ),
  ).toBe(true);
  expect(restrictionAllows(rules, { referer: "https://example.com" })).toBe(
    false,
  );
  expect(
    restrictionAllows(
      {
        ...rules,
        user_agent: { ...rules.user_agent, allow_no_user_agent: true },
      },
      { referer: "https://example.com" },
    ),
  ).toBe(true);
});
it.each([
  "curl/8.0",
  "Wget/1.0",
  "python-requests/2.32",
  "Python-urllib/3.12",
  "HTTPie/3.0",
  "libwww-perl/6",
  "Go-http-client/1.1",
  "FFmpeg/7.0",
  "Lavf/61.1",
])("own high-risk classifier blocks %s only when requested", (userAgent) => {
  expect(
    restrictionAllows(rules, {
      referer: "https://example.com",
      "user-agent": userAgent,
    }),
  ).toBe(false);
  expect(
    restrictionAllows(
      {
        ...rules,
        user_agent: { ...rules.user_agent, allow_high_risk_user_agent: true },
      },
      { referer: "https://example.com", "user-agent": userAgent },
    ),
  ).toBe(true);
});
it("normalizes only DNS rules and rejects malformed wildcard, hostname and URL syntax", () => {
  expect(
    normalizeDomains([
      "BÜCHER.Example.",
      "*.BÜCHER.example",
      "xn--bcher-kva.example",
    ]),
  ).toEqual(["xn--bcher-kva.example", "*.xn--bcher-kva.example"]);
  for (const value of [
    "https://example.com",
    "127.0.0.1",
    "[::1]",
    "*.*.example.com",
    "a.*.example.com",
    "a..example.com",
    "example.com:443",
    "example.com/",
    "bad_.example",
    "example.com..",
  ])
    expect(() => normalizeDomains([value])).toThrow();
});
