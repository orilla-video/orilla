import { test } from "node:test";
import assert from "node:assert/strict";
import { Orilla } from "@orilla-video/sdk";
import { fixture } from "./fixture.js";

// The Payload database and hooks are real. Stub only the SDK transport to
// exercise otherwise hard-to-schedule transitions and error responses.
test("Payload permissions, drafts, processing, failure and environment isolation", async (t) => {
  let status = "preparing",
    environment = "one";
  const calls: string[] = [];
  const core = new Orilla({
    baseURL: "https://core.example.test",
    tokenId: "fixture",
    tokenSecret: "fixture",
    fetch: async (input, init) => {
      const { pathname } = new URL(String(input));
      calls.push(init?.method + " " + pathname);
      if (pathname === "/system/v1/whoami")
        return Response.json({ data: { environment_id: environment } });
      const asset = {
        id: "sample",
        status,
        playback_ids: [{ id: "view", policy: "public" }],
        meta: { title: "Synthetic example" },
      };
      if (pathname === "/video/v1/assets/sample")
        return Response.json({ data: asset });
      if (pathname === "/video/v1/assets")
        return Response.json({ data: [asset] });
      return Response.json(
        { error: { type: "not_found", messages: ["private-error"] } },
        { status: 404 },
      );
    },
  });
  const { instance, invoke, user, reader, auth } = await fixture(t, {
    core,
    environmentId: "one",
    signingKey: { id: "test", private_key: "unused" },
  });
  const list = { action: "list" };
  const inspect = { action: "inspect", assetId: "sample" };
  for (const action of ["list", "inspect", "upload", "resolve"]) {
    assert.equal((await invoke({ action }, null)).status, 403);
    assert.equal((await invoke({ action }, reader)).status, 403);
    assert.equal(
      (await invoke({ action }, user, "https://other.example.test")).status,
      403,
    );
  }
  await assert.rejects(
    instance.create({
      ...auth,
      user: reader,
      data: { title: "Blocked", video: "sample" },
    }),
  );
  assert.equal(calls.length, 0);
  environment = "two";
  assert.equal((await invoke(inspect)).status, 403);
  await assert.rejects(
    instance.create({
      ...auth,
      draft: true,
      data: { title: "Wrong", video: "sample" },
    }),
    /environment mismatch/,
  );
  assert.ok(calls.every((c) => c.endsWith("/whoami")));
  environment = "one";
  const choices = await invoke(list);
  assert.equal(choices.headers.get("cache-control"), "private, no-store");
  assert.deepEqual((await choices.json()).items, [
    { id: "sample", title: "Synthetic example", status: "preparing" },
  ]);
  const missing = await invoke({ action: "inspect", assetId: "missing" });
  assert.equal(missing.status, 404);
  assert.ok(!(await missing.text()).includes("private-error"));
  await assert.rejects(
    instance.create({
      ...auth,
      draft: true,
      data: {
        title: "Invalid",
        video: "https://core.example.test/stream?id=fake",
      },
    }),
    /Invalid video identifier/,
  );
  const draft = await instance.create({
    ...auth,
    draft: true,
    data: { title: "Draft", video: "sample", _status: "draft" },
  });
  const doc = { ...auth, id: draft.id };
  assert.equal(
    (await instance.findByID({ ...doc, draft: true })).video,
    "sample",
  );
  const query = { ...inspect, documentId: draft.id };
  assert.deepEqual(await (await invoke(query)).json(), { status: "preparing" });
  const publish = () =>
    instance.update({ ...doc, data: { _status: "published" } });
  await assert.rejects(publish(), /must be ready/);
  status = "errored";
  assert.deepEqual(await (await invoke(query)).json(), { status: "errored" });
  await assert.rejects(publish(), /must be ready/);
  status = "ready";
  assert.deepEqual((await (await invoke(query)).json()).preview, {
    playbackId: "view",
    url: "https://core.example.test/stream/view.m3u8",
  });
  const published = await publish();
  assert.equal(published.video, "sample");
  await instance.update({ ...doc, data: { video: "sample" } });
  assert.equal((await instance.findByID(doc)).video, "sample");
  const other = await instance.create({
    ...auth,
    data: { title: "Second", video: "sample" },
  });
  await instance.update({ ...doc, data: { video: null } });
  assert.equal((await instance.findByID(doc)).video, null);
  assert.equal(
    (await instance.findByID({ ...auth, id: other.id })).video,
    "sample",
  );
  assert.ok(calls.every((c) => c.startsWith("GET ")));
  const config = instance.collections.articles.config;
  config.access.update = () => ({ id: { equals: other.id } });
  assert.equal((await invoke(query)).status, 403);
  assert.equal((await invoke({ ...query, documentId: other.id })).status, 200);
});
