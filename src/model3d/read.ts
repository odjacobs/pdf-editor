/// Reading a model of either kind into a scene.
import { readPrc } from "./prc";
import { ModelError, type Scene } from "./scene";
import { readU3d } from "./u3d";

/** The scene a model's file describes. Throws ModelError, with a message fit to show, for one that cannot be read. */
export function readModel(format: string, bytes: Uint8Array): Scene {
  if (format === "U3D") return readU3d(bytes);
  if (format === "PRC") return readPrc(bytes);
  throw new ModelError("This 3D model is stored in a way this app cannot read");
}
