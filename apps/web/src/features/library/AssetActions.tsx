import {
  Watermarks,
  validateWatermarks,
  type OverlayInput,
} from "./Watermarks";
import { TestMode } from "./TestMode";
import {
  ResolutionSelect,
  type ResolutionTier,
} from "../../shared/ui/ResolutionSelect";
import { AudioNormalization } from "./AudioNormalization";
import { useRef, useState, type FormEvent } from "react";
import { api } from "../../shared/api/asset-client";
import type { Asset } from "../../../../../packages/contracts/library";

export function ImportVideo({
  apiKey,
  onBusy,
  onCreated,
}: {
  apiKey: string;
  onBusy: (busy: boolean) => void;
  onCreated: (asset: Asset) => void;
}) {
  const [url, setUrl] = useState(""),
    [title, setTitle] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [resolution, setResolution] = useState<ResolutionTier>("1080p");
  const [normalizeAudio, setNormalizeAudio] = useState(false);
  const [testMode, setTestMode] = useState(false);
  const [watermarks, setWatermarks] = useState<OverlayInput[]>([]);
  const attempts = useRef(new Map<string, string>());
  async function submit(event: FormEvent) {
    event.preventDefault();
    let overlays: OverlayInput[];
    try {
      overlays = validateWatermarks(watermarks);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Check the images.");
      return;
    }
    setBusy(true);
    onBusy(true);
    setError("");
    const body = JSON.stringify({
      url: url.trim(),
      title: title.trim(),
      max_resolution_tier: resolution,
      test: testMode,
      normalize_audio: normalizeAudio,
      overlays,
    });
    if (!attempts.current.has(body))
      attempts.current.set(body, crypto.randomUUID());
    try {
      const asset = await api<Asset>(apiKey, "/v1/assets/import", {
        method: "POST",
        headers: { "Idempotency-Key": attempts.current.get(body)! },
        body,
        signal: AbortSignal.timeout(30000),
      });
      onCreated(asset);
    } catch (cause) {
      setError(
        cause instanceof TypeError ||
          (cause instanceof Error && cause.name === "TimeoutError")
          ? "Could not confirm the import. Check your connection and try again."
          : cause instanceof Error
            ? cause.message
            : "Could not start the import. Try again.",
      );
    } finally {
      setBusy(false);
      onBusy(false);
    }
  }
  return (
    <section
      className="upload-section import-section"
      aria-labelledby="import-heading"
    >
      <div className="upload-heading">
        <div>
          <h2 id="import-heading">Import a video by URL</h2>
          <p>
            Use a direct file link. The server will download it and prepare it
            for playback.
          </p>
        </div>
      </div>
      <form className="stack-form import-form" onSubmit={submit}>
        <label>
          File URL
          <input
            autoFocus
            type="url"
            required
            maxLength={8192}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://example.com/video.mp4"
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            aria-describedby="import-help"
          />
        </label>
        <label>
          Imported video title
          <input
            maxLength={512}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Imported video"
            disabled={busy}
          />
        </label>
        <ResolutionSelect
          value={resolution}
          onChange={setResolution}
          disabled={busy}
        />
        <AudioNormalization
          value={normalizeAudio}
          onChange={setNormalizeAudio}
          disabled={busy}
        />
        <TestMode value={testMode} onChange={setTestMode} disabled={busy} />
        <Watermarks
          value={watermarks}
          onChange={setWatermarks}
          disabled={busy}
        />
        <p id="import-help" className="field-help">
          Public video file up to 5 GiB and 2 hours. Web pages and playlists are
          not supported. The video will appear in your library.
        </p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div>
          <button className="primary" disabled={busy}>
            {busy ? "Starting import…" : "Import video"}
          </button>
        </div>
      </form>
    </section>
  );
}
export function MetadataEditor({
  asset,
  apiKey,
  canWrite,
  onUpdated,
}: {
  asset: Asset;
  apiKey: string;
  canWrite: boolean;
  onUpdated: (asset: Asset) => void;
}) {
  const [editing, setEditing] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  const [fields, setFields] = useState({
    title: asset.title,
    creator_id: asset.meta?.creator_id ?? "",
    external_id: asset.meta?.external_id ?? "",
    passthrough: asset.passthrough ?? "",
  });
  const original = useRef(fields);
  function start() {
    const latest = {
      title: asset.title,
      creator_id: asset.meta?.creator_id ?? "",
      external_id: asset.meta?.external_id ?? "",
      passthrough: asset.passthrough ?? "",
    };
    original.current = latest;
    setFields(latest);
    setError("");
    setMessage("");
    setEditing(true);
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    // Send only changed fields so another editor's unrelated values are not overwritten.
    const meta: Record<string, string> = {};
    for (const key of ["title", "creator_id", "external_id"] as const)
      if (fields[key] !== original.current[key]) meta[key] = fields[key];
    const patch = {
      ...(Object.keys(meta).length ? { meta } : {}),
      ...(fields.passthrough !== original.current.passthrough
        ? { passthrough: fields.passthrough }
        : {}),
    };
    try {
      onUpdated(
        await api<Asset>(apiKey, `/v1/assets/${asset.id}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
      );
      setEditing(false);
      setMessage("Details saved.");
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not save the details. Try again.",
      );
    } finally {
      setBusy(false);
    }
  }
  if (editing)
    return (
      <form
        className="stack-form metadata-form"
        onSubmit={save}
        aria-label="Edit video details"
      >
        <label>
          Title
          <input
            autoFocus
            required
            maxLength={512}
            value={fields.title}
            disabled={busy}
            onChange={(e) => setFields({ ...fields, title: e.target.value })}
          />
        </label>
        <label>
          Creator ID
          <input
            maxLength={128}
            value={fields.creator_id}
            disabled={busy}
            onChange={(e) =>
              setFields({ ...fields, creator_id: e.target.value })
            }
          />
        </label>
        <label>
          External ID
          <input
            maxLength={128}
            value={fields.external_id}
            disabled={busy}
            onChange={(e) =>
              setFields({ ...fields, external_id: e.target.value })
            }
          />
        </label>
        <label>
          Custom reference
          <input
            maxLength={255}
            value={fields.passthrough}
            disabled={busy}
            onChange={(e) =>
              setFields({ ...fields, passthrough: e.target.value })
            }
          />
        </label>
        <p className="field-help">
          These details identify the video in your integrations. Do not include
          sensitive information.
        </p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="row-actions">
          <button className="primary" disabled={busy}>
            {busy ? "Saving…" : "Save details"}
          </button>
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => setEditing(false)}
          >
            Cancel editing
          </button>
        </div>
      </form>
    );
  return (
    <div className="metadata-summary">
      {(asset.meta?.creator_id ||
        asset.meta?.external_id ||
        asset.passthrough) && (
        <dl>
          {asset.meta?.creator_id && (
            <div>
              <dt>Creator ID</dt>
              <dd>{asset.meta.creator_id}</dd>
            </div>
          )}
          {asset.meta?.external_id && (
            <div>
              <dt>External ID</dt>
              <dd>{asset.meta.external_id}</dd>
            </div>
          )}
          {asset.passthrough && (
            <div>
              <dt>Custom reference</dt>
              <dd>{asset.passthrough}</dd>
            </div>
          )}
        </dl>
      )}
      {canWrite && !["deleting", "deleted"].includes(asset.status) && (
        <button className="text-button" onClick={start}>
          Edit details
        </button>
      )}
      {message && (
        <p className="success" role="status">
          {message}
        </p>
      )}
    </div>
  );
}
