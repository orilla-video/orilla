export { VideoPlayer } from "../../../../../packages/player/src/VideoPlayer";
import type { Playback as PlayerPlayback } from "../../../../../packages/player/src/VideoPlayer";
export type Playback = PlayerPlayback & {
  expiresAt: string;
};
