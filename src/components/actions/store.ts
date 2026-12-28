/// The user's own actions, kept in the browser's storage.
import { importActions } from "../../actions/actions";
import type { Action } from "../../actions/types";

const KEY = "pdf-editor.actions";

/** What is kept. One that can no longer be read (from a newer version, say) is left out, not thrown away. */
function kept(): unknown[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function read(entry: unknown): Action | null {
  try {
    const [action] = importActions(JSON.stringify({ pdfEditorActions: 1, actions: [entry] }));
    return { ...action, id: (entry as Action).id };
  } catch {
    return null;
  }
}

export const loadActions = (): Action[] => kept().flatMap((entry) => read(entry) ?? []);

/** Keep these as the user's actions. Throws when the browser has no room for them. */
export function storeActions(actions: Action[]) {
  const unread = kept().filter((entry) => !read(entry));
  try {
    localStorage.setItem(KEY, JSON.stringify([...actions, ...unread]));
  } catch {
    throw new Error("The program cannot save that action. There is not sufficient storage space. An image in the action can be too large.");
  }
}
