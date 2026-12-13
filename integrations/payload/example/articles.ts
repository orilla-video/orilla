import { type Access, type CollectionConfig } from "payload";
import { orillaVideo, type VideoOptions } from "@orilla-video/payload-dev";

export function articles(
  options: Omit<VideoOptions, "collection">,
): CollectionConfig {
  const video = orillaVideo({ ...options, collection: "articles" });
  const edit: Access = ({ req }) => (req.user ? options.canUse(req) : false);
  return {
    slug: "articles",
    versions: { drafts: true },
    access: {
      create: edit,
      update: edit,
      read: edit,
      delete: edit,
      readVersions: edit,
    },
    fields: [{ name: "title", type: "text", required: true }, video.field],
    endpoints: [video.endpoint],
  };
}
