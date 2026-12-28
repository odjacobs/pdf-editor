import { useRef, useState, type KeyboardEvent } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { EngineClient } from "../../engine/client";
import type { StampFont, Watermark } from "../../engine/organize-types";
import type { Rgb } from "../../engine/types";
import { cssColor } from "../AnnotationLayer";
import { Frame, LengthField, Swatches, UnitSelect } from "./fields";
import {
  choiceFromRange,
  firstPage,
  inRange,
  INK_COLORS,
  parseNumber,
  resolveRanges,
  watermarkCenter,
  type Unit,
} from "./helpers";
import { PageRangeField } from "./PageRangeField";
import { fitScale, PagePicture } from "./PagePicture";
import { FONT_CSS, FontSelect, OpacitySlider, PicturePicker, usePictureUrl, type Picture } from "./stamps";

type Position = Watermark["position"];

const COLUMNS = ["left", "center", "right"] as const;
const ROWS = ["top", "center", "bottom"] as const;

const PLACE_NAMES = {
  top: { left: "Top left", center: "Top", right: "Top right" },
  center: { left: "Left", center: "Center of the page", right: "Right" },
  bottom: { left: "Bottom left", center: "Bottom", right: "Bottom right" },
};

/** How wide a line of text is, in the unit its size is given in. */
function textWidth(text: string, size: number, font: StampFont): number {
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return text.length * size * 0.5;
  // Measured large and scaled down, so that small sizes are not rounded.
  context.font = `100px ${FONT_CSS[font]}`;
  return (context.measureText(text).width * size) / 100;
}

export interface WatermarkDialogProps {
  engine: EngineClient;
  pages: { width: number; height: number }[];
  /** Zero-based page being looked at. */
  current: number;
  /** The watermark the pages have now. */
  initial: Watermark | null;
  /** Let the user choose a picture file (PNG or JPEG). */
  onPickImage: () => Promise<Picture | null>;
  onDone: (result: Watermark | "remove" | null) => void;
}

/** Lay text or a picture over or under pages. */
export function WatermarkDialog({ engine, pages, current, initial, onPickImage, onDone }: WatermarkDialogProps) {
  const was = initial?.content;
  const wasText = was && "text" in was ? was : null;
  const [kind, setKind] = useState<"text" | "image">(was && "image" in was ? "image" : "text");
  const [text, setText] = useState(wasText?.text ?? "");
  const [font, setFont] = useState<StampFont>(wasText?.font ?? "sans");
  const [size, setSize] = useState(String(wasText?.size ?? 72));
  const [color, setColor] = useState<Rgb>(wasText?.color ?? [0.5, 0.5, 0.5]);
  const [picture, setPicture] = useState<Picture | null>(
    was && "image" in was ? { name: "Current image", bytes: was.image } : null,
  );
  const [ratio, setRatio] = useState(1);
  const [angle, setAngle] = useState(String(initial?.rotation ?? 45));
  const [custom, setCustom] = useState(![-45, 0, 45].includes(initial?.rotation ?? 45));
  const [opacity, setOpacity] = useState(initial?.opacity ?? 0.3);
  const [relative, setRelative] = useState(initial ? initial.scale !== null : true);
  const [percent, setPercent] = useState(String(Math.round((initial?.scale ?? 0.5) * 100)));
  const [position, setPosition] = useState<Position>(initial?.position ?? { x: "center", y: "center", dx: 0, dy: 0 });
  const [behind, setBehind] = useState(initial?.behind ?? false);
  const [unit, setUnit] = useState<Unit>("in");
  const [choice, setChoice] = useState(() => choiceFromRange(initial?.range, pages.length));
  const grid = useRef<HTMLDivElement>(null);
  const url = usePictureUrl(picture);

  const fontSize = parseNumber(size);
  const sizeOk = fontSize >= 1 && fontSize <= 1000;
  const rotation = parseNumber(angle);
  const rotationOk = rotation >= -360 && rotation <= 360;
  // A picture has no size of its own, so it is always sized from the page.
  const scaled = kind === "image" || relative;
  const share = parseNumber(percent) / 100;
  const shareOk = share >= 0.01 && share <= 5;
  const resolved = resolveRanges(choice, pages.length, current, true);
  const range = "error" in resolved ? null : resolved[0];
  const offsetsOk = Number.isFinite(position.dx) && Number.isFinite(position.dy);
  const contentOk = kind === "text" ? !!text.trim() && (scaled || sizeOk) : !!picture;
  const valid = contentOk && rotationOk && (!scaled || shareOk) && offsetsOk && !!range;

  const spec = (): Watermark => ({
    content:
      kind === "text" ? { text, font, size: sizeOk ? fontSize : 72, color } : { image: picture!.bytes },
    rotation,
    opacity,
    scale: scaled ? share : null,
    position,
    behind,
    range: range!,
  });

  const span = range ?? { from: 0, to: pages.length - 1, subset: "all" as const };
  const shown = inRange(span, current) ? current : (firstPage(span) ?? current);
  const page = pages[shown];
  const scale = fitScale(page, 340, 440);
  const centre = watermarkCenter({ ...position, dx: position.dx || 0, dy: position.dy || 0 }, page);
  const width = (shareOk ? share : 0.5) * page.width;
  // In points: the size asked for, or the size that gives the text the asked width.
  const drawnSize =
    scaled && text ? width / textWidth(text, 1, font) : sizeOk ? fontSize : 72;
  const style = {
    left: centre.x * scale,
    top: centre.y * scale,
    opacity,
    // Counterclockwise here; CSS turns clockwise.
    transform: `translate(-50%, -50%) rotate(${-(rotationOk ? rotation : 0)}deg)`,
  };

  const arrows = (e: KeyboardEvent) => {
    const step: Record<string, [number, number]> = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    };
    if (!step[e.key]) return;
    e.preventDefault();
    const x = Math.min(2, Math.max(0, COLUMNS.indexOf(position.x) + step[e.key][0]));
    const y = Math.min(2, Math.max(0, ROWS.indexOf(position.y) + step[e.key][1]));
    setPosition({ ...position, x: COLUMNS[x], y: ROWS[y] });
    (grid.current?.children[y * 3 + x] as HTMLElement | undefined)?.focus();
  };

  return (
    <Frame
      title="Watermark"
      width={900}
      action="Apply"
      valid={valid}
      onSubmit={() => onDone(spec())}
      onCancel={() => onDone(null)}
      extra={initial && <Button label="Remove watermark" onClick={() => onDone("remove")} />}
    >
      <div className="organize-split">
        <div className="organize-fields">
          <RadioList
            label="Watermark type"
            orientation="horizontal"
            value={kind}
            onChange={(value) => setKind(value as "text" | "image")}
          >
            <RadioListItem label="Text" value="text" />
            <RadioListItem label="Image" value="image" />
          </RadioList>
          {kind === "text" ? (
            <>
              <TextInput
                label="Text"
                value={text}
                onChange={setText}
                status={text.trim() ? undefined : { type: "error", message: "Type the watermark text." }}
              />
              <div className="organize-pair">
                <FontSelect value={font} onChange={setFont} />
                <TextInput
                  label="Size (pt)"
                  value={size}
                  isDisabled={relative}
                  onChange={setSize}
                  status={relative || sizeOk ? undefined : { type: "error", message: "Type a number from 1 to 1000." }}
                />
              </div>
              <Swatches label="Text color" colors={INK_COLORS} value={color} onChange={setColor} />
              <CheckboxInput label="Scale relative to the page" value={relative} onChange={setRelative} />
            </>
          ) : (
            <>
              <PicturePicker picture={picture} onPick={onPickImage} onChange={setPicture} />
              {!picture && <p className="organize-error">Select an image.</p>}
            </>
          )}
          {scaled && (
            <TextInput
              label="Width (% of the page width)"
              value={percent}
              onChange={setPercent}
              status={shareOk ? undefined : { type: "error", message: "Type a number from 1 to 500." }}
            />
          )}
          <div className="organize-pair">
            <Selector
              label="Rotation"
              options={[
                { value: "45", label: "45° up" },
                { value: "0", label: "Horizontal" },
                { value: "-45", label: "45° down" },
                { value: "custom", label: "Custom" },
              ]}
              value={custom ? "custom" : angle}
              onChange={(value) => {
                setCustom(value === "custom");
                if (value !== "custom") setAngle(value);
              }}
            />
            {custom && (
              <TextInput
                label="Degrees counterclockwise"
                value={angle}
                onChange={setAngle}
                status={rotationOk ? undefined : { type: "error", message: "Type a number from -360 to 360." }}
              />
            )}
          </div>
          <OpacitySlider value={opacity} onChange={setOpacity} />
          <fieldset className="organize-group">
            <legend>Position</legend>
            <p>Select the position of the watermark center. Then use the offsets to move it.</p>
            <div ref={grid} className="organize-positions" role="radiogroup" aria-label="Position on the page" onKeyDown={arrows}>
              {ROWS.flatMap((y) =>
                COLUMNS.map((x) => {
                  const active = position.x === x && position.y === y;
                  return (
                    <button
                      key={`${x}-${y}`}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      aria-label={PLACE_NAMES[y][x]}
                      title={PLACE_NAMES[y][x]}
                      tabIndex={active ? 0 : -1}
                      onClick={() => setPosition({ ...position, x, y })}
                    />
                  );
                }),
              )}
            </div>
            <UnitSelect value={unit} onChange={setUnit} />
            <div className="organize-pair">
              <LengthField
                label="Move right"
                unit={unit}
                points={position.dx}
                error={Number.isFinite(position.dx) ? undefined : "Type a number."}
                onChange={(dx) => setPosition((p) => ({ ...p, dx }))}
              />
              <LengthField
                label="Move down"
                unit={unit}
                points={position.dy}
                error={Number.isFinite(position.dy) ? undefined : "Type a number."}
                onChange={(dy) => setPosition((p) => ({ ...p, dy }))}
              />
            </div>
          </fieldset>
          <CheckboxInput label="Behind the page content" value={behind} onChange={setBehind} />
          <PageRangeField value={choice} onChange={setChoice} pageCount={pages.length} current={current} single />
        </div>
        <figure className="organize-stage">
          <PagePicture engine={engine} index={shown} page={page} scale={scale}>
            <div className={behind ? "organize-layer organize-under" : "organize-layer"}>
              {kind === "text" ? (
                <span
                  className="organize-stamp"
                  style={{ ...style, color: cssColor(color), fontFamily: FONT_CSS[font], fontSize: drawnSize * scale }}
                >
                  {text}
                </span>
              ) : (
                url && (
                  <img
                    className="organize-stamp"
                    alt=""
                    src={url}
                    style={{ ...style, width: width * scale, height: width * ratio * scale }}
                    onLoad={(e) => setRatio(e.currentTarget.naturalHeight / e.currentTarget.naturalWidth || 1)}
                  />
                )
              )}
            </div>
          </PagePicture>
          <figcaption>
            Preview of page {shown + 1}.{behind && " Behind the page content, the watermark shows only through transparent areas."}
            {initial && " The preview includes the current watermark of the page."}
          </figcaption>
        </figure>
      </div>
    </Frame>
  );
}
