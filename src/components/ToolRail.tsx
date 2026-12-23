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
    tools: [{ id: "select", label: "Select", hint: "Select text and annotations", icon: MousePointer2 }],
  },
  {
    title: "Comment",
    tools: [
      { id: "note", label: "Note", hint: "Click to place a sticky note", icon: StickyNote },
      { id: "textbox", label: "Text box", hint: "Click or drag, then type", icon: Type },
      { id: "callout", label: "Callout", hint: "Drag from what the note is about to where its box goes, then type", icon: MessageSquareShare },
      { id: "attach", label: "Attach file", hint: "Click where the file's pin goes, then choose the file", icon: Paperclip },
    ],
  },
  {
    title: "Mark up text",
    tools: [
      { id: "highlight", label: "Highlight", hint: "Drag over text to highlight it", icon: Highlighter },
      { id: "underline", label: "Underline", hint: "Drag over text to underline it", icon: Underline },
      { id: "strikeout", label: "Strikeout", hint: "Drag over text to strike it out", icon: Strikethrough },
      { id: "squiggly", label: "Squiggly underline", hint: "Drag over text to underline it with a wavy line", icon: Waves },
      { id: "insert", label: "Insert text", hint: "Click where text should be added, then type it", icon: TextCursor },
      { id: "replace", label: "Replace text", hint: "Drag over the text to replace, then type what should stand there", icon: Replace },
    ],
  },
  {
    title: "Draw",
    tools: [
      { id: "ink", label: "Draw", hint: "Draw freehand", icon: Pencil },
      { id: "rect", label: "Rectangle", hint: "Drag out a rectangle", icon: Square },
      { id: "ellipse", label: "Ellipse", hint: "Drag out an ellipse", icon: Circle },
      { id: "line", label: "Line", hint: "Drag out a line", icon: Minus },
      { id: "arrow", label: "Arrow", hint: "Drag out an arrow", icon: MoveUpRight },
      { id: "polygon", label: "Polygon", hint: "Click each corner; double-click or press Enter to finish", icon: Hexagon },
      { id: "polyline", label: "Connected lines", hint: "Click each corner; double-click or press Enter to finish", icon: Spline },
      { id: "cloud", label: "Cloud", hint: "Click each corner of the cloud; double-click or press Enter to finish", icon: Cloud },
    ],
  },
  {
    title: "Stamp",
    tools: STAMPS.map(([name, label]) => ({
      id: `stamp:${name}` as Tool,
      label,
      hint: `Click to place a “${label}” stamp`,
      icon: Stamp,
    })),
  },
  {
    title: "Measure",
    tools: [
      { id: "distance", label: "Distance", hint: "Drag between two points to measure the distance", icon: Ruler },
      { id: "perimeter", label: "Perimeter", hint: "Click along a path to measure its length; double-click or press Enter to finish", icon: Waypoints },
      { id: "area", label: "Area", hint: "Click each corner of an area to measure it; double-click or press Enter to finish", icon: Scan },
    ],
  },
  {
    title: "Edit page text",
    tools: [
      {
        id: "edittext",
        label: "Edit line",
        hint: "Click a line of the page's own text to change it; nothing else moves",
        icon: TextCursorInput,
      },
      {
        id: "editpara",
        label: "Edit paragraph",
        hint: "Click a paragraph to rewrite it; the text is re-wrapped to fit",
        icon: Pilcrow,
      },
      { id: "addtext", label: "Add text", hint: "Click or drag where new text should go, then type", icon: Type },
    ],
  },
  {
    title: "Edit page content",
    tools: [
      { id: "editobjects", label: "Pictures and drawings", hint: "Click a picture or drawing to move, resize, turn, crop or delete it", icon: ImageIcon },
      { id: "addpicture", label: "Add picture", hint: "Choose a picture file to put on this page", icon: ImagePlus },
      { id: "editlinks", label: "Links", hint: "Drag out a new link, or click one to move or change it", icon: Link2 },
    ],
  },
  {
    title: "Prepare form",
    tools: [
      { id: "formedit", label: "Arrange fields", hint: "Select, move and resize form fields; double-click one for its properties", icon: SquareMousePointer },
      { id: "form:text", label: "Text field", hint: "Click or drag where a text field should go", icon: TextCursorInput },
      { id: "form:checkbox", label: "Check box", hint: "Click where a check box should go", icon: SquareCheck },
      { id: "form:radio", label: "Radio button", hint: "Click where a radio button should go; buttons of one name form a group", icon: CircleDot },
      { id: "form:combo", label: "Drop-down", hint: "Click or drag where a drop-down list should go", icon: ChevronsUpDown },
      { id: "form:list", label: "List box", hint: "Click or drag where a list of choices should go", icon: ListIcon },
      { id: "form:button", label: "Button", hint: "Click or drag where a button should go", icon: RectangleHorizontal },
      { id: "form:signature", label: "Signature field", hint: "Click or drag where a signature should go", icon: PenLine },
    ],
  },
  {
    title: "Redact",
    tools: [
      { id: "redacttext", label: "Mark text to redact", hint: "Drag over text to mark it; nothing is removed until the redactions are applied (Protect menu)", icon: EyeOff },
      { id: "redact", label: "Mark area to redact", hint: "Drag a box over what to remove; select marks to move, restyle or delete them", icon: SquareDashed },
    ],
  },
  {
    title: "Fill and sign",
    tools: [
      {
        id: "sign",
        label: "Sign",
        hint: "Draw or choose a signature, then click to place it",
        icon: Signature,
      },
      { id: "certsign", label: "Sign with a certificate", hint: "Drag out where the signature should show, then choose the digital ID to sign with", icon: FileSignature },
      { id: "check", label: "Check mark", hint: "Click to place a check mark, for forms without real fields", icon: Check },
      { id: "cross", label: "Cross", hint: "Click to place a cross", icon: X },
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
                label="How solid the selected annotation is"
                isLabelHidden
                size="sm"
                options={OPACITIES.map((o) => ({ value: String(o), label: `${o}% solid` }))}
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
        tooltip={props.deleteTarget ? `Delete ${props.deleteTarget}` : "Delete: select an annotation or pages first"}
        icon={<Trash2 size={18} />}
        isIconOnly
        isDisabled={!props.deleteTarget}
        onClick={props.onDelete}
      />
      <Button
        variant="destructive"
        label="Flatten"
        tooltip="Flatten: make annotations and form fields permanent"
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
            tooltip={several ? `${current.label}: ${current.hint}. Click again for more ${title.toLowerCase()} tools.` : current.hint}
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
