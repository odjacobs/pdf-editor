/// What each of the Tier 8 features (comparing, accessibility, preflight,
/// actions, scripts, portfolios, audio and video, 3D models) is given by the
/// workspace, and what it gives back: rows for the Tools menu, its dialogs,
/// and where it has them a side panel and something drawn over each page.
import type { ReactNode } from "react";
import type { Dialogs } from "../components/Dialog";
import type { EngineClient } from "../engine/client";
import type { PageInfo, Point } from "../engine/types";
import type { MenuEntry } from "../platform/menu";
import type { OpenedFile } from "../platform/files";
import type { OpenDoc, useDocument } from "./useDocument";
import type { ApplyInfo } from "./usePageTools";
import type { Turn } from "./useViewport";

export interface FeatureArgs {
  engine: EngineClient;
  dialogs: Dialogs;
  doc: OpenDoc | null;
  /** Something long is going on: menu rows that change the document are greyed out. */
  busy: boolean;
  /** Run a task, showing what goes wrong in the banner; with `showBusy`, as something long. */
  run: ReturnType<typeof useDocument>["run"];
  /** Take on the document's new state after an edit. */
  applyInfo: ApplyInfo;
  /** The page being looked at, counted from 0. */
  current: number;
  /** Pages selected in the page panel. */
  selection: ReadonlySet<number>;
  /** Show a document: here when nothing is open, otherwise in a new tab. */
  openFile: (file: OpenedFile) => void;
  /** Scroll to a page, and to a place on it when given. */
  goTo: (page: number, at?: Point | null) => void;
  /** The side panel on show, by id, and a way to show another (a feature's own are named by its `panels`). */
  panel: string;
  showPanel: (id: string) => void;
  /** Open a web or mail address from the document, once the user has seen it and agreed. */
  openLink: (address: string) => Promise<void>;
  /** Whether this is the tab in front. */
  active: boolean;
}

/** A choice in the Preferences window: on or off. The program keeps it for the next time. */
export interface Setting {
  /** The heading that the choice is under. */
  group: string;
  label: string;
  description?: string;
  value: boolean;
  onChange: (on: boolean) => void;
}

export interface Feature {
  /** Choices for the Preferences window. */
  settings?: Setting[];
  /** Rows for the Tools menu; the workspace puts a line between one feature's rows and the next's. */
  menu: MenuEntry[];
  /** Dialogs, and anything else drawn over the window. */
  element: ReactNode;
  /** Side panels this feature adds to the list beside the pages. `render` is called only while the panel shows. */
  panels?: { id: string; label: string; render: () => ReactNode }[];
  /**
   * Something drawn over a page, in a box the size of the page as shown.
   * `scale` is CSS pixels per point, `turn` the quarter turns the view is
   * given, `visible` whether the page is on screen. Called for every page
   * that is mounted, so it should give null wherever it has nothing.
   */
  pageLayer?: (index: number, page: PageInfo, at: { scale: number; turn: Turn; visible: boolean }) => ReactNode;
}
