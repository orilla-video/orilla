import { createRoot } from "react-dom/client";
import { StrictMode, useState } from "react";
import {
  OrillaPlayer,
  type Playback,
} from "../../../packages/player/src/index.js";
let resolveRenew: (value: boolean) => void = () => {};
const renew = () =>
  new Promise<boolean>((resolve) => {
    resolveRenew = resolve;
    window.playerHarness.renewRequested = true;
  });
declare global {
  interface Window {
    playerHarness: {
      setDescriptor: (descriptor: Playback) => void;
      resolveRenew: (value: boolean) => void;
      renewRequested: boolean;
      submissions: number;
      playbackErrors: number;
      mediaNode?: HTMLVideoElement | null;
      setMounted: (value: boolean) => void;
      setAnalyticsEnabled: (value: boolean) => void;
    };
  }
}
window.playerHarness = {
  setDescriptor: () => {},
  resolveRenew: (value) => resolveRenew(value),
  renewRequested: false,
  submissions: 0,
  playbackErrors: 0,
  setMounted: () => {},
  setAnalyticsEnabled: () => {},
};
function Fixture() {
  const [descriptor, setDescriptor] = useState<Playback>();
  const [mounted, setMounted] = useState(true),
    [enabled, setEnabled] = useState(true);
  window.playerHarness.setDescriptor = setDescriptor;
  window.playerHarness.setMounted = setMounted;
  window.playerHarness.setAnalyticsEnabled = setEnabled;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        window.playerHarness.submissions++;
      }}
    >
      {descriptor && mounted && (
        <OrillaPlayer
          descriptor={descriptor}
          analytics={enabled ? undefined : false}
          renew={renew}
          onPlaybackError={() => window.playerHarness.playbackErrors++}
          onMediaReady={(node) => {
            window.playerHarness.mediaNode = node;
          }}
        />
      )}
    </form>
  );
}
createRoot(document.getElementById("root")!).render(
  new URLSearchParams(location.search).has("strict") ? (
    <StrictMode>
      <Fixture />
    </StrictMode>
  ) : (
    <Fixture />
  ),
);
