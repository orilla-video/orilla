import { createRoot } from "react-dom/client";
import { EnvironmentQuotas } from "../../../apps/web/src/features/administration/EnvironmentQuotas";
import "../../../apps/web/src/app/styles/index.css";

createRoot(document.getElementById("root")!).render(
  <main style={{ maxWidth: 1200, margin: "0 auto", padding: 16 }}>
    <EnvironmentQuotas
      environmentId="fixture"
      canEdit={!new URLSearchParams(location.search).has("readonly")}
    />
  </main>,
);
