import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Selector } from "@astryxdesign/core/Selector";
import type { FieldProposal } from "../../engine/form-types";
import { Frame } from "../organize/fields";
import { CONFIDENCES, confidenceLevel, plural, summarizeProposals, TYPE_NAMES, type Confidence } from "./props";
import "./properties.css";

export interface DetectDialogProps {
  open: boolean;
  /** The pages looked at; `from` is zero-based. */
  pages: { from: number; count: number };
  /** Null while looking. Pages are zero-based. */
  proposals: { page: number; items: FieldProposal[] }[] | null;
  progress?: { done: number; total: number };
  /** The chosen proposals, as places in each page's `items`. */
  onAccept: (chosen: { page: number; indices: number[] }[]) => void;
  onClose: () => void;
}

type Proposals = NonNullable<DetectDialogProps["proposals"]>;

/** The places found where fields could go, to pick from. */
export function DetectDialog(props: DetectDialogProps) {
  return props.open ? <Detect {...props} /> : null;
}

const keysFrom = (proposals: Proposals, least: Confidence) =>
  new Set(
    proposals.flatMap((p) =>
      p.items.flatMap((item, i) =>
        CONFIDENCES.indexOf(confidenceLevel(item.confidence)) >= CONFIDENCES.indexOf(least) ? [`${p.page}:${i}`] : [],
      ),
    ),
  );

function Detect({ pages, proposals, progress, onAccept, onClose }: DetectDialogProps) {
  /** What was chosen, and of which proposals; until then everything is. */
  const [pick, setPick] = useState<{ of: Proposals; keys: Set<string>; least: Confidence } | null>(null);
  const current = pick && pick.of === proposals ? pick : null;
  const least = current?.least ?? "Low";
  const keys = current?.keys ?? keysFrom(proposals ?? [], "Low");
  const choose = (changed: Set<string>, level = least) => proposals && setPick({ of: proposals, keys: changed, least: level });

  const chosen = (proposals ?? [])
    .map((p) => ({ page: p.page, indices: p.items.map((_, i) => i).filter((i) => keys.has(`${p.page}:${i}`)) }))
    .filter((p) => p.indices.length);
  const count = chosen.reduce((sum, p) => sum + p.indices.length, 0);
  const looked =
    pages.count === 1 ? `page ${pages.from + 1}` : `pages ${pages.from + 1} to ${pages.from + pages.count}`;

  return (
    <Frame
      title="Find form fields"
      width={640}
      action={proposals ? `Add ${plural(count, "field")}` : "Add fields"}
      valid={count > 0}
      onSubmit={() => onAccept(chosen)}
      onCancel={onClose}
    >
      {!proposals ? (
        <ProgressBar
          label={`The program examines ${looked}.`}
          isIndeterminate={!progress}
          value={progress?.done}
          max={progress?.total}
          hasValueLabel={!!progress}
        />
      ) : (
        <>
          <p role="status">
            The program examined {looked}. {proposals.some((p) => p.items.length) && "It found "}
            {summarizeProposals(proposals)}
            {proposals.some((p) => p.items.length) && "."}
          </p>
          {proposals.some((p) => p.items.length) && (
            <>
              <div className="fp-row">
                <Selector
                  label="Minimum confidence"
                  options={[
                    { value: "Low", label: "Low or higher" },
                    { value: "Medium", label: "Medium or higher" },
                    { value: "High", label: "High only" },
                  ]}
                  value={least}
                  onChange={(v) => choose(keysFrom(proposals, v as Confidence), v as Confidence)}
                />
                <Button label="Select all" onClick={() => choose(keysFrom(proposals, "Low"), "Low")} />
                <Button label="Select none" onClick={() => choose(new Set())} />
              </div>
              <div className="fp-found">
                {proposals
                  .filter((p) => p.items.length)
                  .map((p) => (
                    <fieldset key={p.page}>
                      <legend>Page {p.page + 1}</legend>
                      {p.items.map((item, i) => {
                        const key = `${p.page}:${i}`;
                        return (
                          <CheckboxInput
                            key={key}
                            label={`${TYPE_NAMES[item.type]}: ${item.props?.name ?? "(automatic name)"}`}
                            description={`${confidenceLevel(item.confidence)} confidence, ${item.why}`}
                            value={keys.has(key)}
                            onChange={(on) => {
                              const changed = new Set(keys);
                              if (on) changed.add(key);
                              else changed.delete(key);
                              choose(changed);
                            }}
                          />
                        );
                      })}
                    </fieldset>
                  ))}
              </div>
            </>
          )}
        </>
      )}
    </Frame>
  );
}
