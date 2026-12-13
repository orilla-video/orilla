import type { CreatedSigningKey } from "./types.js";
import {
  modifierClaims,
  type PlaybackModifiers,
} from "./playback-modifiers.js";
export interface TokenOptions {
  audience?: "v" | "t" | "g" | "s";
  expiresIn?: number;
  playbackRestrictionId?: string;
  playbackModifiers?: PlaybackModifiers;
}
const encoded = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
/** Runs on the trusted backend; the returned token can be passed to a player. */
export async function signPlaybackToken(
  playbackId: string,
  key: Pick<CreatedSigningKey, "id" | "private_key">,
  options: TokenOptions = {},
): Promise<string> {
  const expiresIn = options.expiresIn ?? 3600,
    audience = options.audience ?? "v";
  const keyId = key.id,
    restrictionId = options.playbackRestrictionId;
  const modifiers = modifierClaims(options.playbackModifiers);
  if (
    Object.keys(modifiers).some(
      (key) =>
        audience !== "v" &&
        !(
          audience === "s" &&
          ["asset_start_time", "asset_end_time"].includes(key)
        ),
    )
  )
    throw new TypeError("Playback modifiers require video audience.");
  if (
    !playbackId ||
    !keyId ||
    !Number.isSafeInteger(expiresIn) ||
    expiresIn <= 0 ||
    !["v", "t", "g", "s"].includes(audience) ||
    (restrictionId !== undefined &&
      (typeof restrictionId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(restrictionId)))
  )
    throw new TypeError("Invalid token options.");
  const pem = key.private_key.includes("-----BEGIN")
    ? key.private_key
    : atob(key.private_key);
  const der = Uint8Array.from(
    atob(
      pem.replace(
        /-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g,
        "",
      ),
    ),
    (c) => c.charCodeAt(0),
  );
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const now = Math.floor(Date.now() / 1000),
    text = new TextEncoder();
  const input =
    encoded(text.encode(JSON.stringify({ alg: "RS256", typ: "JWT" }))) +
    "." +
    encoded(
      text.encode(
        JSON.stringify({
          sub: playbackId,
          aud: audience,
          kid: keyId,
          iat: now,
          exp: now + expiresIn,
          ...(restrictionId === undefined
            ? {}
            : { playback_restriction_id: restrictionId }),
          ...modifiers,
        }),
      ),
    );
  return (
    input +
    "." +
    encoded(
      new Uint8Array(
        await crypto.subtle.sign(
          "RSASSA-PKCS1-v1_5",
          privateKey,
          text.encode(input),
        ),
      ),
    )
  );
}
