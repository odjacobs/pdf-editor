import { useState, type ReactNode } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Popover, type PopoverTriggerRenderProps } from "@astryxdesign/core/Popover";
import { Selector } from "@astryxdesign/core/Selector";
import { ToggleButton } from "@astryxdesign/core/ToggleButton";
import {
  Check,
  Circle,
  Highlighter,
  Layers2,
  Minus,
  MousePointer2,
  MoveUpRight,
  Pencil,
  Pilcrow,
  Signature,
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
import type { Rgb } from "../engine/types";
import { cssColor, type Tool } from "./AnnotationLayer";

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
    ],
  },
  {
    title: "Mark up text",
    tools: [
      { id: "highlight", label: "Highlight", hint: "Drag over text to highlight it", icon: Highlighter },
      { id: "underline", label: "Underline", hint: "Drag over text to underline it", icon: Underline },
      { id: "strikeout", label: "Strikeout", hint: "Drag over text to strike it out", icon: Strikethrough },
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
              options={props.strokeWidths.map((w) => ({ value: String(w), label: `${w} pt` }))}
              value={String(props.strokeWidth)}
              onChange={(value) => props.onStrokeWidth(Number(value))}
            />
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
