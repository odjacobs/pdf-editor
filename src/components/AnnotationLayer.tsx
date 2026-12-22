import { useEffect, useRef, useState } from "react";
import type { EngineClient } from "../engine/client";
import type {
  AnnotInfo,
  AnnotSpec,
  FieldInfo,
  MarkupType,
  PageInfo,
  Point,
  Quad,
  Rect,
  Rgb,
  TextLine,
  TextParagraph,
  TextPart,
  TextSelection,
  TextStyle,
} from "../engine/types";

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
  | "editpara";

const MARKUP: Partial<Record<Tool, MarkupType>> = {
  highlight: "Highlight",
  underline: "Underline",
  strikeout: "StrikeOut",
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
  | { kind: "resize"; id: number; sx: number; sy: number };

/** Where the pointer was pressed, on screen. */
interface Press {
  clientX: number;
  clientY: number;
}

type Drag =
  | { mode: "ink" | "box" | "line" | "text" | "note" | "place"; start: Point }
  | ({ mode: "move"; id: number } & Press)
  | ({ mode: "resize"; annot: AnnotInfo } & Press)
  | { mode: "field"; field: FieldInfo }
  | { mode: "textline"; line: TextLine | TextParagraph };

/** An open in-place editor: annotation text, or a form field's value. */
interface Editor {
  rect: Rect;
  text: string;
  target:
    | { create: "FreeText" }
    | { create: "Text"; at: Point }
    | { edit: number; freeText: boolean }
    | { field: FieldInfo }
    /** A line of page text, or a whole paragraph of it. */
    | { line: TextLine | TextParagraph };
}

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
  onReplaceText: (line: TextLine | TextParagraph, parts: TextPart[]) => void;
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
  /** The page's own text, read only while the Edit text tool is in use. */
  const [lines, setLines] = useState<(TextLine | TextParagraph)[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const drag = useRef<Drag | null>(null);
  /** Text-selection previews are requested one at a time, latest point wins. */
  const preview = useRef<{ busy: boolean; next: Point | null }>({ busy: false, next: null });
  /** Set once the open editor has been committed or canceled. */
  const editorDone = useRef(false);

  useEffect(() => {
    if (!visible) return;
    let stale = false;
    Promise.all([engine.call("getAnnotations", index), engine.call("getFields", index)])
      .then(([annotList, fieldList]) => {
        if (stale) return;
        setAnnots(annotList);
        setFields(fieldList);
      })
      .catch((err) => console.error(`Reading annotations on page ${index + 1} failed`, err));
    return () => {
      stale = true;
    };
  }, [engine, index, revision, visible]);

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

  const openEditor = (next: Editor) => {
    editorDone.current = false;
    setEditor(next);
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
    if (e.button !== 0 || editor) return;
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
      if (field) {
        props.onSelect(null);
        drag.current = { mode: "field", field };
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
      const at = idAttr(e, "data-line");
      if (at !== null && lines[at]) drag.current = { mode: "textline", line: lines[at] };
    } else if (tool === "note") {
      drag.current = { mode: "note", start: p };
    } else if (PLACE_TOOLS.includes(tool)) {
      drag.current = { mode: "place", start: p };
    } else if (MARKUP[tool]) {
      drag.current = { mode: "text", start: p };
    } else if (tool === "ink") {
      drag.current = { mode: "ink", start: p };
      setDraft({ kind: "ink", points: [p] });
    } else if (tool === "line" || tool === "arrow") {
      drag.current = { mode: "line", start: p };
      setDraft({ kind: "line", from: p, to: p });
    } else {
      drag.current = { mode: "box", start: p };
      setDraft({ kind: "box", from: p, to: p });
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    if (d.mode === "move") {
      const [dx, dy] = traveled(d, e);
      setDraft({ kind: "move", id: d.id, dx, dy });
    } else if (d.mode === "resize") {
      const [sx, sy] = scaleFor(d.annot, traveled(d, e));
      setDraft({ kind: "resize", id: d.annot.id, sx, sy });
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

  const activateField = (field: FieldInfo) => {
    if (field.kind === "checkbox" || field.kind === "radio") props.onToggleField(field.id);
    else openEditor({ rect: field.bounds, text: field.value, target: { field } });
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
        activateField(d.field);
        break;
      case "textline":
        openEditor({ rect: d.line.bounds, text: d.line.text, target: { line: d.line } });
        break;
      case "place":
        props.onPlace(p);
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
        if (markup) props.onCreate({ type: markup, quads: selection.quads, color });
        else props.onTextSelection(selection);
        break;
      }
      case "ink":
        if (finished?.kind === "ink" && finished.points.length > 1) {
          props.onCreate({ type: "Ink", strokes: [finished.points], color, width: strokeWidth });
        }
        break;
      case "line":
        if (Math.hypot(p[0] - d.start[0], p[1] - d.start[1]) > 2) {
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
        if (tool === "textbox") {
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
      if (text !== current.text) props.onSetField(target.field.id, text);
    } else if ("edit" in target) {
      if (text !== current.text) props.onEditText(target.edit, text);
    } else if ("create" in target && text.trim()) {
      if (target.create === "Text") {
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
      const last = parts[parts.length - 1];
      if (last?.run === run) last.text += text;
      else if (text) parts.push({ text, run });
    }
    const unchanged =
      parts.length === line.runs.length && parts.every((p, i) => p.run === i && p.text === line.runs[i].text);
    if (!unchanged) props.onReplaceText(line, parts);
  };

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
  const editingFreeText =
    editor &&
    ("create" in editor.target
      ? editor.target.create === "FreeText"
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
      closeEditor(el.value, el.scrollHeight, false, nextTextField(editorField, e.shiftKey));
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

      {editor && editorStyle && editorField?.options.length ? (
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
          onChange={(e) => closeEditor(e.currentTarget.value, 0)}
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
            if (!el || el === document.activeElement) return;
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
            }
          }}
          onBlur={(e) => closeLineEditor(e.currentTarget)}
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
          style={editorStyle}
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => onEditorKeyDown(e, true)}
          onBlur={(e) => closeEditor(e.currentTarget.value, 0)}
        />
      ) : editor && editorStyle ? (
        <textarea
          key={editorField?.id ?? "annotation"}
          className={editorField ? "annot-editor field" : "annot-editor"}
          aria-label={editorField?.name ?? "Annotation text"}
          autoFocus
          maxLength={editorField?.maxLength || undefined}
          defaultValue={editor.text}
          style={{
            ...editorStyle,
            // Text boxes are edited at the size they will appear on the page.
            fontSize: editingFreeText ? FREE_TEXT_SIZE * cssScale : undefined,
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => onEditorKeyDown(e, false)}
          onBlur={(e) => closeEditor(e.currentTarget.value, e.currentTarget.scrollHeight)}
        />
      ) : null}
    </>
  );
}
