import { createRoot } from "react-dom/client";
import { useState } from "react";
import { AssetDetail } from "../../../apps/web/src/features/library/AssetDetail";
import { Status } from "../../../apps/web/src/features/library/Status";
import type {
  Asset,
  AssetProcessing,
} from "../../../packages/contracts/library";
import "../../../apps/web/src/app/styles/index.css";

const asset: Asset = {
  id: "00000000-0000-4000-8000-000000000001",
  title: "Harbor documentary",
  filename: "harbor.mp4",
  status: "processing",
  generation: 1,
  playback_id: "00000000-0000-4000-8000-000000000002",
  duration: null,
  source_size: "104857600",
  created_at: "2026-10-17T20:00:00Z",
  error_code: null,
  variants: [],
};
function Fixture() {
  const [phase, setPhase] = useState<AssetProcessing["phase"] | "legacy">(
    "queued",
  );
  const current: Asset = {
    ...asset,
    processing:
      phase === "legacy"
        ? undefined
        : { phase, checked_at: "2026-10-17T21:00:00Z", last_update_at: null },
  };
  return (
    <main style={{ maxWidth: 1200, margin: "0 auto", padding: 16 }}>
      <nav aria-label="Fixture states">
        {(["queued", "running", "recovering", "legacy"] as const).map(
          (state) => (
            <button type="button" key={state} onClick={() => setPhase(state)}>
              Set {state}
            </button>
          ),
        )}
      </nav>
      <div aria-label="Library status">
        <Status status={current.status} processing={current.processing} />
      </div>
      <AssetDetail
        asset={current}
        apiKey=""
        onClose={() => {}}
        onDeleted={() => {}}
        onCreated={() => {}}
        onUpdated={() => {}}
        canWrite={false}
      />
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
