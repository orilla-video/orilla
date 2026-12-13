import { createHash, randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import {
  type Browser,
  type Page,
  type Response as BrowserResponse,
} from "@playwright/test";
import { Orilla, signPlaybackToken } from "../packages/sdk/src/index.js";

// Only controlled messages from this class may be copied into the report.
// Playwright errors and subprocess stdout may contain credentials or signed URLs.
export class AcceptanceError extends Error {}
export function check(value: unknown, message: string): asserts value {
  if (!value) throw new AcceptanceError(message);
}

export interface Installation {
  origin: string;
  s3Origin: string;
  credentials: {
    email: string;
    password: string;
    apiKey: string;
    tokenId: string;
    tokenSecret: string;
    environmentId: string;
  };
}
type Snapshot = {
  user: string;
  asset: string;
  playbackId: string;
  keyId: string;
  token: string;
  sha256: string;
};
export type Step = <T>(
  label: string,
  operation: () => Promise<T>,
) => Promise<T>;

async function http(url: URL, status: number, options: RequestInit = {}) {
  const response = await fetch(url, {
    ...options,
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
  });
  check(
    response.status === status,
    `Expected HTTP ${status}, received ${response.status}.`,
  );
  return response;
}

async function login(page: Page, { origin, credentials }: Installation) {
  await page.goto(origin + "/login");
  await page
    .getByLabel("Email address", { exact: true })
    .fill(credentials.email);
  await page.getByLabel("Password", { exact: true }).fill(credentials.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page
    .getByRole("heading", { name: "Video library", exact: true })
    .waitFor();
  const id = credentials.environmentId;
  check(
    new URL(page.url()).pathname.startsWith(
      `/organizations/${id}/environments/${id}/`,
    ),
    "Wrong initial dashboard workspace.",
  );
  const get = async (path: string) => {
    const result = await page.request.get(origin + path, {
      maxRedirects: 0,
      timeout: 15000,
    });
    check(result.ok(), `Dashboard read returned HTTP ${result.status()}.`);
    return result.json();
  };
  const { user } = await get("/dashboard/session");
  const { data: orgs } = await get("/dashboard/organizations");
  check(
    orgs.length === 1 &&
      orgs[0].id === id &&
      orgs[0].role === "admin" &&
      orgs[0].environments.length === 1 &&
      orgs[0].environments[0].id === id,
    "Unexpected workspace, role or environment count.",
  );
  const { data: members } = await get(`/dashboard/organizations/${id}/members`);
  check(
    members.length === 1 &&
      members[0].id === user.id &&
      members[0].role === "admin",
    "Unexpected account or permissions.",
  );
  return user.id as string;
}

async function quota(
  page: Page,
  { origin, credentials }: Installation,
  create: boolean,
) {
  const id = credentials.environmentId;
  await page.goto(
    `${origin}/organizations/${id}/environments/${id}/environments`,
  );
  await page.getByRole("button", { name: "Usage limits", exact: true }).click();
  const panel = page.getByRole("region", { name: "Environment usage limits" });
  const field = panel.getByLabel("Maximum retained videos");
  if (create) {
    await field.fill("1");
    await panel.getByRole("button", { name: "Save limits" }).click();
    await panel
      .getByText("Environment limits saved.", { exact: true })
      .waitFor();
  }
  check(
    (await field.inputValue()) === "1",
    "Expected the saved one-video limit.",
  );
  await page.goto(origin + "/");
  await page
    .getByRole("heading", { name: "Video library", exact: true })
    .waitFor();
}

async function upload(
  page: Page,
  file: string,
  { origin, s3Origin }: Installation,
) {
  await page.getByRole("button", { name: "Upload video", exact: true }).click();
  await page.getByLabel("Video title").fill("Standalone video");
  const isPut = (response: BrowserResponse) =>
    response.request().method() === "PUT" &&
    new URL(response.url()).origin === s3Origin;
  const [create, part] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url() === origin + "/v1/uploads" &&
        response.request().method() === "POST",
    ),
    page.waitForResponse(isPut, { timeout: 45000 }),
    page.locator("input[type=file]").first().setInputFiles(file),
  ]);
  check(
    create.status() === 201 && part.ok(),
    "Upload reservation or S3 PUT failed.",
  );
  check(
    (await part.headerValue("access-control-allow-origin")) === origin &&
      (await part.headerValue("etag")),
    "S3 did not return the expected dashboard origin and ETag.",
  );
  return (await create.json()).assetId as string;
}

async function verifyAsset(
  { origin, credentials }: Installation,
  asset: string,
) {
  const authorization = "Bearer " + credentials.apiKey;
  const deadline = Date.now() + 180000;
  while (true) {
    const { data } = await (
      await http(new URL("/v1/assets", origin), 200, {
        headers: { authorization },
      })
    ).json();
    check(
      data.length === 1 && data[0].id === asset,
      "Unexpected video ID or count.",
    );
    if (data[0].status === "ready") break;
    check(
      ["uploading", "processing", "queued", "waiting"].includes(data[0].status),
      "Encoding failed or returned an unexpected state.",
    );
    check(
      Date.now() < deadline,
      "Video did not become ready in 180s. Check worker, storage and available scratch space.",
    );
    await pause(1000);
  }
  const denial = await http(new URL("/v1/uploads", origin), 409, {
    method: "POST",
    headers: {
      authorization,
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
    },
    body: JSON.stringify({
      filename: "excess.mp4",
      title: "Over quota",
      contentType: "video/mp4",
      sizeBytes: 1024,
    }),
  });
  check(
    (await denial.json()).code === "ENVIRONMENT_VIDEO_LIMIT",
    "Unexpected excess upload refusal.",
  );
}

async function signedVideo(sdk: Orilla, asset: string) {
  const key = await sdk.signingKeys.create();
  const { id } = await sdk.assets.createPlaybackId(asset, "signed");
  return {
    playbackId: id,
    keyId: key.id,
    token: await signPlaybackToken(id, key),
  };
}

async function media(master: URL) {
  async function next(parent: URL, tag: string) {
    const body = await (await http(parent, 200)).text();
    const child = body
      .split(/\r?\n/)
      .find((line) => line.trim() && !line.startsWith("#"));
    check(
      body.startsWith("#EXTM3U") && body.includes(tag) && child,
      "Invalid HLS manifest.",
    );
    const result = new URL(child, parent);
    check(result.origin === master.origin, "Unexpected media origin.");
    return result;
  }
  const variant = await next(master, "#EXT-X-STREAM-INF");
  const segment = await next(variant, "#EXTINF");
  for (const url of [master, variant, segment])
    await http(new URL(url.pathname, url), 401);
  const bytes = Buffer.from(await (await http(segment, 200)).arrayBuffer());
  check(bytes.length > 100, "Empty media segment.");
  const range = await http(segment, 206, { headers: { Range: "bytes=8-39" } });
  check(
    range.headers.get("content-range") === `bytes 8-39/${bytes.length}` &&
      Buffer.from(await range.arrayBuffer()).equals(bytes.subarray(8, 40)),
    "Incorrect media byte range.",
  );
  await http(segment, 416, { headers: { Range: `bytes=${bytes.length}-` } });
  return { sha256: createHash("sha256").update(bytes).digest("hex"), segment };
}

export async function exercise(
  browser: Browser,
  fixture: Installation,
  file: string,
  step: Step,
  previous?: Snapshot,
  revoke = false,
): Promise<Snapshot> {
  const { origin, s3Origin, credentials } = fixture;
  const sdk = new Orilla({
    baseURL: origin,
    tokenId: credentials.tokenId,
    tokenSecret: credentials.tokenSecret,
  });
  const context = await browser.newContext({ serviceWorkers: "block" });
  context.setDefaultTimeout(20000);
  let external = false;
  await context.route(
    (url) =>
      /^https?:$/.test(url.protocol) &&
      ![origin, s3Origin].includes(url.origin),
    (route) => {
      external = true;
      return route.abort();
    },
  );
  try {
    const page = await context.newPage();
    const user = await step(
      "Dashboard login, environment and permissions",
      async () => {
        const id = await login(page, fixture);
        check(
          !previous || previous.user === id,
          "Administrator identity changed.",
        );
        return id;
      },
    );
    await step("Local quota administration", () =>
      quota(page, fixture, !previous),
    );
    const asset =
      previous?.asset ??
      (await step("Browser multipart PUT and CORS", () =>
        upload(page, file, fixture),
      ));
    await step("Ready video, unique inventory and quota denial", () =>
      verifyAsset(fixture, asset),
    );
    const { playbackId, keyId, token } =
      previous ??
      (await step("Issue signed playback ID", () => signedVideo(sdk, asset)));
    const master = new URL(sdk.media.hlsURL(playbackId, token));
    const { sha256, segment } = await step(
      "HLS, authorization, byte ranges and segment digest",
      async () => {
        const result = await media(master);
        check(
          !previous || previous.sha256 === result.sha256,
          "Segment digest changed.",
        );
        return result;
      },
    );
    await step("Signed browser playback advances", async () => {
      // Play with no dashboard session so cookie-based access cannot mask a broken grant.
      await context.clearCookies();
      const player = await context.newPage();
      const embed = new URL(sdk.media.embedURL(playbackId, token));
      embed.searchParams.set("autoplay", "true");
      embed.searchParams.set("muted", "true");
      await player.goto(embed.href);
      const start = await player
        .locator("video")
        .first()
        .evaluate((video: HTMLVideoElement) => video.currentTime);
      await player.waitForFunction(
        (at) => (document.querySelector("video")?.currentTime ?? 0) > at + 1,
        start,
      );
      check(!external, "Unexpected external browser request.");
      await player.close();
    });
    if (revoke)
      await step(
        "Revoke signed playback and reject old segment URL",
        async () => {
          await sdk.assets.deletePlaybackId(asset, playbackId);
          await http(master, 404);
          await http(segment, 404);
          await sdk.signingKeys.delete(keyId);
        },
      );
    return { user, asset, playbackId, keyId, token, sha256 };
  } finally {
    await context.close();
  }
}
