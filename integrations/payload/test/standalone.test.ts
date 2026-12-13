import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import { Orilla, uploadFile } from "@orilla-video/sdk";
import { fixture, origin } from "./fixture.js";

// Explicit opt-in. Only run in a fresh disposable local installer checkout.
test(
  "standalone Core upload, draft, signed HLS and reference removal",
  {
    skip: process.env.ORILLA_PAYLOAD_DRILL !== "1",
    timeout: 180000,
  },
  async (t) => {
    const dir = "../../.local/orilla/";
    const state = JSON.parse(await readFile(dir + "credentials.json", "utf8"));
    const local = (await readFile(dir + "compose.env", "utf8")).match(
      /^PUBLIC_URL=(http:\/\/127\.0\.0\.1:\d+)$/m,
    )?.[1];
    if (!local) throw new Error("Use the loopback installer.");
    const core = new Orilla({
      baseURL: local,
      tokenId: state.tokenId,
      tokenSecret: state.tokenSecret,
    });
    const identity = await core.whoami();
    assert.ok(identity.environment_id === state.environmentId);
    const key = await core.signingKeys.create();
    t.after(() => core.signingKeys.delete(key.id));
    const { instance, invoke, auth } = await fixture(t, {
      core,
      environmentId: state.environmentId,
      signingKey: key,
    });
    async function request(body: object) {
      const result = await invoke(body);
      const data = await result.json();
      if (!result.ok)
        throw new Error(
          "Video request failed: " + result.status + " " + data.message,
        );
      return data;
    }
    const source = execFileSync("ffmpeg", [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=24",
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-threads",
      "1",
      "-pix_fmt",
      "yuv420p",
      "-f",
      "mp4",
      "-movflags",
      "frag_keyframe+empty_moov",
      "pipe:1",
    ]);
    const upload = await request({
      action: "upload",
      title: "Payload smoke.mp4",
    });
    t.after(async () => {
      const mine = await core.uploads.retrieve(upload.id);
      if (mine.asset_id) await core.assets.delete(mine.asset_id);
      else if (mine.status === "waiting") await core.uploads.cancel(upload.id);
    });
    assert.ok(new URL(upload.url).origin === local);
    let progress = 0;
    await uploadFile(upload.url, source, {
      onProgress: (n) => {
        progress = n;
      },
      fetch: (url, init) =>
        fetch(url, { ...init, headers: { ...init?.headers, Origin: origin } }),
    });
    assert.equal(progress, source.byteLength);
    const { id } = await request({ action: "resolve", uploadId: upload.id });
    assert.equal((await core.uploads.retrieve(upload.id)).asset_id, id);

    const doc = await instance.create({
      ...auth,
      draft: true,
      data: { title: "Sample", video: id, _status: "draft" },
    });
    assert.equal(doc.video, id);
    const inspect = { action: "inspect", assetId: id, documentId: doc.id };
    let video = await request(inspect);
    const deadline = Date.now() + 120000;
    while (video.status === "preparing" && Date.now() < deadline) {
      await pause(1000);
      video = await request(inspect);
    }
    assert.equal(video.status, "ready");
    const url = new URL(video.preview.url);
    assert.ok(url.origin === local && url.searchParams.has("token"));
    const hls = await fetch(url);
    assert.ok(hls.ok && (await hls.text()).startsWith("#EXTM3U"));
    url.search = "";
    assert.ok(!(await fetch(url)).ok);
    const saved = await instance.update({
      ...auth,
      id: doc.id,
      data: { video: id, _status: "published" },
    });
    const reloaded = await instance.findByID({ ...auth, id: saved.id });
    assert.equal(reloaded.video, id);
    await instance.update({ ...auth, id: doc.id, data: { video: null } });
    assert.equal((await core.assets.retrieve(id)).status, "ready");
  },
);
