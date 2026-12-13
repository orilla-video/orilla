import { createHash } from "node:crypto";
import {
  CreateMultipartUploadCommand,
  ListMultipartUploadsCommand,
  ListPartsCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { initialOverlays } from "../../../../../packages/core/assets/overlays.js";
import type { OverlayInput } from "../../../../../packages/contracts/mux.js";
import { transaction } from "../../../../../packages/core/infrastructure/db.js";
import { config } from "../../../../../packages/core/infrastructure/config.js";
import {
  s3,
  s3Public,
} from "../../../../../packages/core/infrastructure/storage.js";
import type { Upload } from "../../../../../packages/core/types.js";
import {
  uploadAcceptsBytes,
  cancelTrackUpload,
} from "../tracks/track-upload-service.js";
import { completeNativeUpload } from "./native-upload-service.js";
import {
  reserveUploadRecord,
  cancelUploadRecord,
  type CreateUploadRequest,
} from "./upload-repository.js";
import { apiError } from "../../shared/auth.js";

export async function reserveUpload(
  tenantId: string,
  request: CreateUploadRequest,
  idempotencyKey: string,
) {
  let overlays: OverlayInput[];
  try {
    overlays = initialOverlays(request.overlays);
  } catch {
    throw apiError(400, "invalid_parameters", "Check the watermarks.");
  }
  const requestHash = createHash("sha256")
    .update(JSON.stringify(request))
    .digest("hex");
  return reserveUploadRecord(
    tenantId,
    request,
    idempotencyKey,
    requestHash,
    overlays,
  );
}

export async function ensureMultipart(id: string): Promise<Upload> {
  return transaction(async (db) => {
    const identity = await db.query(
      "SELECT asset_id FROM uploads WHERE id=$1",
      [id],
    );
    // Lock the asset before its upload so lifecycle transitions keep their lock order.
    await db.query("SELECT status FROM assets WHERE id=$1 FOR UPDATE", [
      identity.rows[0].asset_id,
    ]);
    const result = await db.query<Upload>(
      "SELECT * FROM uploads WHERE id=$1 FOR UPDATE",
      [id],
    );
    const upload = result.rows[0];
    if (
      !(await uploadAcceptsBytes(upload, db)) ||
      !["creating", "uploading"].includes(upload.status) ||
      new Date(upload.expires_at).getTime() <= Date.now()
    )
      throw apiError(409, "UPLOAD_CLOSED", "The session is closed.");
    if (upload.s3_id) return upload;
    const list = await s3.send(
      new ListMultipartUploadsCommand({
        Bucket: config.bucket,
        Prefix: upload.object_key,
      }),
    );
    const existing = list.Uploads?.find((x) => x.Key === upload.object_key);
    const s3Id =
      existing?.UploadId ??
      (
        await s3.send(
          new CreateMultipartUploadCommand({
            Bucket: config.bucket,
            Key: upload.object_key,
            ContentType: "application/octet-stream",
            Metadata: { upload: upload.id, asset: upload.asset_id },
          }),
        )
      ).UploadId;
    if (!s3Id) throw new Error("S3 creation failed");
    return (
      await db.query<Upload>(
        "UPDATE uploads SET s3_id=$2,status='uploading' WHERE id=$1 RETURNING *",
        [id, s3Id],
      )
    ).rows[0];
  });
}

export interface UploadSigningRequest {
  method: string;
  key: string;
  uploadId?: string;
  partNumber?: number;
}
export async function signUploadOperation(
  upload: Upload,
  request: UploadSigningRequest,
  base: string,
  authorization: string,
) {
  const active = await uploadAcceptsBytes(upload);
  if (
    upload.status !== "uploading" ||
    new Date(upload.expires_at).getTime() <= Date.now() ||
    !active
  )
    throw apiError(409, "UPLOAD_CLOSED", "The upload session is closed.");
  if (
    request.key !== upload.object_key ||
    (request.uploadId && request.uploadId !== upload.s3_id)
  )
    throw apiError(403, "UPLOAD_SCOPE", "Operation outside this session.");
  const common = {
    Bucket: config.bucket,
    Key: upload.object_key,
    UploadId: upload.s3_id!,
  };
  if (request.method === "POST" && !request.uploadId)
    return {
      url: `${config.publicUrl}${base}/${upload.id}/s3-create`,
      key: upload.object_key,
      headers: { Authorization: authorization },
    };
  let url: string;
  if (request.method === "PUT" && request.uploadId && request.partNumber) {
    if (
      request.partNumber >
      Math.ceil(Number(upload.size_bytes) / config.partSize)
    )
      throw apiError(400, "PART_RANGE", "Invalid part.");
    const bytes = Math.min(
      config.partSize,
      Number(upload.size_bytes) - (request.partNumber - 1) * config.partSize,
    );
    url = await getSignedUrl(
      s3Public,
      new UploadPartCommand({
        ...common,
        PartNumber: request.partNumber,
        ContentLength: bytes,
      }),
      { expiresIn: 900, signableHeaders: new Set(["content-length"]) },
    );
  } else if (request.method === "GET" && request.uploadId)
    url = await getSignedUrl(s3Public, new ListPartsCommand(common), {
      expiresIn: 900,
    });
  else if (request.method === "POST" && request.uploadId)
    url = await getSignedUrl(
      s3Public,
      new CompleteMultipartUploadCommand(common),
      { expiresIn: 900 },
    );
  else if (request.method === "DELETE" && request.uploadId)
    url = await getSignedUrl(
      s3Public,
      new AbortMultipartUploadCommand(common),
      {
        expiresIn: 900,
      },
    );
  else throw apiError(400, "INVALID_OPERATION", "Invalid operation.");
  return { url, key: upload.object_key };
}

export async function completeUpload(upload: Upload) {
  if (upload.status === "completed") {
    if (upload.track_id) await completeNativeUpload(upload);
    return;
  }
  if (
    upload.status !== "uploading" ||
    new Date(upload.expires_at).getTime() < Date.now()
  )
    throw apiError(409, "UPLOAD_CLOSED", "The session is closed.");
  let object;
  try {
    object = await s3.send(
      new HeadObjectCommand({ Bucket: config.bucket, Key: upload.object_key }),
    );
  } catch {
    throw apiError(409, "UPLOAD_INCOMPLETE", "The upload is not complete yet.");
  }
  if (
    object.ContentLength !== Number(upload.size_bytes) ||
    object.Metadata?.upload !== upload.id
  )
    throw apiError(
      422,
      "SIZE_MISMATCH",
      "The final file does not match the session.",
    );
  await completeNativeUpload(upload);
}

export async function cancelUpload(upload: Upload) {
  if (upload.track_id) return cancelTrackUpload(upload);
  return cancelUploadRecord(upload);
}
