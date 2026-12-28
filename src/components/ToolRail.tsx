import { useState, type ReactNode } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Popover, type PopoverTriggerRenderProps } from "@astryxdesign/core/Popover";
import { Selector } from "@astryxdesign/core/Selector";
import { ToggleButton } from "@astryxdesign/core/ToggleButton";
import {
  Check,
  Circle,
  Cloud,
  Hexagon,
  MessageSquareShare,
  Paperclip,
  Replace,
  Ruler,
  Scan,
  Spline,
  Stamp,
  TextCursor,
  Waves,
  Waypoints,
  Highlighter,
  Layers2,
  Minus,
  MousePointer2,
  MoveUpRight,
  Pencil,
  Pilcrow,
  EyeOff,
  SquareDashed,
  SquareMousePointer,
  SquareCheck,
  CircleDot,
  ChevronsUpDown,
  List as ListIcon,
  RectangleHorizontal,
  PenLine,
  Image as ImageIcon,
  ImagePlus,
  Link2,
  Signature,
  FileSignature,
  Square,
  StickyNote,
  Strikethrough,
  TextCursorInput,
  Trash2,
  Type,
  Underline,
  X,
  type LucideIcon,
} from "lucide-react";
import type { Rgb, StampName } from "../engine/types";
import { cssColor, type Tool } from "./AnnotationLayer";

/** The ready-made stamps, by their names in a PDF and as shown. */
const STAMPS: [StampName, string][] = [
  ["Approved", "Approved"],
  ["NotApproved", "Not approved"],
  ["Draft", "Draft"],
  ["Final", "Final"],
  ["Confidential", "Confidential"],
  ["ForComment", "For comment"],
  ["Void", "Void"],
  ["Expired", "Expired"],
  ["Sold", "Sold"],
  ["TopSecret", "Top secret"],
  ["AsIs", "As is"],
  ["Departmental", "Departmental"],
  ["Experimental", "Experimental"],
  ["ForPublicRelease", "For public release"],
  ["NotForPublicRelease", "Not for public release"],
];

/** The choices for how solid an annotation is, in percent. */
const OPACITIES = [100, 75, 50, 25];

interface ToolDef {
  id: Tool;
  label: string;
  hint: string;
  icon: LucideIcon;
}

/** The tools, in the groups the rail shows them in: one button per group. */
const GROUPS: { title: string; tools: ToolDef[] }[] = [
  {
    title: "Select",
    tools: [{ id: "select", label: "Select", hint: "Select text and comments", icon: MousePointer2 }],
  },
  {
    title: "Comment",
    tools: [
      { id: "note", label: "Sticky note", hint: "Click to add a sticky note", icon: StickyNote },
      { id: "textbox", label: "Text box", hint: "Click or drag. Then type the text", icon: Type },
      { id: "callout", label: "Callout", hint: "Drag from the item to the position for the text box. Then type the text", icon: MessageSquareShare },
      { id: "attach", label: "Attach file", hint: "Click the position for the file pin. Then select the file", icon: Paperclip },
    ],
  },
  {
    title: "Text comments",
    tools: [
      { id: "highlight", label: "Highlight", hint: "Drag over text to highlight it", icon: Highlighter },
      { id: "underline", label: "Underline", hint: "Drag over text to underline it", icon: Underline },
      { id: "strikeout", label: "Strikeout", hint: "Drag over text to add a line through it", icon: Strikethrough },
      { id: "squiggly", label: "Squiggly underline", hint: "Drag over text to add a wavy underline", icon: Waves },
      { id: "insert", label: "Insert text", hint: "Click the position for the new text. Then type it", icon: TextCursor },
      { id: "replace", label: "Replace text", hint: "Drag over the text to replace. Then type the new text", icon: Replace },
    ],
  },
  {
    title: "Draw",
    tools: [
      { id: "ink", label: "Draw", hint: "Draw a freehand line", icon: Pencil },
      { id: "rect", label: "Rectangle", hint: "Drag to draw a rectangle", icon: Square },
      { id: "ellipse", label: "Ellipse", hint: "Drag to draw an ellipse", icon: Circle },
      { id: "line", label: "Line", hint: "Drag to draw a line", icon: Minus },
      { id: "arrow", label: "Arrow", hint: "Drag to draw an arrow", icon: MoveUpRight },
      { id: "polygon", label: "Polygon", hint: "Click each corner. To stop, double-click or press Enter", icon: Hexagon },
      { id: "polyline", label: "Connected lines", hint: "Click each corner. To stop, double-click or press Enter", icon: Spline },
      { id: "cloud", label: "Cloud", hint: "Click each corner of the cloud. To stop, double-click or press Enter", icon: Cloud },
    ],
  },
  {
    title: "Stamp",
    tools: STAMPS.map(([name, label]) => ({
      id: `stamp:${name}` as Tool,
      label,
      hint: `Click to add the “${label}” stamp`,
      icon: Stamp,
    })),
  },
  {
    title: "Measure",
    tools: [
      { id: "distance", label: "Distance", hint: "Drag between two points to measure the distance", icon: Ruler },
      { id: "perimeter", label: "Perimeter", hint: "Click along a path to measure its length. To stop, double-click or press Enter", icon: Waypoints },
      { id: "area", label: "Area", hint: "Click each corner of an area to measure it. To stop, double-click or press Enter", icon: Scan },
    ],
  },
  {
    title: "Edit page text",
    tools: [
      {
        id: "edittext",
        label: "Edit line",
        hint: "Click a line of page text to change it. Other content does not move",
        icon: TextCursorInput,
      },
      {
        id: "editpara",
        label: "Edit paragraph",
        hint: "Click a paragraph to change it. The program wraps the text to fit",
        icon: Pilcrow,
      },
      { id: "addtext", label: "Add text", hint: "Click or drag to set the position of the new text. Then type it", icon: Type },
    ],
  },
  {
    title: "Edit page content",
    tools: [
      { id: "editobjects", label: "Images and drawings", hint: "Click an image or drawing to move, resize, rotate, crop or delete it", icon: ImageIcon },
      { id: "addpicture", label: "Add image", hint: "Select an image file to add to this page", icon: ImagePlus },
      { id: "editlinks", label: "Links", hint: "Drag to add a link. Click a link to move or change it", icon: Link2 },
    ],
  },
  {
    title: "Prepare form",
    tools: [
      { id: "formedit", label: "Arrange fields", hint: "Select, move and resize form fields. Double-click a field to see its properties", icon: SquareMousePointer },
      { id: "form:text", label: "Text field", hint: "Click or drag to add a text field", icon: TextCursorInput },
      { id: "form:checkbox", label: "Check box", hint: "Click to add a check box", icon: SquareCheck },
      { id: "form:radio", label: "Radio button", hint: "Click to add a radio button. Buttons with the same name make one group", icon: CircleDot },
      { id: "form:combo", label: "Drop-down list", hint: "Click or drag to add a drop-down list", icon: ChevronsUpDown },
      { id: "form:list", label: "List box", hint: "Click or drag to add a list box", icon: ListIcon },
      { id: "form:button", label: "Button", hint: "Click or drag to add a button", icon: RectangleHorizontal },
      { id: "form:signature", label: "Signature field", hint: "Click or drag to add a signature field", icon: PenLine },
    ],
  },
  {
    title: "Redact",
    tools: [
      { id: "redacttext", label: "Mark text to redact", hint: "Drag over text to mark it. The program removes nothing until you apply the redactions (Protect menu)", icon: EyeOff },
      { id: "redact", label: "Mark area to redact", hint: "Drag a box over the content to remove. Select marks to move, change or delete them", icon: SquareDashed },
    ],
  },
  {
    title: "Fill and sign",
    tools: [
      {
        id: "sign",
        label: "Sign",
        hint: "Draw or select a signature. Then click to add it",
        icon: Signature,
      },
      { id: "certsign", label: "Sign with a certificate", hint: "Drag a box for the signature. Then select the digital ID", icon: FileSignature },
      { id: "check", label: "Check mark", hint: "Click to add a check mark. Use it on forms without real fields", icon: Check },
      { id: "cross", label: "Cross", hint: "Click to add a cross", icon: X },
    ],
  },
];

/** The name of a tool, for status text. */
export function toolLabel(tool: Tool): string {
  return GROUPS.flatMap((g) => g.tools).find((t) => t.id === tool)?.label ?? "";
}

interface Props {
  tool: Tool;
  onPickTool: (tool: Tool) => void;
  palette: { name: string; rgb: Rgb }[];
  /** The color new annotations get, or the selected annotation has. */
  color: Rgb | null;
  /** False when a color would apply to nothing. */
  canPickColor: boolean;
  onPickColor: (rgb: Rgb) => void;
  strokeWidths: number[];
  strokeWidth: number;
  onStrokeWidth: (width: number) => void;
  /** How solid the selected annotation is, from 0 to 1; null when none is selected. */
  opacity: number | null;
  onOpacity: (opacity: number) => void;
  /** What Delete would remove ("annotation", "page 3", "2 pages"), or null for nothing. */
  deleteTarget: string | null;
  onDelete: () => void;
  onFlatten: () => void;
}

/**
 * The strip of tool buttons down the left edge. Each button stands for a
 * group and shows the tool last used from it: a click picks that tool, and a
 * click on the group already in use opens the rest of the group.
 */
export function ToolRail(props: Props) {
  const { tool, onPickTool } = props;
  // The tool each group's button currently stands for.
  const [shown, setShown] = useState<Record<string, Tool>>({});

  return (
    <nav className="rail" aria-label="Tools">
      {GROUPS.map((group) => {
        const current =
          group.tools.find((t) => t.id === tool) ??
          group.tools.find((t) => t.id === shown[group.title]) ??
          group.tools[0];
        return (
          <RailGroup
            key={group.title}
            title={group.title}
            tools={group.tools}
            current={current}
            isActive={current.id === tool}
            onPick={(id) => {
              setShown((all) => ({ ...all, [group.title]: id }));
              onPickTool(id);
            }}
          />
        );
      })}
      <span className="rail-gap" />
      <Flyout
        title="Color and thickness"
        trigger={(trigger) => (
          <button {...trigger} className="rail-color" title="Color and thickness" aria-label="Color and thickness">
            <span style={{ background: props.color ? cssColor(props.color) : "transparent" }} />
          </button>
        )}
      >
        {() => (
          <>
            <span className="group">
              {props.palette.map((c) => {
                const active = !!props.color && props.color.every((v, i) => Math.abs(v - c.rgb[i]) < 0.02);
                return (
                  <button
                    key={c.name}
                    className={`swatch${active ? " active" : ""}`}
                    style={{ background: cssColor(c.rgb) }}
                    title={c.name}
                    aria-label={`${c.name} color`}
                    aria-pressed={active}
                    disabled={!props.canPickColor}
                    onClick={() => props.onPickColor(c.rgb)}
                  />
                );
              })}
            </span>
            <Selector
              label="Line thickness for drawing tools"
              isLabelHidden
              size="sm"
              options={[...new Set([...props.strokeWidths, props.strokeWidth])].sort((a, b) => a - b).map((w) => ({ value: String(w), label: `${+w.toFixed(2)} pt` }))}
              value={String(props.strokeWidth)}
              onChange={(value) => props.onStrokeWidth(Number(value))}
            />
            {props.opacity !== null && (
              <Selector
                label="Opacity of the selected comment"
                isLabelHidden
                size="sm"
                options={OPACITIES.map((o) => ({ value: String(o), label: `${o}% opacity` }))}
                value={String(OPACITIES.reduce((best, o) => (Math.abs(o - props.opacity! * 100) < Math.abs(best - props.opacity! * 100) ? o : best)))}
                onChange={(value) => props.onOpacity(Number(value) / 100)}
              />
            )}
          </>
        )}
      </Flyout>
      {/* These remove work, so they are marked as such and each asks first. */}
      <Button
        variant="destructive"
        label="Delete"
        tooltip={props.deleteTarget ? `Delete ${props.deleteTarget}` : "Delete: first select a comment or pages"}
        icon={<Trash2 size={18} />}
        isIconOnly
        isDisabled={!props.deleteTarget}
        onClick={props.onDelete}
      />
      <Button
        variant="destructive"
        label="Flatten"
        tooltip="Flatten: make comments and form fields a permanent part of the pages"
        icon={<Layers2 size={18} />}
        isIconOnly
        onClick={props.onFlatten}
      />
    </nav>
  );
}

function RailGroup({
  title,
  tools,
  current,
  isActive,
  onPick,
}: {
  title: string;
  tools: ToolDef[];
  current: ToolDef;
  isActive: boolean;
  onPick: (tool: Tool) => void;
}) {
  const several = tools.length > 1;
  return (
    <Flyout
      title={title}
      column
      trigger={(trigger) => (
        <span className={several ? "rail-item more" : "rail-item"}>
          <ToggleButton
            ref={trigger.ref}
            label={current.label}
            tooltip={several ? `${current.label}: ${current.hint}. Click again to see more tools.` : current.hint}
            icon={<current.icon size={18} />}
            isIconOnly
            isPressed={isActive}
            onPressedChange={() => {
              // In use already: offer the rest of the group instead.
              if (isActive && several) trigger.onClick();
              else onPick(current.id);
            }}
          />
        </span>
      )}
    >
      {(close) =>
        tools.map((t) => (
          <ToggleButton
            key={t.id}
            label={t.label}
            tooltip={t.hint}
            icon={<t.icon size={16} />}
            isPressed={t.id === current.id && isActive}
            onPressedChange={() => {
              close();
              onPick(t.id);
            }}
          />
        ))
      }
    </Flyout>
  );
}

/** A pop-up that opens beside its rail button. */
function Flyout({
  title,
  column,
  trigger,
  children,
}: {
  title: string;
  column?: boolean;
  /** The rail button; `onClick` on what it is given opens or closes the pop-up. */
  trigger: (props: PopoverTriggerRenderProps) => ReactNode;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover
      label={title}
      placement="end"
      alignment="start"
      padding={2}
      isOpen={open}
      onOpenChange={setOpen}
      content={<div className={column ? "flyout column" : "flyout"}>{children(() => setOpen(false))}</div>}
    >
      {trigger}
    </Popover>
  );
}
