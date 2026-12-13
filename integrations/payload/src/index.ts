import {
  OrillaAPIError,
  signPlaybackToken,
  type Orilla,
  type CreatedSigningKey,
} from "@orilla-video/sdk";
import {
  APIError,
  docAccessOperation,
  type Endpoint,
  type PayloadRequest,
  type TextField,
} from "payload";

export interface VideoOptions {
  collection: string;
  name?: string;
  label?: string;
  /** Exact browser origin of the Payload admin. */
  origin: string;
  core: Orilla;
  environmentId: string;
  signingKey: Pick<CreatedSigningKey, "id" | "private_key">;
  /** Explicit grant for the configured environment's entire video library. */
  canUse: (req: PayloadRequest) => boolean | Promise<boolean>;
}

class VideoError extends APIError {}
const error = (message: string, status: number) =>
  new VideoError(message, status, null, true);
function resource(id: unknown): string {
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id))
    throw error("Invalid video identifier.", 400);
  return id;
}

function failure(reason: unknown) {
  if (reason instanceof VideoError) return reason;
  if (reason instanceof OrillaAPIError && reason.status === 404)
    return error("Video unavailable in this environment.", 404);
  return error("Unable to reach the video library.", 502);
}

function response(data: object, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

/** A top-level field and its collection-scoped admin endpoint. */
export function orillaVideo(options: VideoOptions): {
  field: TextField;
  endpoint: Endpoint;
} {
  const {
    core,
    collection,
    name = "video",
    origin,
    environmentId,
    signingKey,
    canUse,
  } = options;
  if (
    !/^https?:\/\//.test(origin) ||
    new URL(origin).origin !== origin ||
    !environmentId ||
    !signingKey.id ||
    !signingKey.private_key ||
    !/^[A-Za-z][\w-]*$/.test(name)
  )
    throw new Error("Invalid Orilla video field configuration.");

  async function authorize(req: PayloadRequest, documentId?: number | string) {
    if (!req.user || !(await canUse(req)))
      throw error("Video access denied.", 403);
    const operation = documentId === undefined ? "create" : "update";
    const permissions = await docAccessOperation({
      collection: req.payload.collections[collection],
      req,
      id: documentId,
    });
    const field =
      permissions.fields === true ? true : permissions.fields?.[name];
    if (
      !permissions[operation] ||
      !(field === true || field?.[operation]) ||
      (documentId !== undefined &&
        (!permissions.read || !(field === true || field?.read)))
    )
      throw error("Video access denied.", 403);
    if ((await core.whoami()).environment_id !== environmentId)
      throw error("Video environment mismatch.", 403);
  }

  const field: TextField = {
    type: "text",
    name,
    label: options.label ?? "Video",
    admin: {
      components: {
        Field: {
          path: "@orilla-video/payload-dev/client#VideoField",
          clientProps: {
            endpoint: "/" + collection + "/orilla-" + name,
            label: options.label ?? "Video",
          },
        },
      },
    },
    hooks: {
      // Runs even when Payload skips ordinary validation for a draft.
      beforeChange: [
        async ({ value, previousValue, originalDoc, operation, req, data }) => {
          if (value === undefined) {
            if (data?._status !== "published" || !previousValue)
              return undefined;
            value = previousValue;
          }
          try {
            if ((value === null || value === "") && !previousValue) return null;
            if (operation === "update" && !originalDoc?.id)
              throw error("Video access denied.", 403);
            await authorize(
              req,
              operation === "update" ? originalDoc?.id : undefined,
            );
            if (value === null || value === "") return null;
            const asset = await core.assets.retrieve(resource(value));
            if (asset.id !== value) throw error("Video unavailable.", 404);
            const versions =
              req.payload.collections[collection].config.versions;
            const draft =
              versions && versions.drafts && data?._status === "draft";
            if (!draft && asset.status !== "ready")
              throw error("The video must be ready before publication.", 400);
            return asset.id;
          } catch (reason) {
            throw failure(reason);
          }
        },
      ],
    },
  };

  const endpoint: Endpoint = {
    path: "/orilla-" + name,
    method: "post",
    handler: async (req) => {
      try {
        if (
          req.headers.get("origin") !== origin ||
          !req.headers.get("content-type")?.startsWith("application/json")
        )
          throw error("Video access denied.", 403);
        const input = await req.json?.().catch(() => null);
        if (!input || typeof input !== "object" || Array.isArray(input))
          throw error("Invalid request.", 400);
        const id = input.documentId;
        if (id !== undefined && !(Number.isSafeInteger(id) && id > 0))
          resource(id);
        await authorize(req, id);
        switch (input.action) {
          case "list": {
            const page = input.page ?? 1;
            if (!Number.isSafeInteger(page) || page < 1 || page > 10000)
              throw error("Invalid page.", 400);
            const { data } = await core.assets.list({ page, limit: 20 });
            return response({
              items: data.map(({ id, status, meta }) => ({
                id,
                status,
                title: meta?.title || id,
              })),
            });
          }
          case "upload": {
            const title =
              typeof input.title === "string"
                ? input.title.trim().slice(0, 200)
                : "";
            if (!title) throw error("Select a video file.", 400);
            const upload = await core.uploads.create({
              cors_origin: origin,
              timeout: 900,
              new_asset_settings: {
                playback_policies: ["signed"],
                meta: { title },
              },
            });
            if (!upload.url) throw error("Upload unavailable.", 502);
            return response({ id: upload.id, url: upload.url });
          }
          case "resolve": {
            const upload = await core.uploads.retrieve(
              resource(input.uploadId),
            );
            if (upload.status !== "asset_created" || !upload.asset_id)
              throw error("Upload did not produce a video.", 409);
            return response({ id: upload.asset_id });
          }
          case "inspect": {
            const asset = await core.assets.retrieve(resource(input.assetId));
            if (asset.id !== input.assetId)
              throw error("Video unavailable.", 404);
            if (asset.status !== "ready")
              return response({ status: asset.status });
            const playback =
              asset.playback_ids.find((p) => p.policy === "signed") ??
              asset.playback_ids.find((p) => p.policy === "public");
            if (!playback) return response({ status: asset.status });
            const token =
              playback.policy === "signed"
                ? await signPlaybackToken(playback.id, signingKey, {
                    expiresIn: 300,
                  })
                : undefined;
            return response({
              status: asset.status,
              preview: {
                playbackId: playback.id,
                url: core.media.hlsURL(playback.id, token),
              },
            });
          }
          default:
            throw error("Unknown video action.", 400);
        }
      } catch (reason) {
        const err = failure(reason);
        return response({ message: err.message }, err.status);
      }
    },
  };
  return { field, endpoint };
}
