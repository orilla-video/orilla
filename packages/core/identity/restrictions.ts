import { domainToASCII } from "node:url";
import { isIP } from "node:net";

export interface PlaybackHeaders {
  referer?: string;
  "user-agent"?: string;
}
export interface RestrictionSettings {
  referrer: { allowed_domains: string[]; allow_no_referrer: boolean };
  user_agent: {
    allow_no_user_agent: boolean;
    allow_high_risk_user_agent: boolean;
  };
}
function dnsName(value: string): string {
  if (!value || /[\s/\\:@?#%\[\]*]/u.test(value))
    throw new TypeError("Invalid domain.");
  const ascii = domainToASCII(
    value.endsWith(".") ? value.slice(0, -1) : value,
  ).toLowerCase();
  if (
    !ascii ||
    ascii.length > 253 ||
    isIP(ascii) ||
    ascii
      .split(".")
      .some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
    throw new TypeError("Invalid domain.");
  return ascii;
}
export function normalizeDomains(values: string[]): string[] {
  if (values.length > 10)
    throw new TypeError("At most ten domains are allowed.");
  const result = values.map((value) =>
    value === "*"
      ? "*"
      : value.startsWith("*.")
        ? "*." + dnsName(value.slice(2))
        : dnsName(value),
  );
  if (result.includes("*") && result.length !== 1)
    throw new TypeError("Wildcard must be the only domain.");
  return [...new Set(result)];
}
export function referrerOrigin(value: string): string | undefined {
  try {
    if (value.length > 8192 || /[\s\\]/u.test(value)) return;
    const url = new URL(value);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hash ||
      !url.hostname
    )
      return;
    const host = url.hostname;
    if (!isIP(host) && !(host.startsWith("[") && isIP(host.slice(1, -1))))
      dnsName(host);
    return url.origin;
  } catch {
    return;
  }
}
// Own version1 policy. Mux's private high-risk classification is unavailable.
const highRisk =
  /(?:^|[\s;(])(?:curl|wget|python-requests|python-urllib|httpie|libwww-perl|go-http-client|ffmpeg|lavf)(?:[\/\s;)]|$)/i;
export function restrictionAllows(
  settings: RestrictionSettings,
  headers: PlaybackHeaders,
): boolean {
  const ua = headers["user-agent"];
  if (ua !== undefined && typeof ua !== "string") return false;
  if (!ua?.trim()) {
    if (!settings.user_agent.allow_no_user_agent) return false;
  } else if (
    !settings.user_agent.allow_high_risk_user_agent &&
    highRisk.test(ua)
  )
    return false;
  const referer = headers.referer;
  if (referer !== undefined && typeof referer !== "string") return false;
  if (!referer?.trim()) return settings.referrer.allow_no_referrer;
  const origin = referrerOrigin(referer);
  if (!origin) return false;
  const host = new URL(origin).hostname.toLowerCase().replace(/\.$/, "");
  return settings.referrer.allowed_domains.some((domain) => {
    if (domain === "*" || domain === host) return true;
    if (!domain.startsWith("*.")) return false;
    const suffix = domain.slice(1);
    if (!host.endsWith(suffix)) return false;
    const prefix = host.slice(0, -suffix.length);
    return !!prefix && !prefix.includes(".");
  });
}
