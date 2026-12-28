/// Actions: the engine's part of batch actions: a list of steps run on one document or many.
import type { EngineContext } from "./context";
import type { ActionsApi } from "./actions-types";

export function actionsApi(_ctx: EngineContext): ActionsApi {
  return {};
}
