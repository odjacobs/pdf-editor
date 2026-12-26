/// The app's menus as plain data, so that they can be drawn in the window or
/// handed to the system's own menu bar, on a system that gives every app one
/// outside its window.
import type { CheckMenuItemOptions, MenuItemOptions, PredefinedMenuItemOptions } from "@tauri-apps/api/menu";
import { isDesktop } from "./desktop";
import { isApple } from "./keys";

/** One row of a menu, or a line between rows. */
export type MenuEntry =
  | { type: "divider" }
  | {
      label: string;
      /** A line of explanation under the label, where menus have room for one. */
      description?: string;
      /** The shortcut, written the way it is pressed where Ctrl is the command key; and the one on an Apple system, when it is another. */
      keys?: string;
      keysOnApple?: string;
      isDisabled?: boolean;
      /** For a row that is one of several choices: whether it is the one in effect. */
      ticked?: boolean;
      /** A row with no tick of its own in a menu that has ticked rows, set in line with them. */
      padded?: boolean;
      destructive?: boolean;
      /**
       * What this row is to an Edit menu the system keeps itself, which must
       * also serve a text box being typed in: there it gives way to the
       * system's own entry.
       */
      system?: "undo" | "redo" | "copy" | "paste";
      onClick: () => void;
    };

export interface AppMenu {
  label: string;
  /** Width when drawn in the window, in CSS pixels. */
  width: number;
  items: MenuEntry[];
}

/** Whether the system shows the menus in a bar of its own, so that the window should not draw them. */
export const hasMenuBar = isDesktop && isApple;

/**
 * A shortcut as the shell's menus take it. A key with no command key held
 * is left out: in a menu bar it would be taken from every text box.
 */
function accelerator(entry: { keys?: string; keysOnApple?: string }): string | undefined {
  const parts = (entry.keysOnApple ?? entry.keys)?.split(/\+(?=.)/);
  if (!parts?.includes("Ctrl")) return undefined;
  const key = parts.pop()!;
  // Plus is typed with Shift on the key that says equals.
  return [...parts.map((part) => (part === "Ctrl" ? "CmdOrCtrl" : part)), key === "+" ? "=" : key].join("+");
}

/** What the rows do, by the name each has in the menu bar; kept current without rebuilding the bar. */
const actions = new Map<string, () => void>();
/** The menus in the bar now, as text: the bar is rebuilt only when something a user can see changes. */
let shown = "";
let building = Promise.resolve();

/** Put these menus in the system's menu bar, between the app's own menu and the Window menu. */
export function showInMenuBar(menus: AppMenu[]): void {
  if (!hasMenuBar) return;
  actions.clear();
  const submenus = menus.map((menu, m) => ({
    text: menu.label,
    items: menu.items.flatMap((entry, i): (MenuItemOptions | CheckMenuItemOptions | PredefinedMenuItemOptions)[] => {
      if ("type" in entry) return [{ item: "Separator" }];
      // Undo and Redo go to the shell, which passes them back to whichever of the page and a text box they belong to.
      if (entry.system === "undo" || entry.system === "redo") return [{ id: entry.system, text: entry.label, accelerator: accelerator(entry) }];
      if (entry.system === "copy") return [{ item: "Cut" }, { item: "Copy" }];
      if (entry.system === "paste") return [{ item: "Paste" }, { item: "SelectAll" }];
      const id = `menu-${m}-${i}`;
      actions.set(id, entry.onClick);
      const item = { id, text: entry.label, enabled: !entry.isDisabled, accelerator: accelerator(entry), action: (chosen: string) => actions.get(chosen)?.() };
      return [entry.ticked === undefined ? item : { ...item, checked: entry.ticked }];
    }),
  }));
  const text = JSON.stringify(submenus);
  if (text === shown) return;
  shown = text;
  // One at a time, and only the latest: a bar asked for while another is being made replaces it.
  building = building.then(async () => {
    if (text !== shown) return;
    try {
      const { Menu, Submenu } = await import("@tauri-apps/api/menu");
      const { getName } = await import("@tauri-apps/api/app");
      const name = await getName();
      const own: { text: string; items: (MenuItemOptions | PredefinedMenuItemOptions)[] } = {
        text: name,
        items: [
          { item: { About: null } },
          { item: "Separator" },
          { item: "Services" },
          { item: "Separator" },
          { item: "Hide" },
          { item: "HideOthers" },
          { item: "ShowAll" },
          { item: "Separator" },
          // The shell's own Quit, which closes the window so that unsaved changes are asked about.
          { id: "quit", text: `Quit ${name}`, accelerator: "CmdOrCtrl+Q" },
        ],
      };
      const windows = await Submenu.new({ text: "Window", items: [{ item: "Minimize" }, { item: "Maximize", text: "Zoom" }] });
      await windows.setAsWindowsMenuForNSApp();
      const bar = await Menu.new({ items: [own, ...submenus, windows] });
      const before = await bar.setAsAppMenu();
      await before?.close();
    } catch (err) {
      shown = "";
      console.error("Could not set the menu bar", err);
    }
  });
}
