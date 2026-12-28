import { useEffect, useRef, useState } from "react";
import type { EngineClient } from "../engine/client";
import { FormatBar } from "./edit/FormatBar";
import { measure } from "../engine/measure";
import type {
  AnnotInfo,
  AnnotSpec,
  FieldInfo,
  MarkupType,
  MeasureScale,
  PageInfo,
  Point,
  Quad,
  Rect,
  Rgb,
  TextLine,
  StampName,
  FieldType,
  TextBox,
  TextFormat,
  TextParagraph,
  TextPart,
  TextSelection,
  TextStyle,
  ScriptedTrigger,
} from "../engine/types";
import type { FieldScripting } from "./scripts/fieldScripting";

export type Tool =
  | "select"
  | "highlight"
  | "underline"
  | "strikeout"
  | "ink"
  | "rect"
  | "ellipse"
  | "line"
  | "arrow"
  | "textbox"
  | "note"
  | "check"
  | "cross"
  | "sign"
  | "edittext"
  | "editpara"
  /** Tools worked by layers of their own (see components/edit); this layer stands aside for them. */
  | "editobjects"
  | "editlinks"
  /** Not a tool to stay in: choosing it asks for a picture file. */
  | "addpicture"
  | "addtext"
  /** Preparing a form: arranging its fields, or making one of a kind. */
  /** Marking what to redact: an area, or text dragged over. */
  | "redact"
  | "redacttext"
  /** Dragging out the place for a certificate signature. */
  | "certsign"
  | "formedit"
  | `form:${FieldType}`
  | "squiggly"
  | "polygon"
  | "polyline"
  | "cloud"
  | "callout"
  | "insert"
  | "replace"
  | "attach"
  | "distance"
  | "perimeter"
  | "area"
  | `stamp:${StampName}`;

/** Tools whose shape is made a corner at a time: click for each, double-click or Enter to finish. */
const PATH_TOOLS: Tool[] = ["polygon", "polyline", "cloud", "perimeter", "area"];
/** Of those, the ones that close up into an outline. */
const CLOSED_TOOLS: Tool[] = ["polygon", "cloud", "area"];
const MEASURE_KIND: Partial<Record<Tool, "distance" | "perimeter" | "area">> = { distance: "distance", perimeter: "perimeter", area: "area" };
/** Size of a ready-made stamp where it is placed, in points. */
const STAMP_SIZE: Point = [150, 44];
/** A corner clicked this close to the last one (or, to close an outline, the first), in CSS pixels, finishes the shape. */
const CLOSE_ENOUGH = 6;
const stampOf = (tool: Tool) => (tool.startsWith("stamp:") ? (tool.slice(6) as StampName) : null);

/** What lengths on the page stand for, until the user says otherwise: inches. */
export const DEFAULT_SCALE: MeasureScale = { pointsPerUnit: 72, unit: "in" };

const MARKUP: Partial<Record<Tool, MarkupType>> = {
  highlight: "Highlight",
  underline: "Underline",
  strikeout: "StrikeOut",
  squiggly: "Squiggly",
};
/** Tools that drop a ready-made mark where the page is clicked. */
const PLACE_TOOLS: Tool[] = ["check", "cross", "sign"];

export const FREE_TEXT_SIZE = 12;
/** Size of a text box made by clicking instead of dragging, in points. */
const DEFAULT_TEXT_BOX: Point = [180, 40];
/** Size of the editor for a sticky note's text, in CSS pixels. */
const NOTE_EDITOR: Point = [220, 110];
/** Size of the resize handle, in CSS pixels. */
const HANDLE = 9;

export const cssColor = ([r, g, b]: Rgb) =>
  `rgb(${Math.round(r * 255)} ${Math.round(g * 255)} ${Math.round(b * 255)})`;

const quadPoints = (q: Quad) => `${q[0]},${q[1]} ${q[2]},${q[3]} ${q[6]},${q[7]} ${q[4]},${q[5]}`;

const normalize = (a: Point, b: Point): Rect => [
  Math.min(a[0], b[0]),
  Math.min(a[1], b[1]),
  Math.max(a[0], b[0]),
  Math.max(a[1], b[1]),
];

/** What is being dragged out right now. */
type Draft =
  | { kind: "ink"; points: Point[] }
  | { kind: "box"; from: Point; to: Point }
  | { kind: "line"; from: Point; to: Point }
  | { kind: "text"; quads: Quad[] }
  | { kind: "move"; id: number; dx: number; dy: number }
  /** A paragraph being dragged to another place, or its right edge to another width. */
  | { kind: "para"; bounds: Rect; dx: number; dy: number; dw: number }
  | { kind: "resize"; id: number; sx: number; sy: number };

/** Where the pointer was pressed, on screen. */
interface Press {
  clientX: number;
  clientY: number;
}

type Drag =
  | { mode: "ink" | "box" | "line" | "text" | "note" | "place" | "path" | "caret"; start: Point }
  | ({ mode: "move"; id: number } & Press)
  | ({ mode: "resize"; annot: AnnotInfo } & Press)
  | { mode: "field"; field: FieldInfo }
  | { mode: "textline"; line: TextLine | TextParagraph; start: Point; edge: boolean };

/** An open in-place editor: annotation text, or a form field's value. */
interface Editor {
  rect: Rect;
  text: string;
  target:
    | { create: "FreeText" }
    /** New text for the page's own content. */
    | { create: "PageText" }
    | { create: "Text"; at: Point }
    /** A text box with a line to the place it is about. */
    | { create: "Callout"; tip: Point }
    /** Text to insert at a place, or to put in place of the text under `quads`. */
    | { create: "Caret"; at: Point }
    | { create: "Replace"; quads: Quad[] }
    | { edit: number; freeText: boolean }
    | { field: FieldInfo }
    /** A line of page text, or a whole paragraph of it. */
    | { line: TextLine | TextParagraph };
}

/** The look new page text was last given, kept from one page and one piece of text to the next. */
let lastTextStyle: TextStyle = { family: "sans", bold: false, italic: false, size: 12, color: [0, 0, 0] };
/** Line spacing of new page text, as a multiple of its size. */
const TEXT_LEADING = 1.2;
/** How far inside its box an editor's text starts: its border and padding, in CSS pixels. */
const EDITOR_INSET: Point = [4.5, 3.5];

export const isParagraph = (text: TextLine | TextParagraph): text is TextParagraph => "lineCount" in text;

/** Screen fonts close to the standard fonts replacement text is set in. */
const FONT_FAMILY: Record<TextStyle["family"], string> = {
  sans: "Helvetica, Arial, sans-serif",
  serif: '"Times New Roman", Times, serif',
  mono: '"Courier New", Courier, monospace',
};

interface Props {
  engine: EngineClient;
  index: number;
  page: PageInfo;
  /** CSS pixels per PDF point. */
  cssScale: number;
  revision: number;
  /** Whether the page is on or near the screen. */
  visible: boolean;
  /** Quarter turns clockwise the page is shown at. */
  turn?: 0 | 1 | 2 | 3;
  /** What lengths stand for, for the measuring tools. */
  measureScale?: MeasureScale;
  /** The attach-file tool was clicked here. */
  onAttach?: (at: Point) => void;
  tool: Tool;
  color: Rgb;
  strokeWidth: number;
  /** The selected annotation, if it is on this page. */
  selectedId: number | null;
  /** The text selection, if it is on this page. */
  textSelection: Quad[] | null;
  onSelect: (annot: AnnotInfo | null) => void;
  onTextSelection: (selection: TextSelection | null) => void;
  onCreate: (spec: AnnotSpec) => void;
  /** A check mark, cross or signature is to be placed at this point. */
  onPlace: (at: Point) => void;
  onMove: (id: number, dx: number, dy: number) => void;
  onResize: (id: number, sx: number, sy: number) => void;
  onEditText: (id: number, text: string) => void;
  onSetField: (id: number, value: string) => void;
  onToggleField: (id: number) => void;
  /** Given while the document's scripts run: what fields are pointed at, focused and typed into. */
  scripting?: FieldScripting;
  onReplaceText: (line: TextLine | TextParagraph, parts: TextPart[]) => void;
  onAddText: (box: TextBox, text: string, style: TextStyle) => void;
  /** Text dragged over with the tool for marking text to redact. */
  onRedactText?: (quads: Quad[]) => void;
  /** Move a paragraph, or wrap it to another width. */
  onMoveText: (paragraph: TextParagraph, box: { at?: Point; width?: number }) => void;
}

/**
 * Transparent layer over a page that turns pointer input into annotations
 * and form filling. The SVG's coordinate system is the page's own (PDF
 * points), so everything here works in page space whatever the zoom.
 */
export function AnnotationLayer(props: Props) {
  const { engine, index, page, cssScale, revision, visible, tool, color, strokeWidth, turn = 0 } = props;
  const svg = useRef<SVGSVGElement>(null);
  const [annots, setAnnots] = useState<AnnotInfo[]>([]);
  const [fields, setFields] = useState<FieldInfo[]>([]);
  /** What the fields that have scripts have them for. */
  const [scripted, setScripted] = useState<ReadonlyMap<number, ScriptedTrigger[]>>(new Map());
  const { scripting } = props;
  /** The page's own text, read only while the Edit text tool is in use. */
  const [lines, setLines] = useState<(TextLine | TextParagraph)[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const drag = useRef<Drag | null>(null);
  /** Text-selection previews are requested one at a time, latest point wins. */
  const preview = useRef<{ busy: boolean; next: Point | null }>({ busy: false, next: null });
  /** The corners clicked so far of a shape made a corner at a time, and where the pointer is. */
  const [path, setPath] = useState<{ points: Point[]; hover: Point } | null>(null);
  const scale = props.measureScale ?? DEFAULT_SCALE;
  // Another tool, or another page's turn: an unfinished shape is dropped.
  useEffect(() => setPath(null), [tool]);
  // Enter finishes such a shape, Esc drops it.
  const pathNow = useRef({ path, finishPath: (_: Point[]) => {} });
  useEffect(() => {
    if (!path) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Enter" && e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      const now = pathNow.current;
      if (e.key === "Enter" && now.path) now.finishPath(now.path.points);
      else setPath(null);
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [!!path]); // eslint-disable-line react-hooks/exhaustive-deps
  /** Set once the open editor has been committed or canceled. */
  const editorDone = useRef(false);

  useEffect(() => {
    if (!visible) return;
    let stale = false;
    Promise.all([engine.call("getAnnotations", index), engine.call("getFields", index), scripting ? engine.call("scriptFields", index) : []])
      .then(([annotList, fieldList, scriptedList]) => {
        if (stale) return;
        setScripted(new Map(scriptedList.map((f) => [f.id, f.triggers])));
        setAnnots(annotList);
        setFields(fieldList);
      })
      .catch((err) => console.error(`Reading annotations on page ${index + 1} failed`, err));
    return () => {
      stale = true;
    };
  }, [engine, index, revision, visible, !!scripting]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Run a field's script for a mouse event, when it has one. */
  const mouse = (id: number, trigger: "D" | "E" | "X" | "U") => (scripted.get(id)?.includes(trigger) ? scripting?.event(index, id, trigger) : undefined);

  const editingText = tool === "edittext" || tool === "editpara";
  useEffect(() => {
    if (!visible || !editingText) return setLines([]);
    let stale = false;
    engine
      .call(tool === "editpara" ? "getParagraphs" : "getTextLines", index)
      .then((found) => !stale && setLines(found))
      .catch((err) => console.error(`Reading text on page ${index + 1} failed`, err));
    return () => {
      stale = true;
    };
  }, [engine, index, revision, visible, editingText, tool]);

  /** Changes typed into a field with a keystroke script, one after another: each is asked about before it is made. */
  const typing = useRef({ pending: 0, done: Promise.resolve() });
  /** Once every change typed so far has been made or refused. */
  const afterTyping = (then: () => void) => (typing.current.pending ? void typing.current.done.then(then) : then());

  // The field being edited has the keyboard, for its focus and blur scripts.
  const editedField = editor && "field" in editor.target ? editor.target.field.id : null;
  useEffect(() => {
    if (editedField === null || !scripting) return;
    void scripting.focus(index, editedField, scripted.get(editedField) ?? []);
    return () => void afterTyping(() => void scripting.blur(editedField));
  }, [editedField]); // eslint-disable-line react-hooks/exhaustive-deps

  // Typing into a field with a keystroke script. The listener is the browser's own: React's onBeforeInput cannot be refused.
  useEffect(() => {
    const el = editorEl.current as HTMLInputElement | HTMLTextAreaElement | null;
    if (editedField === null || !el || !scripting || !scripted.get(editedField)?.includes("K")) return;
    const make = async (kind: string, data: string) => {
      const value = el.value;
      let selStart = el.selectionStart ?? value.length;
      let selEnd = el.selectionEnd ?? value.length;
      if (kind === "insertReplacementText") [selStart, selEnd] = [0, value.length];
      if (kind.startsWith("delete") && selStart === selEnd) {
        // What the key would take out: a character, a word, or all to one side.
        const before = value.slice(0, selStart);
        const after = value.slice(selEnd);
        if (kind.endsWith("Backward")) selStart -= kind.includes("Word") ? /\S*\s*$/.exec(before)![0].length : kind.includes("Line") ? before.length : Math.min(1, before.length);
        else selEnd += kind.includes("Word") ? /^\s*\S*/.exec(after)![0].length : kind.includes("Line") ? after.length : Math.min(1, after.length);
      }
      const change = kind.startsWith("delete") ? "" : data;
      const result = await scripting.keystroke(index, editedField, { value, change, selStart, selEnd });
      if (result && !result.rc) return;
      el.setRangeText(result?.change ?? change, result?.selStart ?? selStart, result?.selEnd ?? selEnd, "end");
    };
    const before = (event: Event) => {
      const e = event as InputEvent;
      // Text still being composed, and undoing within the box, are the browser's own; the value is checked again when it is committed.
      if (!e.cancelable || !/^(insert|delete)/.test(e.inputType) || e.inputType.includes("Composition")) return;
      e.preventDefault();
      const data = e.data ?? e.dataTransfer?.getData("text/plain") ?? (e.inputType === "insertLineBreak" ? "\n" : "");
      const queue = typing.current;
      queue.pending++;
      queue.done = queue.done.then(() => make(e.inputType, data)).catch((err) => console.error("A keystroke was lost", err)).finally(() => void queue.pending--);
    };
    el.addEventListener("beforeinput", before);
    return () => el.removeEventListener("beforeinput", before);
  }, [editedField, scripted, scripting]); // eslint-disable-line react-hooks/exhaustive-deps

  const openEditor = (next: Editor) => {
    editorDone.current = false;
    setLineFormat({});
    savedRange.current = null;
    setEditor(next);
  };

  /** The editor on show, for the format bar to act on and hand the keyboard back to. */
  const editorEl = useRef<HTMLElement | null>(null);
  const [textStyle, setTextStyle] = useState(lastTextStyle);
  /** Changes made with the format bar to the line being edited, for the bar to show. */
  const [lineFormat, setLineFormat] = useState<TextFormat>({});
  /** The selection in the line editor when the keyboard left it for the format bar. */
  const savedRange = useRef<Range | null>(null);
  const inFormatBar = (target: EventTarget | null) => target instanceof Element && !!target.closest(".annot-format");

  const formatCss = (format: TextFormat): React.CSSProperties => ({
    ...(format.size !== undefined && { fontSize: format.size * cssScale }),
    ...(format.family !== undefined && { fontFamily: FONT_FAMILY[format.family] }),
    ...(format.bold !== undefined && { fontWeight: format.bold ? 700 : 400 }),
    ...(format.italic !== undefined && { fontStyle: format.italic ? "italic" : "normal" }),
    ...(format.color !== undefined && { color: cssColor(format.color) }),
  });

  /** Give the selected text of the line editor a new look, or all of it when nothing is selected. */
  const formatLine = (el: HTMLElement, format: TextFormat) => {
    const selection = getSelection();
    const live = selection && selection.rangeCount && el.contains(selection.anchorNode) ? selection.getRangeAt(0) : savedRange.current;
    let range = live && !live.collapsed && el.contains(live.startContainer) ? live : null;
    if (!range) {
      range = document.createRange();
      range.selectNodeContents(el);
    }
    const texts: { node: Text; start: number; end: number }[] = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      if (!range.intersectsNode(node)) continue;
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : node.length;
      if (start < end) texts.push({ node, start, end });
    }
    const wrapped: HTMLElement[] = [];
    for (const { node, start, end } of texts) {
      if (end < node.length) node.splitText(end);
      const part = start > 0 ? node.splitText(start) : node;
      const from = part.parentElement?.closest<HTMLElement>("[data-run]");
      const merged: TextFormat = { ...(from?.dataset.format ? JSON.parse(from.dataset.format) : {}), ...format };
      const wrap = document.createElement("span");
      wrap.dataset.run = from?.dataset.run ?? "0";
      wrap.dataset.format = JSON.stringify(merged);
      Object.assign(wrap.style, formatCss(merged), merged.size !== undefined ? { fontSize: `${merged.size * cssScale}px` } : {});
      part.replaceWith(wrap);
      wrap.append(part);
      wrapped.push(wrap);
    }
    if (!wrapped.length) return;
    // Leave selected what was changed, so that another change goes to the same text.
    const again = document.createRange();
    again.setStartBefore(wrapped[0]);
    again.setEndAfter(wrapped[wrapped.length - 1]);
    savedRange.current = again;
    el.focus();
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(again);
  };

  /** A change made with the format bar, to whichever text is being typed. */
  const applyFormat = (format: TextFormat) => {
    const el = editorEl.current;
    if (editor && "line" in editor.target) {
      if (el) formatLine(el, format);
      setLineFormat((f) => ({ ...f, ...format }));
    } else {
      lastTextStyle = { ...textStyle, ...format };
      setTextStyle(lastTextStyle);
      el?.focus();
    }
  };

  /** A place on screen, as shares of the layer's box there, to a place on the page, whichever way up it is shown. */
  const unturned = (sx: number, sy: number): Point => {
    const [u, v] = [[sx, sy], [sy, 1 - sx], [1 - sx, 1 - sy], [1 - sy, sx]][turn];
    return [u * page.width, v * page.height];
  };

  const toPoint = (e: React.PointerEvent): Point => {
    const box = svg.current!.getBoundingClientRect();
    return unturned((e.clientX - box.left) / box.width, (e.clientY - box.top) / box.height);
  };

  /**
   * How far the pointer has traveled since it was pressed, in page units.
   * Measured on screen rather than between page positions, so the page
   * shifting under a still pointer never counts as a drag.
   */
  const traveled = (press: Press, e: React.PointerEvent): Point => {
    const box = svg.current!.getBoundingClientRect();
    const [from, to] = [unturned(0, 0), unturned((e.clientX - press.clientX) / box.width, (e.clientY - press.clientY) / box.height)];
    return [to[0] - from[0], to[1] - from[1]];
  };

  const scaleFor = (annot: AnnotInfo, [dx, dy]: Point): Point => {
    const w = Math.max(1, annot.bounds[2] - annot.bounds[0]);
    const h = Math.max(1, annot.bounds[3] - annot.bounds[1]);
    const sx = Math.max(0.1, (w + dx) / w);
    const sy = Math.max(0.1, (h + dy) / h);
    if (!annot.keepAspect) return [sx, sy];
    const s = Math.abs(sx - 1) > Math.abs(sy - 1) ? sx : sy;
    return [s, s];
  };

  const idAttr = (e: React.PointerEvent, name: string) => {
    const value = (e.target as Element).getAttribute(name);
    return value === null ? null : Number(value);
  };

  const previewSelection = (start: Point, to: Point) => {
    const state = preview.current;
    if (state.busy) {
      state.next = to;
      return;
    }
    state.busy = true;
    engine
      .call("selectText", index, start, to)
      .then((selection) => {
        if (drag.current?.mode === "text") setDraft({ kind: "text", quads: selection.quads });
      })
      .catch(() => {})
      .finally(() => {
        state.busy = false;
        const next = state.next;
        state.next = null;
        if (next && drag.current?.mode === "text") previewSelection(start, next);
      });
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || editor || tool === "editobjects" || tool === "editlinks" || tool === "redact" || tool === "certsign" || tool.startsWith("form")) return;
    const p = toPoint(e);
    const press = { clientX: e.clientX, clientY: e.clientY };
    svg.current!.setPointerCapture(e.pointerId);
    props.onTextSelection(null);

    if (tool === "select") {
      const selected = annots.find((a) => a.id === props.selectedId);
      if (selected && idAttr(e, "data-resize") !== null) {
        drag.current = { mode: "resize", annot: selected, ...press };
        return;
      }
      const field = fields.find((f) => f.id === idAttr(e, "data-field"));
      // A click elsewhere takes the keyboard from a check box.
      if (!field) void scripting?.blur();
      if (field) {
        props.onSelect(null);
        drag.current = { mode: "field", field };
        void mouse(field.id, "D");
        return;
      }
      const hit = annots.find((a) => a.id === idAttr(e, "data-annot"));
      props.onSelect(hit ?? null);
      if (!hit) drag.current = { mode: "text", start: p };
      else if (hit.movable) drag.current = { mode: "move", id: hit.id, ...press };
      return;
    }

    props.onSelect(null);
    if (tool === "edittext" || tool === "editpara") {
      // A paragraph is picked up by its body, or by its right edge to set its width.
      const edge = idAttr(e, "data-width");
      const at = edge ?? idAttr(e, "data-line");
      if (at !== null && lines[at]) drag.current = { mode: "textline", line: lines[at], start: p, edge: edge !== null };
    } else if (tool === "note") {
      drag.current = { mode: "note", start: p };
    } else if (tool === "insert") {
      drag.current = { mode: "caret", start: p };
    } else if (PATH_TOOLS.includes(tool)) {
      drag.current = { mode: "path", start: p };
    } else if (PLACE_TOOLS.includes(tool) || tool === "attach" || stampOf(tool)) {
      drag.current = { mode: "place", start: p };
    } else if (MARKUP[tool] || tool === "replace" || tool === "redacttext") {
      drag.current = { mode: "text", start: p };
    } else if (tool === "ink") {
      drag.current = { mode: "ink", start: p };
      setDraft({ kind: "ink", points: [p] });
    } else if (tool === "line" || tool === "arrow" || tool === "callout" || tool === "distance") {
      drag.current = { mode: "line", start: p };
      setDraft({ kind: "line", from: p, to: p });
    } else {
      drag.current = { mode: "box", start: p };
      setDraft({ kind: "box", from: p, to: p });
    }
  };

  /** Make the shape whose corners have been clicked, if there are enough of them. */
  const finishPath = (points: Point[]) => {
    setPath(null);
    const closed = CLOSED_TOOLS.includes(tool);
    if (points.length < (closed ? 3 : 2)) return;
    const kind = MEASURE_KIND[tool];
    if (kind) props.onCreate({ type: "Measure", kind, points, color, width: strokeWidth, scale });
    else props.onCreate({ type: closed ? "Polygon" : "PolyLine", points, color, width: strokeWidth, cloudy: tool === "cloud" });
  };

  pathNow.current = { path, finishPath };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    // Between clicks of a shape made a corner at a time, the next side follows the pointer.
    if (!d && path) {
      const hover = toPoint(e);
      setPath((current) => current && { ...current, hover });
    }
    if (!d) return;
    if (d.mode === "move") {
      const [dx, dy] = traveled(d, e);
      setDraft({ kind: "move", id: d.id, dx, dy });
    } else if (d.mode === "resize") {
      const [sx, sy] = scaleFor(d.annot, traveled(d, e));
      setDraft({ kind: "resize", id: d.annot.id, sx, sy });
    } else if (d.mode === "textline") {
      // Upright paragraphs can be dragged; a press that does not travel opens the text for typing.
      if (!isParagraph(d.line) || d.line.angle !== 0) return;
      const now = toPoint(e);
      const [dx, dy] = [now[0] - d.start[0], now[1] - d.start[1]];
      if (!draft && Math.hypot(dx, dy) * cssScale < 4) return;
      setDraft(d.edge ? { kind: "para", bounds: d.line.bounds, dx: 0, dy: 0, dw: dx } : { kind: "para", bounds: d.line.bounds, dx, dy, dw: 0 });
    } else if (d.mode === "text") {
      previewSelection(d.start, toPoint(e));
    } else if (d.mode === "ink") {
      const p = toPoint(e);
      setDraft((current) => {
        if (current?.kind !== "ink") return current;
        const last = current.points[current.points.length - 1];
        // Skip points closer than half a point to keep the stroke light.
        if (Math.hypot(p[0] - last[0], p[1] - last[1]) < 0.5) return current;
        return { kind: "ink", points: [...current.points, p] };
      });
    } else if (d.mode === "box" || d.mode === "line") {
      setDraft({ kind: d.mode, from: d.start, to: toPoint(e) });
    }
  };

  const activateField = async (field: FieldInfo) => {
    const triggers = scripted.get(field.id) ?? [];
    if (field.kind === "checkbox" || field.kind === "radio") {
      // A click on a check box gives it the keyboard; its mouse-up script runs as part of the toggle.
      void scripting?.focus(index, field.id, triggers);
      return props.onToggleField(field.id);
    }
    let now = field;
    if (scripting && (triggers.includes("Fo") || triggers.includes("U"))) {
      // These run before anything is typed, and may change what there is to type into.
      await Promise.all([scripting.focus(index, field.id, triggers), mouse(field.id, "U")]);
      now = (await engine.call("getFields", index)).find((f) => f.id === field.id) ?? field;
    }
    openEditor({ rect: now.bounds, text: now.value, target: { field: now } });
  };

  const onPointerUp = async (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    const finished = draft;
    setDraft(null);
    if (!d) return;
    const p = toPoint(e);

    // Editors are opened here, on release: opening one on press would lose
    // focus straight away to the press's own focus change.
    switch (d.mode) {
      case "move": {
        const [dx, dy] = traveled(d, e);
        if (Math.hypot(dx, dy) > 1) props.onMove(d.id, dx, dy);
        break;
      }
      case "resize": {
        const [sx, sy] = scaleFor(d.annot, traveled(d, e));
        if (Math.abs(sx - 1) > 0.02 || Math.abs(sy - 1) > 0.02) props.onResize(d.annot.id, sx, sy);
        break;
      }
      case "field":
        void activateField(d.field);
        break;
      case "textline":
        if (finished?.kind === "para" && isParagraph(d.line)) {
          const [left, , right] = d.line.bounds;
          props.onMoveText(d.line, d.edge ? { width: Math.max(36, right - left + finished.dw) } : { at: [d.line.quad[0] + finished.dx, d.line.quad[1] + finished.dy] });
        } else if (!d.edge) openEditor({ rect: d.line.bounds, text: d.line.text, target: { line: d.line } });
        break;
      case "place": {
        const stamp = stampOf(tool);
        if (stamp) {
          const [w, h] = STAMP_SIZE;
          props.onCreate({ type: "NamedStamp", rect: [p[0] - w / 2, p[1] - h / 2, p[0] + w / 2, p[1] + h / 2], name: stamp });
        } else if (tool === "attach") props.onAttach?.(p);
        else props.onPlace(p);
        break;
      }
      case "path": {
        const points = path?.points ?? [];
        const near = (q: Point | undefined) => !!q && Math.hypot(q[0] - p[0], q[1] - p[1]) * cssScale < CLOSE_ENOUGH;
        // A second click on the last corner, or on the first to close an outline, finishes.
        if (near(points[points.length - 1]) || (CLOSED_TOOLS.includes(tool) && points.length > 2 && near(points[0]))) finishPath(points);
        else setPath({ points: [...points, p], hover: p });
        break;
      }
      case "caret":
        openEditor({
          rect: [p[0], p[1], p[0] + NOTE_EDITOR[0] / cssScale, p[1] + NOTE_EDITOR[1] / cssScale],
          text: "",
          target: { create: "Caret", at: p },
        });
        break;
      case "note":
        openEditor({
          rect: [p[0], p[1], p[0] + NOTE_EDITOR[0] / cssScale, p[1] + NOTE_EDITOR[1] / cssScale],
          text: "",
          target: { create: "Text", at: p },
        });
        break;
      case "text": {
        const selection = await engine.call("selectText", index, d.start, p).catch(() => null);
        if (!selection?.quads.length) break;
        const markup = MARKUP[tool];
        if (tool === "replace") {
          // The replacement is typed just under the end of the text it replaces.
          const last = selection.quads[selection.quads.length - 1];
          openEditor({
            rect: [last[6], last[7], last[6] + NOTE_EDITOR[0] / cssScale, last[7] + NOTE_EDITOR[1] / cssScale],
            text: "",
            target: { create: "Replace", quads: selection.quads },
          });
        } else if (tool === "redacttext") props.onRedactText?.(selection.quads);
        else if (markup) props.onCreate({ type: markup, quads: selection.quads, color });
        else props.onTextSelection(selection);
        break;
      }
      case "ink":
        if (finished?.kind === "ink" && finished.points.length > 1) {
          props.onCreate({ type: "Ink", strokes: [finished.points], color, width: strokeWidth });
        }
        break;
      case "line":
        if (Math.hypot(p[0] - d.start[0], p[1] - d.start[1]) <= 2) break;
        if (tool === "callout") {
          // Dragged from what the note is about to where its box goes; the box opens for typing.
          const left = p[0] >= d.start[0] ? p[0] : p[0] - DEFAULT_TEXT_BOX[0];
          openEditor({
            rect: [left, p[1] - DEFAULT_TEXT_BOX[1] / 2, left + DEFAULT_TEXT_BOX[0], p[1] + DEFAULT_TEXT_BOX[1] / 2],
            text: "",
            target: { create: "Callout", tip: d.start },
          });
        } else if (tool === "distance") {
          props.onCreate({ type: "Measure", kind: "distance", points: [d.start, p], color, width: strokeWidth, scale });
        } else {
          props.onCreate({
            type: "Line",
            from: d.start,
            to: p,
            color,
            width: strokeWidth,
            arrow: tool === "arrow",
          });
        }
        break;
      case "box": {
        let rect = normalize(d.start, p);
        const tiny = rect[2] - rect[0] < 3 || rect[3] - rect[1] < 3;
        if (tool === "addtext") {
          // A click starts text that runs to near the page's edge; a drag sets the width it wraps to.
          const line = textStyle.size * TEXT_LEADING;
          if (tiny) rect = [p[0], p[1] - line / 2, Math.max(p[0] + 72, page.width - 36), p[1] + line / 2];
          openEditor({ rect: [rect[0], rect[1], rect[2], Math.max(rect[3], rect[1] + line)], text: "", target: { create: "PageText" } });
        } else if (tool === "textbox") {
          if (tiny) rect = [p[0], p[1], p[0] + DEFAULT_TEXT_BOX[0], p[1] + DEFAULT_TEXT_BOX[1]];
          openEditor({ rect, text: "", target: { create: "FreeText" } });
        } else if (!tiny) {
          props.onCreate({
            type: tool === "ellipse" ? "Circle" : "Square",
            rect,
            color,
            width: strokeWidth,
          });
        }
        break;
      }
    }
  };

  const onDoubleClick = () => {
    // The first click of the pair selected the annotation. (The event's own
    // target is no use here: pointer capture retargets it to the layer.)
    const hit = tool === "select" ? annots.find((a) => a.id === props.selectedId) : undefined;
    if (!hit?.hasText) return;
    const [x, y] = hit.bounds;
    const freeText = hit.type === "FreeText";
    const rect: Rect = freeText
      ? hit.bounds
      : [x, y, x + NOTE_EDITOR[0] / cssScale, y + NOTE_EDITOR[1] / cssScale];
    openEditor({ rect, text: hit.contents, target: { edit: hit.id, freeText } });
  };

  /** Close the editor, saving `text` unless `cancel`; optionally open another. */
  const closeEditor = (text: string, contentHeight: number, cancel = false, next: Editor | null = null) => {
    const current = editor;
    if (!current || editorDone.current) return;
    editorDone.current = true;
    if (next) openEditor(next);
    else setEditor(null);
    if (cancel) return;

    const { target, rect } = current;
    if ("field" in target) {
      // The editor goes at once, so that what is typed next lands in whatever is open next. Changes typed here that a
      // keystroke script is still being asked about are waited for, and the field is given the text as it is after them.
      const el = editorEl.current as HTMLInputElement | HTMLTextAreaElement | null;
      const id = target.field.id;
      if (typing.current.pending && el) void typing.current.done.then(() => el.value !== current.text && props.onSetField(id, el.value));
      else if (text !== current.text) props.onSetField(id, text);
    } else if ("edit" in target) {
      if (text !== current.text) props.onEditText(target.edit, text);
    } else if ("create" in target && text.trim()) {
      if (target.create === "PageText") {
        props.onAddText({ at: [rect[0], rect[1]], width: rect[2] - rect[0], leading: TEXT_LEADING }, text.replace(/\s+$/, ""), textStyle);
      } else if (target.create === "Caret") {
        props.onCreate({ type: "Caret", at: target.at, text, color });
      } else if (target.create === "Replace") {
        props.onCreate({ type: "Replace", quads: target.quads, text, color });
      } else if (target.create === "Callout") {
        const bottom = Math.max(rect[3], rect[1] + contentHeight / cssScale);
        props.onCreate({ type: "Callout", rect: [rect[0], rect[1], rect[2], bottom], tip: target.tip, text, color, fontSize: FREE_TEXT_SIZE });
      } else if (target.create === "Text") {
        props.onCreate({ type: "Text", at: target.at, text, color });
      } else {
        // Grow the box downwards if the text needs more room than was dragged.
        const bottom = Math.max(rect[3], rect[1] + contentHeight / cssScale);
        props.onCreate({
          type: "FreeText",
          rect: [rect[0], rect[1], rect[2], bottom],
          text,
          color,
          fontSize: FREE_TEXT_SIZE,
        });
      }
    }
  };

  /**
   * Close the editor for a line of page text. Each stretch of the edited text
   * keeps the style of the run it was typed into.
   */
  const closeLineEditor = (el: HTMLElement, cancel = false) => {
    const line = editorLine;
    if (!line || editorDone.current) return;
    editorDone.current = true;
    setEditor(null);
    if (cancel) return;
    const parts: TextPart[] = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.nodeValue ?? "";
      const span = node.parentElement?.closest<HTMLElement>("[data-run]");
      // Text the browser put outside every span continues the run before it.
      const run = span ? Number(span.dataset.run) : (parts[parts.length - 1]?.run ?? 0);
      const format = span?.dataset.format;
      const last = parts[parts.length - 1];
      if (last?.run === run && JSON.stringify(last.format) === format) last.text += text;
      else if (text) parts.push(format ? { text, run, format: JSON.parse(format) } : { text, run });
    }
    const unchanged =
      parts.length === line.runs.length && parts.every((p, i) => p.run === i && !p.format && p.text === line.runs[i].text);
    if (!unchanged) props.onReplaceText(line, parts);
  };

  // A field's value can change under its open editor: Tab opens the next field before the one just left has been
  // given its text, and that may be a field worked out from it. While nothing has been typed, the editor follows.
  useEffect(() => {
    if (!editor || !("field" in editor.target)) return;
    const id = editor.target.field.id;
    const now = fields.find((f) => f.id === id);
    const el = editorEl.current as HTMLInputElement | HTMLTextAreaElement | null;
    if (!now || !el || now.value === editor.text || el.value !== editor.text || typing.current.pending) return;
    el.value = now.value;
    setEditor({ ...editor, text: now.value, target: { field: now } });
  }, [fields]); // eslint-disable-line react-hooks/exhaustive-deps

  /** The next text field after `field` that can be typed into, for Tab. */
  const nextTextField = (field: FieldInfo, backwards: boolean): Editor | null => {
    const fillable = fields.filter((f) => f.kind === "text" && !f.readOnly);
    const at = fillable.findIndex((f) => f.id === field.id);
    const next = fillable[(at + (backwards ? -1 : 1) + fillable.length) % fillable.length];
    if (!next || next.id === field.id) return null;
    return { rect: next.bounds, text: next.value, target: { field: next } };
  };

  const stroke = cssColor(color);
  const selected = annots.find((a) => a.id === props.selectedId);
  const handle = HANDLE / cssScale;

  const editorStyle = editor && {
    left: editor.rect[0] * cssScale,
    top: editor.rect[1] * cssScale,
    width: Math.max(60, (editor.rect[2] - editor.rect[0]) * cssScale),
    height: Math.max(22, (editor.rect[3] - editor.rect[1]) * cssScale),
  };
  const editorField = editor && "field" in editor.target ? editor.target.field : null;
  const editorLine = editor && "line" in editor.target ? editor.target.line : null;
  const editingPageText = !!editor && "create" in editor.target && editor.target.create === "PageText";
  /** Finish whichever editor is open, keeping what was typed. */
  const commitEditor = () => {
    const el = editorEl.current;
    if (!el || !editor) return;
    if ("line" in editor.target) closeLineEditor(el);
    else closeEditor((el as HTMLTextAreaElement).value, el.scrollHeight);
  };
  const editingFreeText =
    editor &&
    ("create" in editor.target
      ? editor.target.create === "FreeText" || editor.target.create === "Callout"
      : "edit" in editor.target && editor.target.freeText);

  type TextControl = HTMLInputElement | HTMLTextAreaElement;
  const onEditorKeyDown = (e: React.KeyboardEvent<TextControl>, singleLine: boolean) => {
    e.stopPropagation();
    const el = e.currentTarget;
    if (e.key === "Escape") {
      closeEditor("", 0, true);
    } else if (e.key === "Enter" && (singleLine || e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      closeEditor(el.value, el.scrollHeight);
    } else if (e.key === "Tab" && editorField) {
      e.preventDefault();
      const next = nextTextField(editorField, e.shiftKey);
      closeEditor(el.value, el.scrollHeight, false, next);
    }
  };

  return (
    <>
      <svg
        ref={svg}
        className={`annot-layer tool-${tool}`}
        viewBox={`0 0 ${page.width} ${page.height}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          drag.current = null;
          setDraft(null);
        }}
        onDoubleClick={onDoubleClick}
      >
        {(draft?.kind === "text" ? draft.quads : props.textSelection)?.map((q, i) => (
          <polygon key={i} className="text-selection" points={quadPoints(q)} />
        ))}

        {fields
          .filter((f) => !f.readOnly && f.kind !== "other")
          .map((f) => (
            <rect
              key={f.id}
              data-field={f.id}
              onPointerEnter={() => void mouse(f.id, "E")}
              onPointerLeave={() => void mouse(f.id, "X")}
              className={`field-hit ${f.kind}`}
              x={f.bounds[0]}
              y={f.bounds[1]}
              width={f.bounds[2] - f.bounds[0]}
              height={f.bounds[3] - f.bounds[1]}
            >
              <title>{f.name}</title>
            </rect>
          ))}

        {lines.map((l, i) => (
          <polygon key={i} data-line={i} className="line-hit" points={quadPoints(l.quad)} />
        ))}
        {tool === "editpara" &&
          lines.map(
            (l, i) =>
              l.angle === 0 && (
                <rect key={i} data-width={i} className="line-width" x={l.bounds[2] + 1} y={l.bounds[1]} width={6 / cssScale} height={l.bounds[3] - l.bounds[1]}>
                  <title>Drag to change the width the paragraph wraps to</title>
                </rect>
              ),
          )}
        {draft?.kind === "para" && (
          <rect
            className="line-moving"
            x={draft.bounds[0] + draft.dx}
            y={draft.bounds[1] + draft.dy}
            width={Math.max(36, draft.bounds[2] - draft.bounds[0] + draft.dw)}
            height={draft.bounds[3] - draft.bounds[1]}
          />
        )}

        {annots.map((a) => {
          const active = draft && "id" in draft && draft.id === a.id ? draft : null;
          const [x, y] = [a.bounds[0] - 2, a.bounds[1] - 2];
          const w = a.bounds[2] - a.bounds[0] + 4;
          const h = a.bounds[3] - a.bounds[1] + 4;
          return (
            <rect
              key={a.id}
              data-annot={a.id}
              className={`annot-hit${a.id === props.selectedId ? " selected" : ""}${a.movable ? " movable" : ""}`}
              x={x}
              y={y}
              width={active?.kind === "resize" ? w * active.sx : w}
              height={active?.kind === "resize" ? h * active.sy : h}
              transform={active?.kind === "move" ? `translate(${active.dx} ${active.dy})` : undefined}
            />
          );
        })}

        {tool === "select" && selected?.resizable && !draft && !editor && (
          <rect
            data-resize=""
            className="resize-handle"
            x={selected.bounds[2] + 2 - handle / 2}
            y={selected.bounds[3] + 2 - handle / 2}
            width={handle}
            height={handle}
          >
            <title>Drag to resize</title>
          </rect>
        )}

        {draft?.kind === "ink" && (
          <polyline
            className="draft"
            points={draft.points.map((p) => p.join(",")).join(" ")}
            stroke={stroke}
            strokeWidth={strokeWidth}
          />
        )}
        {path &&
          (() => {
            const all = [...path.points, path.hover];
            const kind = MEASURE_KIND[tool];
            return (
              <>
                {CLOSED_TOOLS.includes(tool) ? (
                  <polygon className="draft" points={all.map((p) => p.join(",")).join(" ")} stroke={stroke} strokeWidth={strokeWidth} />
                ) : (
                  <polyline className="draft" points={all.map((p) => p.join(",")).join(" ")} stroke={stroke} strokeWidth={strokeWidth} />
                )}
                {path.points.map((p, i) => (
                  <circle key={i} className="draft-corner" cx={p[0]} cy={p[1]} r={3 / cssScale} />
                ))}
                {kind && all.length > 1 && (
                  <text className="draft-label" x={path.hover[0] + 8 / cssScale} y={path.hover[1] - 8 / cssScale} fontSize={12 / cssScale}>
                    {measure(kind, all, scale).label}
                  </text>
                )}
              </>
            );
          })()}
        {draft?.kind === "line" && tool === "distance" && (
          <text className="draft-label" x={draft.to[0] + 8 / cssScale} y={draft.to[1] - 8 / cssScale} fontSize={12 / cssScale}>
            {measure("distance", [draft.from, draft.to], scale).label}
          </text>
        )}
        {draft?.kind === "line" && (
          <line
            className="draft"
            x1={draft.from[0]}
            y1={draft.from[1]}
            x2={draft.to[0]}
            y2={draft.to[1]}
            stroke={stroke}
            strokeWidth={strokeWidth}
          />
        )}
        {draft?.kind === "box" &&
          (() => {
            const [x0, y0, x1, y1] = normalize(draft.from, draft.to);
            if (tool === "ellipse") {
              return (
                <ellipse
                  className="draft"
                  cx={(x0 + x1) / 2}
                  cy={(y0 + y1) / 2}
                  rx={(x1 - x0) / 2}
                  ry={(y1 - y0) / 2}
                  stroke={stroke}
                  strokeWidth={strokeWidth}
                />
              );
            }
            return (
              <rect
                className={tool === "textbox" ? "draft text-box" : "draft"}
                x={x0}
                y={y0}
                width={x1 - x0}
                height={y1 - y0}
                stroke={stroke}
                strokeWidth={tool === "textbox" ? 1 : strokeWidth}
              />
            );
          })()}
      </svg>

      {editor && editorStyle && editorField?.options.length && !editorField.editable ? (
        // Combo and list boxes: pick one of the field's options.
        <select
          key={editorField.id}
          className="annot-editor field"
          aria-label={editorField.name}
          autoFocus
          size={editorField.kind === "list" ? Math.min(6, editorField.options.length) : undefined}
          defaultValue={editor.text}
          style={{ ...editorStyle, height: editorField.kind === "list" ? undefined : editorStyle.height }}
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Escape") closeEditor("", 0, true);
          }}
          onChange={async (e) => {
            const chosen = e.currentTarget.value;
            // Choosing is a keystroke to a field's script, which may refuse it.
            const result = scripted.get(editorField.id)?.includes("K")
              ? await scripting?.keystroke(index, editorField.id, { value: editor.text, change: chosen, selStart: 0, selEnd: editor.text.length })
              : null;
            closeEditor(chosen, 0, result?.rc === false);
          }}
          onBlur={() => closeEditor("", 0, true)}
        >
          {editorField.options.map((option) => (
            <option key={option}>{option}</option>
          ))}
        </select>
      ) : editor && editorLine ? (
        // A line of page text, edited where it lies: at its own angle and
        // size, with each run in a font like its own.
        <div
          className={`annot-editor line${isParagraph(editorLine) ? " paragraph" : ""}`}
          role="textbox"
          aria-label={isParagraph(editorLine) ? "Paragraph of text" : "Line of text"}
          contentEditable
          suppressContentEditableWarning
          spellCheck={false}
          ref={(el) => {
            editorEl.current = el;
            if (!el || el === document.activeElement || inFormatBar(document.activeElement)) return;
            el.focus();
            // Start with the caret at the end of the line.
            const range = document.createRange();
            range.selectNodeContents(el);
            range.collapse(false);
            getSelection()?.removeAllRanges();
            getSelection()?.addRange(range);
          }}
          style={{
            left: editorLine.quad[0] * cssScale,
            top: editorLine.quad[1] * cssScale,
            ...(isParagraph(editorLine)
              ? {
                  // A paragraph wraps at its own width and grows downwards.
                  width: Math.hypot(editorLine.quad[2] - editorLine.quad[0], editorLine.quad[3] - editorLine.quad[1]) * cssScale + 10,
                  minHeight: Math.hypot(editorLine.quad[4] - editorLine.quad[0], editorLine.quad[5] - editorLine.quad[1]) * cssScale,
                  lineHeight: `${(Math.hypot(editorLine.quad[4] - editorLine.quad[0], editorLine.quad[5] - editorLine.quad[1]) / editorLine.lineCount) * cssScale}px`,
                }
              : {
                  height: Math.hypot(editorLine.quad[4] - editorLine.quad[0], editorLine.quad[5] - editorLine.quad[1]) * cssScale,
                  minWidth: Math.hypot(editorLine.quad[2] - editorLine.quad[0], editorLine.quad[3] - editorLine.quad[1]) * cssScale + 24,
                }),
            transform: `translate(-3px, -1.5px) rotate(${editorLine.angle}deg)`,
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onPaste={(e) => {
            // Plain text only, on one line.
            e.preventDefault();
            const text = e.clipboardData.getData("text/plain").replace(/s+/g, " ");
            document.execCommand("insertText", false, text);
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Escape") closeLineEditor(e.currentTarget, true);
            else if (e.key === "Enter") {
              e.preventDefault();
              closeLineEditor(e.currentTarget);
            } else if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "b" || e.key === "i")) {
              e.preventDefault();
              const now = { ...editorLine.runs[0].style, ...lineFormat };
              applyFormat(e.key === "b" ? { bold: !now.bold } : { italic: !now.italic });
            }
          }}
          onBlur={(e) => {
            if (!inFormatBar(e.relatedTarget)) return closeLineEditor(e.currentTarget);
            // The format bar has the keyboard: remember what was selected for it to change.
            const selection = getSelection();
            if (selection?.rangeCount && e.currentTarget.contains(selection.anchorNode)) savedRange.current = selection.getRangeAt(0).cloneRange();
          }}
        >
          {editorLine.runs.map((run, i) => (
            <span
              key={i}
              data-run={i}
              style={{
                fontSize: run.style.size * cssScale,
                fontFamily: FONT_FAMILY[run.style.family],
                fontWeight: run.style.bold ? 700 : 400,
                fontStyle: run.style.italic ? "italic" : "normal",
                color: cssColor(run.style.color),
              }}
            >
              {run.text}
            </span>
          ))}
        </div>
      ) : editor && editorStyle && editorField && !editorField.multiline ? (
        <input
          key={editorField.id}
          className="annot-editor field"
          type={editorField.password ? "password" : "text"}
          aria-label={editorField.name}
          autoFocus
          autoComplete="off"
          maxLength={editorField.maxLength || undefined}
          defaultValue={editor.text}
          list={editorField.editable ? `options-${index}-${editorField.id}` : undefined}
          ref={(el) => {
            editorEl.current = el;
          }}
          style={editorStyle}
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => onEditorKeyDown(e, true)}
          onBlur={(e) => {
            const el = e.currentTarget;
            closeEditor(el.value, 0);
          }}
        />
      ) : editor && editorStyle ? (
        <textarea
          key={editorField?.id ?? "annotation"}
          className={editorField ? "annot-editor field" : "annot-editor"}
          aria-label={editorField?.name ?? "Annotation text"}
          autoFocus
          maxLength={editorField?.maxLength || undefined}
          defaultValue={editor.text}
          ref={(el) => {
            editorEl.current = el;
          }}
          style={{
            ...editorStyle,
            // Text boxes are edited at the size they will appear on the page.
            fontSize: editingFreeText ? FREE_TEXT_SIZE * cssScale : undefined,
            // New page text is typed where it will lie, looking as it will.
            ...(editingPageText && {
              left: editorStyle.left - EDITOR_INSET[0],
              top: editorStyle.top - EDITOR_INSET[1],
              width: editorStyle.width + 2 * EDITOR_INSET[0],
              lineHeight: TEXT_LEADING,
              background: "rgba(255, 255, 255, 0.85)",
              ...formatCss(textStyle),
            }),
          }}
          onInput={
            editingPageText
              ? (e) => {
                  // The box grows downwards with what is typed.
                  const el = e.currentTarget;
                  if (el.scrollHeight > el.clientHeight) el.style.height = `${el.scrollHeight + 3}px`;
                }
              : undefined
          }
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (editingPageText && (e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "b" || e.key === "i")) {
              e.preventDefault();
              e.stopPropagation();
              return applyFormat(e.key === "b" ? { bold: !textStyle.bold } : { italic: !textStyle.italic });
            }
            onEditorKeyDown(e, false);
          }}
          onBlur={(e) => {
            const el = e.currentTarget;
            if (!inFormatBar(e.relatedTarget)) closeEditor(el.value, el.scrollHeight);
          }}
        />
      ) : null}
      {editorField?.editable && (
        <datalist id={`options-${index}-${editorField.id}`}>
          {editorField.options.map((option) => (
            <option key={option} value={option} />
          ))}
        </datalist>
      )}
      {editor && (editorLine || editingPageText) && (
        // The look of the text being typed. It sits above the text, or below it at the top of the page.
        <div
          className="annot-format"
          style={(() => {
            const [x, y] = editorLine ? [editorLine.bounds[0], editorLine.bounds[1]] : [editor.rect[0], editor.rect[1]];
            const bottom = editorLine ? editorLine.bounds[3] : editor.rect[3];
            return { left: Math.max(0, x * cssScale), top: y * cssScale > 52 ? y * cssScale - 48 : bottom * cssScale + 12 };
          })()}
          onPointerDown={(e) => e.stopPropagation()}
          onBlur={(e) => {
            // Leaving the bar for anywhere but the text finishes the edit, as leaving the text does.
            if (!e.currentTarget.contains(e.relatedTarget) && e.relatedTarget !== editorEl.current) commitEditor();
          }}
        >
          <FormatBar value={editorLine ? { ...editorLine.runs[0].style, ...lineFormat } : textStyle} onChange={applyFormat} />
        </div>
      )}
    </>
  );
}
