/// How this system's keyboard differs: which key commands are given with,
/// and how a shortcut is written for the user to read.

/** An Apple system, where Command stands where Ctrl does elsewhere, and the key above Return deletes. */
export const isApple = /Mac|iPhone|iPad/.test(navigator.platform);

/** How an Apple system writes each key; modifiers come first, in this order, with nothing between. */
const APPLE: Record<string, string> = { Ctrl: "⌘", Shift: "⇧", Alt: "⌥", Del: "⌫", Up: "↑", Down: "↓", Left: "←", Right: "→" };
const APPLE_ORDER = ["⌥", "⇧", "⌘"];

/**
 * A shortcut as this system writes it. It is given the way it is pressed
 * where Ctrl is the command key ("Ctrl+Shift+S"), which an Apple system
 * shows as "⇧⌘S". `onApple` is for a shortcut that is a different one there.
 */
export function shortcut(keys: string, onApple?: string): string {
  if (!isApple) return keys;
  // A plus sign that ends the shortcut is itself the key.
  const parts = (onApple ?? keys).split(/\+(?=.)/).map((part) => APPLE[part] ?? part);
  const key = parts.pop()!;
  return APPLE_ORDER.filter((modifier) => parts.includes(modifier)).join("") + key;
}

/** Whether a key press is the one that deletes what is selected: Delete, and on an Apple keyboard also the key above Return. */
export const isDeleteKey = (e: { key: string }) => e.key === "Delete" || (isApple && e.key === "Backspace");
