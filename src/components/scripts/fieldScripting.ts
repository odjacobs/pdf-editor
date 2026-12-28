/// What the layer over a page tells the scripts feature about the fields on it.
import type { KeyChange, KeyResult, ScriptedTrigger } from "../../engine/types";

export interface FieldScripting {
  /** The mouse did something over a widget that has a script for it; resolves once the script has run. */
  event(page: number, id: number, trigger: Exclude<ScriptedTrigger, "K">): Promise<void>;
  /** A field took the keyboard: the one that had it loses it first. */
  focus(page: number, id: number, triggers: ScriptedTrigger[]): Promise<void>;
  /** Whatever field has the keyboard loses it; with `id`, only if that is the one. */
  blur(id?: number): Promise<void>;
  /** What the field's keystroke script makes of a change; null when it could not be asked. */
  keystroke(page: number, id: number, change: KeyChange): Promise<KeyResult | null>;
}
