/// Preflight: the engine's part of preflight: checking a document against a profile of print-production rules, and fixing what can be fixed.
import type { EngineContext } from "./context";
import type { PreflightApi } from "./preflight-types";

export function preflightApi(_ctx: EngineContext): PreflightApi {
  return {};
}
