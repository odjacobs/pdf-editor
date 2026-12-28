/// Media: the engine's part of audio and video: the clips a document carries or points to, playing them and adding new ones.
import type { EngineContext } from "./context";
import type { MediaApi } from "./media-types";

export function mediaApi(_ctx: EngineContext): MediaApi {
  return {};
}
