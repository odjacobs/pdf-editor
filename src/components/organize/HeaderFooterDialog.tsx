import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Button } from "@astryxdesign/core/Button";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { EngineClient } from "../../engine/client";
import type { HeaderFooter, Margins, Slot, StampFont } from "../../engine/organize-types";
import type { Rgb } from "../../engine/types";
import { cssColor } from "../AnnotationLayer";
import { Frame, LengthField, Swatches, UnitSelect } from "./fields";
import { FONT_CSS, FontSelect } from "./stamps";
import {
  choiceFromRange,
  firstPage,
  inRange,
  INK_COLORS,
  parseNumber,
  parseWhole,
  previewText,
  resolveRanges,
  SLOTS,
  type Unit,
} from "./helpers";
import { PageRangeField } from "./PageRangeField";
import { fitScale, PagePicture } from "./PagePicture";

export { previewText } from "./helpers";

const INSERTS = [
  { label: "Page number", text: "<<n>>" },
  { label: "Page of pages", text: "<<n>> of <<N>>" },
  { label: "Date", text: "<<date>>" },
  { label: "File name", text: "<<file>>" },
  { label: "Bates number", text: "<<bates>>" },
];

export interface HeaderFooterDialogProps {
  engine: EngineClient;
  pages: { width: number; height: number }[];
  /** Zero-based page being looked at. */
  current: number;
  /** The header and footer the pages have now. */
  initial: HeaderFooter | null;
  fileName: string;
  onDone: (result: HeaderFooter | "remove" | null) => void;
}

/** Put text at the top and bottom of pages. */
export function HeaderFooterDialog({ engine, pages, current, initial, fileName, onDone }: HeaderFooterDialogProps) {
  const [slots, setSlots] = useState<Partial<Record<Slot, string>>>(initial?.slots ?? {});
  const [last, setLast] = useState<Slot>("footerCenter");
  const [font, setFont] = useState<StampFont>(initial?.font ?? "sans");
  const [size, setSize] = useState(String(initial?.size ?? 10));
  const [color, setColor] = useState<Rgb>(initial?.color ?? [0, 0, 0]);
  const [margins, setMargins] = useState<Margins>(initial?.margins ?? { left: 36, top: 36, right: 36, bottom: 36 });
  const [unit, setUnit] = useState<Unit>("in");
  const [startNumber, setStartNumber] = useState(String(initial?.startNumber ?? 1));
  const [bates, setBates] = useState({
    prefix: initial?.bates?.prefix ?? "",
    suffix: initial?.bates?.suffix ?? "",
    start: String(initial?.bates?.start ?? 1),
    digits: String(initial?.bates?.digits ?? 6),
  });
  const [choice, setChoice] = useState(() => choiceFromRange(initial?.range, pages.length));
  const [today] = useState(() => new Date().toLocaleDateString(undefined, { dateStyle: "medium" }));

  const inputs = useRef<Partial<Record<Slot, HTMLInputElement | null>>>({});
  /** Where to leave the cursor once an insertion has been drawn. */
  const cursor = useRef<{ slot: Slot; at: number } | null>(null);
  useEffect(() => {
    const to = cursor.current;
    if (!to) return;
    cursor.current = null;
    const input = inputs.current[to.slot];
    input?.focus();
    input?.setSelectionRange(to.at, to.at);
  }, [slots]);

  const insert = (token: string) => {
    const text = slots[last] ?? "";
    const input = inputs.current[last];
    const from = input?.selectionStart ?? text.length;
    const to = input?.selectionEnd ?? from;
    cursor.current = { slot: last, at: from + token.length };
    setSlots({ ...slots, [last]: text.slice(0, from) + token + text.slice(to) });
  };

  const used = SLOTS.filter(({ slot }) => slots[slot]?.trim());
  const hasBates = used.some(({ slot }) => slots[slot]!.includes("<<bates>>"));
  const fontSize = parseNumber(size);
  const first = parseWhole(startNumber, 0, 1_000_000_000);
  const batesStart = parseWhole(bates.start, 0, 1_000_000_000);
  const digits = parseWhole(bates.digits, 1, 15);
  const resolved = resolveRanges(choice, pages.length, current, true);
  const range = "error" in resolved ? null : resolved[0];
  const marginError = (value: number) => (value >= 0 ? undefined : "Type 0 or a larger number.");

  const sizeOk = fontSize >= 1 && fontSize <= 200;
  const valid =
    used.length > 0 &&
    sizeOk &&
    first >= 0 &&
    !!range &&
    Object.values(margins).every((m) => m >= 0) &&
    (!hasBates || (batesStart >= 0 && digits >= 1));

  const spec: HeaderFooter = {
    slots: Object.fromEntries(used.map(({ slot }) => [slot, slots[slot]!])),
    font,
    size: sizeOk ? fontSize : 10,
    color,
    margins,
    range: range ?? { from: 0, to: pages.length - 1, subset: "all" },
    startNumber: first >= 0 ? first : 1,
    dateText: today,
    fileName,
    ...(hasBates && {
      bates: { prefix: bates.prefix, suffix: bates.suffix, start: batesStart >= 0 ? batesStart : 1, digits: digits || 6 },
    }),
  };

  // The current page, or the first the range takes in when it leaves that one out.
  const shown = inRange(spec.range, current) ? current : (firstPage(spec.range) ?? current);
  const page = pages[shown];
  const scale = fitScale(page, 340, 440);
  const texts = previewText(spec, shown, pages.length);

  const place = (slot: Slot): CSSProperties => {
    const header = slot.startsWith("header");
    const side = slot.slice(6);
    const px = (points: number) => (points >= 0 ? points * scale : 0);
    return {
      ...(header ? { top: px(margins.top) } : { bottom: px(margins.bottom) }),
      ...(side === "Left"
        ? { left: px(margins.left) }
        : side === "Right"
          ? { right: px(margins.right) }
          : // Centred between the side margins, not on the page.
            { left: (px(margins.left) + page.width * scale - px(margins.right)) / 2, transform: "translateX(-50%)" }),
    };
  };

  return (
    <Frame
      title="Header and footer"
      width={900}
      action="Apply"
      valid={valid}
      onSubmit={() => onDone(spec)}
      onCancel={() => onDone(null)}
      extra={initial && <Button label="Remove header and footer" onClick={() => onDone("remove")} />}
    >
      <div className="organize-split">
        <div className="organize-fields">
          <div className="organize-slots">
            {SLOTS.map(({ slot, label }) => (
              <div key={slot} onFocus={() => setLast(slot)}>
                <TextInput
                  ref={(input) => {
                    inputs.current[slot] = input;
                  }}
                  label={label}
                  autoComplete="off"
                  value={slots[slot] ?? ""}
                  onChange={(text) => setSlots((s) => ({ ...s, [slot]: text }))}
                />
              </div>
            ))}
          </div>
          <div className="organize-inserts" role="group" aria-label="Insert at the cursor">
            {INSERTS.map((i) => (
              <Button key={i.text} label={i.label} size="sm" onClick={() => insert(i.text)} />
            ))}
          </div>
          <p>Insert location: {SLOTS.find((s) => s.slot === last)!.label}.</p>
          {!used.length && <p className="organize-error">Type text in at least one of the six fields.</p>}
          {hasBates && (
            <fieldset className="organize-group">
              <legend>Bates number</legend>
              <div className="organize-four">
                <TextInput label="Prefix" value={bates.prefix} onChange={(prefix) => setBates((b) => ({ ...b, prefix }))} />
                <TextInput
                  label="Start at"
                  value={bates.start}
                  onChange={(start) => setBates((b) => ({ ...b, start }))}
                  status={batesStart >= 0 ? undefined : { type: "error", message: "Type a whole number." }}
                />
                <TextInput
                  label="Digits"
                  value={bates.digits}
                  onChange={(value) => setBates((b) => ({ ...b, digits: value }))}
                  status={digits ? undefined : { type: "error", message: "Type a number from 1 to 15." }}
                />
                <TextInput label="Suffix" value={bates.suffix} onChange={(suffix) => setBates((b) => ({ ...b, suffix }))} />
              </div>
            </fieldset>
          )}
          <div className="organize-pair">
            <FontSelect value={font} onChange={setFont} />
            <TextInput
              label="Size (pt)"
              value={size}
              onChange={setSize}
              status={sizeOk ? undefined : { type: "error", message: "Type a number from 1 to 200." }}
            />
          </div>
          <Swatches label="Text color" colors={INK_COLORS} value={color} onChange={setColor} />
          <fieldset className="organize-group">
            <legend>Margins</legend>
            <UnitSelect value={unit} onChange={setUnit} />
            <div className="organize-four">
              {(["top", "bottom", "left", "right"] as const).map((edge) => (
                <LengthField
                  key={edge}
                  label={edge[0].toUpperCase() + edge.slice(1)}
                  unit={unit}
                  points={margins[edge]}
                  error={marginError(margins[edge])}
                  onChange={(value) => setMargins((m) => ({ ...m, [edge]: value }))}
                />
              ))}
            </div>
          </fieldset>
          <TextInput
            label="First page number"
            value={startNumber}
            onChange={setStartNumber}
            status={first >= 0 ? undefined : { type: "error", message: "Type a whole number." }}
          />
          <PageRangeField value={choice} onChange={setChoice} pageCount={pages.length} current={current} single />
        </div>
        <figure className="organize-stage">
          <PagePicture engine={engine} index={shown} page={page} scale={scale}>
            {SLOTS.map(({ slot }) => (
              <span
                key={slot}
                className="organize-stamp"
                style={{ ...place(slot), color: cssColor(color), fontFamily: FONT_CSS[font], fontSize: spec.size * scale }}
              >
                {texts[slot]}
              </span>
            ))}
          </PagePicture>
          <figcaption>
            Preview of page {shown + 1}.
            {initial && " The preview includes the current header and footer of the page."}
          </figcaption>
        </figure>
      </div>
    </Frame>
  );
}
