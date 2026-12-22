import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { EngineClient } from "../../engine/client";
import type { Background } from "../../engine/organize-types";
import type { Rgb } from "../../engine/types";
import { cssColor } from "../AnnotationLayer";
import { Frame, Swatches } from "./fields";
import { choiceFromRange, firstPage, inRange, PAPER_COLORS, parseNumber, resolveRanges } from "./helpers";
import { PageRangeField } from "./PageRangeField";
import { fitScale, PagePicture } from "./PagePicture";
import { OpacitySlider, PicturePicker, usePictureUrl, type Picture } from "./stamps";

export interface BackgroundDialogProps {
  engine: EngineClient;
  pages: { width: number; height: number }[];
  /** Zero-based page being looked at. */
  current: number;
  /** The background the pages have now. */
  initial: Background | null;
  /** Let the user choose a picture file (PNG or JPEG). */
  onPickImage: () => Promise<Picture | null>;
  onDone: (result: Background | "remove" | null) => void;
}

/** Put a color or a picture behind pages. */
export function BackgroundDialog({ engine, pages, current, initial, onPickImage, onDone }: BackgroundDialogProps) {
  const was = initial?.content;
  const [kind, setKind] = useState<"color" | "image">(was && "image" in was ? "image" : "color");
  const [color, setColor] = useState<Rgb>(was && "color" in was ? was.color : PAPER_COLORS[0].rgb);
  const [picture, setPicture] = useState<Picture | null>(
    was && "image" in was ? { name: "Current picture", bytes: was.image } : null,
  );
  const [opacity, setOpacity] = useState(initial?.opacity ?? 1);
  const [percent, setPercent] = useState(String(Math.round((initial?.scale ?? 1) * 100)));
  const [choice, setChoice] = useState(() => choiceFromRange(initial?.range, pages.length));
  const url = usePictureUrl(picture);

  const share = parseNumber(percent) / 100;
  const shareOk = share >= 0.01 && share <= 5;
  const resolved = resolveRanges(choice, pages.length, current, true);
  const range = "error" in resolved ? null : resolved[0];
  const valid = !!range && (kind === "color" || (!!picture && shareOk));

  const span = range ?? { from: 0, to: pages.length - 1, subset: "all" as const };
  const shown = inRange(span, current) ? current : (firstPage(span) ?? current);
  const page = pages[shown];
  const scale = fitScale(page, 340, 440);

  return (
    <Frame
      title="Background"
      width={820}
      action="Apply"
      valid={valid}
      onSubmit={() =>
        onDone({
          content: kind === "color" ? { color } : { image: picture!.bytes },
          opacity,
          scale: kind === "image" ? share : 1,
          range: range!,
        })
      }
      onCancel={() => onDone(null)}
      extra={initial && <Button label="Remove background" onClick={() => onDone("remove")} />}
    >
      <div className="organize-split">
        <div className="organize-fields">
          <RadioList
            label="Background of"
            orientation="horizontal"
            value={kind}
            onChange={(value) => setKind(value as "color" | "image")}
          >
            <RadioListItem label="Color" value="color" />
            <RadioListItem label="Picture" value="image" />
          </RadioList>
          {kind === "color" ? (
            <Swatches label="Background color" colors={PAPER_COLORS} value={color} onChange={setColor} />
          ) : (
            <>
              <PicturePicker picture={picture} onPick={onPickImage} onChange={setPicture} />
              {!picture && <p className="organize-error">Choose a picture to use.</p>}
              <TextInput
                label="Width (% of the page's width)"
                value={percent}
                onChange={setPercent}
                status={shareOk ? undefined : { type: "error", message: "Enter 1 to 500" }}
              />
            </>
          )}
          <OpacitySlider value={opacity} onChange={setOpacity} />
          <PageRangeField value={choice} onChange={setChoice} pageCount={pages.length} current={current} single />
        </div>
        <figure className="organize-stage">
          <PagePicture engine={engine} index={shown} page={page} scale={scale}>
            {/* Multiplied onto the picture, which looks as though it lay under the page's ink. */}
            <div className="organize-layer organize-under" style={{ opacity }}>
              {kind === "color" ? (
                <div className="organize-layer" style={{ background: cssColor(color) }} />
              ) : (
                url && (
                  <img
                    className="organize-stamp"
                    alt=""
                    src={url}
                    style={{ left: "50%", top: "50%", transform: "translate(-50%, -50%)", width: (shareOk ? share : 1) * page.width * scale }}
                  />
                )
              )}
            </div>
          </PagePicture>
          <figcaption>
            Preview of page {shown + 1}.
            {initial && " The picture already includes the background the page has now."}
          </figcaption>
        </figure>
      </div>
    </Frame>
  );
}
