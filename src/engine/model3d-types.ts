/// Types for 3D models: the U3D and PRC models a document carries, their views, and adding new ones. Lengths are in points; page geometry is in page space
/// (origin at the page's top-left, y down), as in types.ts. A model's own
/// space is the file's: right-handed, in whatever units its maker used.
import type { Scene } from "../model3d/scene";
import type { DocInfo, Rect, Rgb } from "./types";

/** How a model is stored. "other" is anything else a 3D annotation may hold, which is listed but cannot be shown. */
export type ModelFormat = "U3D" | "PRC" | "other";

/** Which side of the model's box on the page an angle or scale is measured across. */
export type ModelFit = "W" | "H" | "Min" | "Max";

/** How a view flattens the model onto the page. */
export type ModelProjection =
  | {
      kind: "perspective";
      /** The angle seen, in degrees (0 to 180), across the side `fit` names. */
      fov: number;
      fit: ModelFit;
    }
  | {
      kind: "orthographic";
      /**
       * How much the model is enlarged. With a `fit`, the side it names shows
       * 1 / scale of the model's units; with "Absolute", one unit is drawn
       * `scale` points long.
       */
      scale: number;
      fit: ModelFit | "Absolute";
    };

/** A plane a view cuts the model with. */
export interface ModelSection {
  /** A point the plane passes through. */
  center: [number, number, number];
  /**
   * The plane's direction, as PDF writes it: three angles in degrees, of
   * which one is null — the axis the plane starts out facing along; the
   * other two turn it about those axes.
   */
  orientation: [number | null, number | null, number | null];
  /** How solid the plane itself is drawn, 0 to 1. */
  opacity: number;
  /** Whether the line where the plane meets the model is drawn. */
  showIntersection: boolean;
}

/** What a view says of one named part of the model. */
export interface ModelNodeState {
  name: string;
  visible?: boolean;
  /** 0 to 1. */
  opacity?: number;
  /** The part's place, as 12 numbers (three columns of direction, then position), in place of the one the model gives it. */
  matrix?: number[];
}

/** The render modes PDF names. */
export type ModelRenderMode =
  | "Solid"
  | "SolidWireframe"
  | "Transparent"
  | "TransparentWireframe"
  | "BoundingBox"
  | "TransparentBoundingBox"
  | "TransparentBoundingBoxOutline"
  | "Wireframe"
  | "ShadedWireframe"
  | "HiddenWireframe"
  | "Vertices"
  | "ShadedVertices"
  | "Illustration"
  | "SolidOutline"
  | "ShadedIllustration";

/** The lighting schemes PDF names. "Artwork" is the model's own lights. */
export type ModelLighting = "Artwork" | "None" | "White" | "Day" | "Night" | "Hard" | "Primary" | "Blue" | "Red" | "Cube" | "CAD" | "Headlamp";

/** A saved way of looking at a model. */
export interface ModelView {
  /** The name shown in the list of views. */
  name: string;
  /** The name scripts and links know it by, when it has one. */
  internalName?: string;
  /**
   * Where the camera is: 12 numbers taking camera space to the model's
   * (three columns — the camera's right, its up, and the direction it
   * looks — then its position). Absent when the view names a camera inside
   * the model (`cameraNode`) or leaves the camera to the model.
   */
  c2w?: number[];
  /** The name of a camera within a U3D model that this view looks through. */
  cameraNode?: string;
  /** How far in front of the camera the point it turns about is. */
  orbit?: number;
  projection?: ModelProjection;
  background?: Rgb;
  renderMode?: ModelRenderMode;
  lighting?: ModelLighting;
  sections?: ModelSection[];
  /** What the view says of single parts; absent when it leaves them as the model has them. */
  nodes?: ModelNodeState[];
}

/** When a model starts and stops being live, and what is shown with it. */
export interface ModelActivation {
  /** What starts it: a click, the page being opened, or the page coming into view. */
  activate: "click" | "page-open" | "page-visible";
  /** What stops it: being told to, the page being closed, or the page going out of view. */
  deactivate: "explicit" | "page-close" | "page-hidden";
  /** Whether the viewer's own toolbar is shown with it, and its navigation panel (the model tree). */
  toolbar: boolean;
  navigation: boolean;
}

/** A 3D model placed on a page. */
export interface ModelInfo {
  /** The annotation's id, as the other annotation methods know it. */
  id: number;
  page: number;
  bounds: Rect;
  format: ModelFormat;
  /** The model's size in bytes, as it is stored in the document (packed, when it is). */
  size: number;
  /** A name for it: its file's name where it has one, otherwise the annotation's text. */
  name: string;
  views: ModelView[];
  /** Which of `views` is shown first; -1 when the model has none, or names one of its own. */
  defaultView: number;
  activation: ModelActivation;
  /** Whether the annotation has a picture of its own to show while the model is not live. */
  hasPoster: boolean;
  /** Whether it is held the newer way (a RichMedia annotation) and not as a plain 3D annotation. */
  richMedia: boolean;
}

/** A model to put on a page. */
export interface NewModel {
  bytes: Uint8Array;
  format: "U3D" | "PRC";
  bounds: Rect;
  /** The file's name, kept as the annotation's text. */
  name?: string;
  /** A picture of the model (PNG or JPEG) shown while it is not live. Without one a plain grey box with the name is drawn. */
  poster?: Uint8Array;
  /** The view shown first. When absent, one is worked out from the model's size, looking at the whole of it. */
  view?: ModelView;
}

/** What the engine does for 3D models: the U3D and PRC models a document carries, their views, and adding new ones. */
export interface Model3dApi {
  /** The 3D models on a page. */
  pageModels(page: number): ModelInfo[];
  /** Every 3D model in the document, in page order. */
  documentModels(): ModelInfo[];
  /** A model's file, to be read and drawn. Held to the document's protection as copying is. */
  modelData(page: number, id: number): { format: ModelFormat; bytes: Uint8Array };
  /**
   * A model read into a scene to draw: its parts, shapes, materials and pictures.
   * Throws, with a message fit to show, for a model that cannot be read. Held to the
   * document's protection as copying is.
   */
  modelScene(page: number, id: number): Scene;
  /** The same of a model file not yet in the document, to show before it is added. */
  readModelFile(format: "U3D" | "PRC", bytes: Uint8Array): Scene;
  /** Put a model on a page. */
  insertModel(page: number, model: NewModel): DocInfo;
  /** Add a saved view at the end of a model's list; with `makeDefault`, as the one shown first. */
  addModelView(page: number, id: number, view: ModelView, makeDefault?: boolean): DocInfo;
  renameModelView(page: number, id: number, index: number, name: string): DocInfo;
  deleteModelView(page: number, id: number, index: number): DocInfo;
  /** Choose the view shown first. */
  setDefaultModelView(page: number, id: number, index: number): DocInfo;
  /** Move or resize a model's box on the page. */
  setModelBounds(page: number, id: number, bounds: Rect): DocInfo;
}
