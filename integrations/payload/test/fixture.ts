import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  buildConfig,
  createLocalReq,
  getPayload,
  type TypedUser,
} from "payload";
import { sqliteAdapter } from "@payloadcms/db-sqlite";
import type { VideoOptions } from "../src/index.js";
import { articles } from "../example/articles.js";

export const origin = "http://127.0.0.1:3051";
export async function fixture(
  t: TestContext,
  options: Pick<VideoOptions, "core" | "signingKey" | "environmentId">,
) {
  const root = await mkdtemp(join(tmpdir(), "payload-video-"));
  const config = articles({
    ...options,
    origin,
    canUse: (req) => req.user?.email === "editor@example.test",
  });
  const instance = await getPayload({
    key: randomUUID(),
    config: buildConfig({
      secret: randomBytes(32).toString("hex"),
      telemetry: false,
      typescript: { autoGenerate: false },
      admin: { disable: true, importMap: { autoGenerate: false } },
      db: sqliteAdapter({
        client: { url: "file:" + join(root, "fixture.db") },
        push: true,
      }),
      collections: [{ slug: "users", auth: true, fields: [] }, config],
    }),
  }).catch(async (err) => {
    await rm(root, { recursive: true, force: true });
    throw err;
  });
  t.after(async () => {
    await instance.destroy();
    await rm(root, { recursive: true, force: true });
  });
  const account = async (email: string) => {
    const user = await instance.create({
      collection: "users",
      data: { email, password: randomBytes(32).toString("hex") },
    });
    return { ...user, collection: "users" };
  };
  const user = await account("editor@example.test");
  const reader = await account("reader@example.test");
  if (!config.endpoints) throw new Error("Missing video endpoint.");
  const endpoint = config.endpoints[0];
  const invoke = async (
    body: object,
    actor: TypedUser | null = user,
    browser = origin,
  ) => {
    const req = await createLocalReq(
      {
        user: actor ?? undefined,
        req: {
          headers: new Headers({
            "Content-Type": "application/json",
            Origin: browser,
          }),
          json: async () => body,
        },
      },
      instance,
    );
    return endpoint.handler(req);
  };
  return {
    instance,
    invoke,
    reader,
    user,
    auth: { collection: "articles", user, overrideAccess: false } as const,
  };
}
