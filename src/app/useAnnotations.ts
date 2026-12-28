import { useState } from "react";
import { reason } from "./reason";
import { asking } from "./scriptAsk";
import type { ApplyInfo } from "./usePageTools";
import type { OpenDoc, useDocument } from "./useDocument";
import { isParagraph, FREE_TEXT_SIZE, type Tool } from "../components/AnnotationLayer";
import type { Dialogs } from "../components/Dialog";
import type { Signature } from "../components/SignatureDialog";
import type { EngineClient } from "../engine/client";
import {
  MISSING_GLYPHS,
  type AnnotInfo,
  type AnnotSpec,
  type DocInfo,
  type TextBox,
  type TextStyle,
  type Point,
  type Quad,
  type Rect,
  type Rgb,
  type TextLine,
  type TextParagraph,
  type TextPart,
} from "../engine/types";
import { findSystemFont, isDesktop, readClipboard } from "../platform/desktop";
import { shortcut } from "../platform/keys";

/** Tools that stay active after use, because they are usually used repeatedly. */
const STICKY_TOOLS: Tool[] = ["highlight", "underline", "strikeout", "squiggly", "ink", "check", "cross"];
const MARKUP_TOOLS: Tool[] = ["highlight", "underline", "strikeout", "squiggly"];

export const PALETTE: { name: string; rgb: Rgb }[] = [
  { name: "Yellow", rgb: [1, 0.9, 0] },
  { name: "Green", rgb: [0.3, 0.85, 0.3] },
  { name: "Blue", rgb: [0.2, 0.5, 1] },
  { name: "Red", rgb: [0.9, 0.1, 0.1] },
  { name: "Orange", rgb: [1, 0.55, 0] },
  { name: "Black", rgb: [0, 0, 0] },
];

export const STROKE_WIDTHS = [1, 2, 4, 8];
/** Shapes for the check mark and cross tools, in a unit square. */
const MARKS: Record<"check" | "cross", Point[][]> = {
  check: [[[0, 0.55], [0.35, 1], [1, 0]]],
  cross: [[[0, 0], [1, 1]], [[1, 0], [0, 1]]],
};
const MARK_SIZE = 12;
/** Width a signature is placed at, in points; it can be resized afterwards. */
const SIGNATURE_WIDTH = 150;
const BLACK: Rgb = [0, 0, 0];

const dataUrlBytes = (dataUrl: string) =>
  Uint8Array.from(atob(dataUrl.slice(dataUrl.indexOf(",") + 1)), (c) => c.charCodeAt(0));

interface Args {
  engine: EngineClient;
  dialogs: Dialogs;
  doc: OpenDoc | null;
  run: ReturnType<typeof useDocument>["run"];
  setError: (error: string) => void;
  applyInfo: ApplyInfo;
  /** The page in the middle of the viewer, where pasted things go. */
  current: number;
  /** Pages explicitly selected in the thumbnail panel. */
  selection: ReadonlySet<number>;
  tool: Tool;
  setTool: (tool: Tool) => void;
  selectedAnnot: { page: number; info: AnnotInfo } | null;
  setSelectedAnnot: (annot: { page: number; info: AnnotInfo } | null) => void;
  textSelection: { page: number; quads: Quad[]; text: string } | null;
  /** The signature the Sign tool will place. */
  signature: Signature | null;
}

/**
 * Editing what is on a page: annotations, form fields, page text, pasting and
 * flattening, with the color and line width new marks are drawn in.
 */
export function useAnnotations({
  engine,
  dialogs,
  doc,
  run,
  setError,
  applyInfo,
  current,
  selection,
  tool,
  setTool,
  selectedAnnot,
  setSelectedAnnot,
  textSelection,
  signature,
}: Args) {
  /** Text markup and drawn annotations each remember their own color. */
  const [colors, setColors] = useState<{ markup: Rgb; draw: Rgb }>({
    markup: PALETTE[0].rgb,
    draw: PALETTE[3].rgb,
  });
  const [strokeWidth, setStrokeWidth] = useState(2);

  const colorGroup: "markup" | "draw" = MARKUP_TOOLS.includes(tool) ? "markup" : "draw";
  /** The color the swatches show as active. */
  const activeColor =
    tool === "select" && selectedAnnot ? selectedAnnot.info.color : colors[colorGroup];

  const annotate = (page: number, spec: AnnotSpec) =>
    run(async () => {
      applyInfo(await engine.call("addAnnotation", page, spec), { select: [...selection] });
      if (!STICKY_TOOLS.includes(tool)) setTool("select");
    });

  const moveAnnotation = (page: number, id: number, dx: number, dy: number) =>
    run(async () =>
      applyInfo(await engine.call("moveAnnotation", page, id, dx, dy), {
        select: [...selection],
        keepAnnotation: true,
      }),
    );

  const editAnnotationText = (page: number, id: number, text: string) =>
    run(async () =>
      applyInfo(await engine.call("updateAnnotation", page, id, { text }), {
        select: [...selection],
        keepAnnotation: true,
      }),
    );

  const deleteAnnotation = () =>
    run(async () => {
      if (!selectedAnnot) return;
      const { page, info } = selectedAnnot;
      applyInfo(await engine.call("deleteAnnotation", page, info.id), { select: [...selection] });
    });

  /** Put the selected page text on the clipboard. */
  const copy = () =>
    run(async () => {
      if (textSelection) await navigator.clipboard.writeText(textSelection.text);
    });

  /** Paste from the Edit menu, which has to ask the system for the clipboard. */
  const paste = async () => {
    let content: Awaited<ReturnType<typeof readClipboard>>;
    try {
      content = await readClipboard();
    } catch {
      return setError(`The program cannot read the clipboard. Press ${shortcut("Ctrl+V")}.`);
    }
    if (!content) return setError("The clipboard has no text or image to paste");
    await ("text" in content ? pasteText(content.text) : pasteImage(content.image));
  };

  /** Add a picture to the middle of the current page, as a stamp that can be moved and resized. */
  const pasteImage = (picture: Blob) =>
    run(async () => {
      if (!doc) return;
      let bitmap: ImageBitmap;
      try {
        bitmap = await createImageBitmap(picture);
      } catch {
        throw new Error("The program cannot read the image on the clipboard");
      }
      const { width: w, height: h } = bitmap;
      // PDFs hold PNG and JPEG data; anything else is redrawn as a PNG.
      let png = picture;
      if (picture.type !== "image/png" && picture.type !== "image/jpeg") {
        const canvas = document.createElement("canvas");
        [canvas.width, canvas.height] = [w, h];
        canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
        png = await new Promise<Blob>((resolve, reject) =>
          canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("The program cannot convert the image"))), "image/png"),
        );
      }
      bitmap.close();
      const page = doc.pages[current];
      // Screen pixels are 1/96 inch and points 1/72; shrink to fit the page with a margin.
      const scale = Math.min(0.75, (page.width * 0.8) / w, (page.height * 0.8) / h);
      const [width, height] = [w * scale, h * scale];
      const [left, top] = [(page.width - width) / 2, (page.height - height) / 2];
      applyInfo(
        await engine.call("addAnnotation", current, {
          type: "Stamp",
          rect: [left, top, left + width, top + height],
          image: new Uint8Array(await png.arrayBuffer()),
        }),
        { select: [...selection] },
      );
      setTool("select");
    });

  /** Add text to the current page as a text box. */
  const pasteText = (pasted: string) =>
    run(async () => {
      if (!doc) return;
      const text = pasted.replace(/\r\n?/g, "\n").trim();
      if (!text) return;
      const page = doc.pages[current];
      // Sized to hold the text at roughly half an em per character.
      const width = Math.min(300, page.width - 72);
      const perLine = Math.max(1, Math.floor(width / (FREE_TEXT_SIZE * 0.5)));
      const lines = text.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / perLine)), 0);
      const height = Math.min(lines * FREE_TEXT_SIZE * 1.3 + 8, page.height - 72);
      const rect: Rect = [36, 36, 36 + width, 36 + height];
      applyInfo(
        await engine.call("addAnnotation", current, {
          type: "FreeText",
          rect,
          text,
          color: colors.draw,
          fontSize: FREE_TEXT_SIZE,
        }),
        { select: [...selection] },
      );
      setTool("select");
    });

  /** Run an edit that leaves the page list and the selected annotation alone. */
  const editInPlace = (task: () => Promise<DocInfo>) =>
    run(async () => applyInfo(await task(), { select: [...selection], keepAnnotation: true }));

  const resizeAnnotation = (page: number, id: number, sx: number, sy: number) =>
    editInPlace(() => engine.call("resizeAnnotation", page, id, sx, sy));
  // A field's scripts may ask a question on the way (see scriptAsk.ts).
  const setField = (page: number, id: number, value: string) =>
    editInPlace(() => asking(engine, dialogs, () => engine.call("setFieldValue", page, id, value)));
  const toggleField = (page: number, id: number) =>
    editInPlace(() => asking(engine, dialogs, () => engine.call("toggleField", page, id)));
  /**
   * Set text, and when no font in hand has some character, look for an
   * installed font that does, hand it to the engine and try again.
   */
  const withFonts = async (setText: () => Promise<DocInfo>) => {
    const tried: string[] = [];
    for (;;) {
      try {
        return await setText();
      } catch (err) {
        const message = reason(err);
        if (!message.startsWith(MISSING_GLYPHS)) throw err;
        const chars = message.slice(MISSING_GLYPHS.length);
        const font = await findSystemFont(chars, tried);
        if (!font) {
          throw new Error(
            isDesktop
              ? `The program cannot find an installed font for: ${chars}`
              : `A system font is necessary for these characters. Only the desktop program can use system fonts: ${chars}`,
          );
        }
        tried.push(font.file);
        await engine.call("addFallbackFont", font.file, font.bytes, font.index);
      }
    }
  };
  const replaceText = (page: number, line: TextLine | TextParagraph, parts: TextPart[]) =>
    editInPlace(() =>
      withFonts(() =>
        isParagraph(line) ? engine.call("replaceParagraph", page, line, parts) : engine.call("replaceTextLine", page, line, parts),
      ),
    );
  const moveText = (page: number, paragraph: TextParagraph, box: { at?: Point; width?: number }) =>
    editInPlace(() => engine.call("setParagraphBox", page, paragraph, box));
  const addText = (page: number, box: TextBox, text: string, style: TextStyle) =>
    editInPlace(() => withFonts(() => engine.call("addText", page, box, text, style)));

  /** Place a check mark, cross or the chosen signature, centered on a point. */
  const place = (page: number, [x, y]: Point) => {
    if (tool === "check" || tool === "cross") {
      const strokes = MARKS[tool].map((s) =>
        s.map(([u, v]): Point => [x + (u - 0.5) * MARK_SIZE, y + (v - 0.5) * MARK_SIZE]),
      );
      return annotate(page, { type: "Ink", strokes, color: colors.draw, width: 2 });
    }
    if (tool !== "sign" || !signature || !doc) return;
    const width = Math.min(SIGNATURE_WIDTH, doc.pages[page].width * 0.6);
    const scale = width / signature.width;
    const [left, top] = [x - width / 2, y - (signature.height * scale) / 2];
    if (signature.kind === "ink") {
      const strokes = signature.strokes.map((s) =>
        s.map(([u, v]): Point => [left + u * scale, top + v * scale]),
      );
      return annotate(page, { type: "Ink", strokes, color: BLACK, width: 1.5 });
    }
    return annotate(page, {
      type: "Stamp",
      rect: [left, top, left + width, top + signature.height * scale],
      image: dataUrlBytes(signature.dataUrl),
    });
  };

  const flatten = () =>
    run(async () => {
      const choice = await dialogs.choose({
        title: "Flatten document",
        message:
          "Make all comments and form fields a permanent part of their pages? After this, you cannot change them.",
        buttons: [
          { id: "flatten", label: "Flatten", kind: "destructive" },
          { id: "cancel", label: "Cancel" },
        ],
      });
      if (choice === "flatten") applyInfo(await engine.call("flatten"));
    });

  /** Recolor the selected annotation, or set the color for the current tool. */
  const pickColor = (rgb: Rgb) =>
    run(async () => {
      if (tool !== "select") return setColors((c) => ({ ...c, [colorGroup]: rgb }));
      if (!selectedAnnot) return;
      const { page, info } = selectedAnnot;
      const result = await engine.call("updateAnnotation", page, info.id, { color: rgb });
      applyInfo(result, { select: [...selection], keepAnnotation: true });
      setSelectedAnnot({ page, info: { ...info, color: rgb } });
    });

  /** The line thickness of the selected annotation, if it has one; otherwise of what is drawn next. */
  const selectedWidth = tool === "select" ? (selectedAnnot?.info.borderWidth ?? null) : null;
  const pickStrokeWidth = (width: number) => {
    if (selectedWidth === null || !selectedAnnot) return void setStrokeWidth(width);
    const { page, info } = selectedAnnot;
    return run(async () => {
      const result = await engine.call("updateAnnotation", page, info.id, { borderWidth: width });
      applyInfo(result, { select: [...selection], keepAnnotation: true });
      setSelectedAnnot({ page, info: { ...info, borderWidth: width } });
    });
  };

  /** How solid the selected annotation is drawn, from 0 to 1. */
  const setOpacity = (opacity: number) =>
    run(async () => {
      if (!selectedAnnot) return;
      const { page, info } = selectedAnnot;
      const result = await engine.call("updateAnnotation", page, info.id, { opacity });
      applyInfo(result, { select: [...selection], keepAnnotation: true });
      setSelectedAnnot({ page, info: { ...info, opacity } });
    });

  return {
    setOpacity,
    selectedWidth,
    pickStrokeWidth,
    colors,
    colorGroup,
    activeColor,
    strokeWidth,
    setStrokeWidth,
    pickColor,
    annotate,
    moveAnnotation,
    editAnnotationText,
    deleteAnnotation,
    resizeAnnotation,
    setField,
    toggleField,
    replaceText,
    addText,
    moveText,
    place,
    flatten,
    copy,
    paste,
    pasteImage,
    pasteText,
  };
}
