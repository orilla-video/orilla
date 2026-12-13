import { createRequire } from "node:module";
import { dirname, join } from "node:path";

// Exercise the same hls.js version bundled by the production Video.js adapter.
const adapterRequire = createRequire(
  import.meta.resolve("@videojs/hlsjs-video"),
);
export const hlsFixture = (file: "hls.min.js" | "hls.mjs") =>
  join(dirname(adapterRequire.resolve("hls.js")), file);
