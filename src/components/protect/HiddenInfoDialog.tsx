import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import type { HiddenItem, HiddenKind } from "../../engine/protect-types";
import { Frame } from "../organize/fields";
import { HIDDEN_LABELS, pageList, plural } from "./protect";
import "./protect.css";

export interface HiddenInfoDialogProps {
  open: boolean;
  /** Null while looking. */
  items: HiddenItem[] | null;
  progress?: { done: number; total: number };
  onRemove: (kinds: HiddenKind[]) => void;
  /** How much of each kind was removed, once it has been. */
  removed?: Partial<Record<HiddenKind, number>>;
  onClose: () => void;
}

/** What the document holds beyond what its pages show, to pick from and remove. */
export function HiddenInfoDialog(props: HiddenInfoDialogProps) {
  return props.open ? <Hidden {...props} /> : null;
}

const TITLE = "Remove hidden information";

function Hidden({ items, progress, onRemove, removed, onClose }: HiddenInfoDialogProps) {
  /** What is ticked, and of which list. */
  const [pick, setPick] = useState<{ of: HiddenItem[]; kinds: HiddenKind[] } | null>(null);
  const kinds = pick && pick.of === items ? pick.kinds : [];
  const choose = (next: HiddenKind[]) => items && setPick({ of: items, kinds: next });

  if (removed || (items && !items.length)) {
    const done = Object.entries(removed ?? {}) as [HiddenKind, number][];
    return (
      <Dialog isOpen purpose="form" width={520} maxHeight="90vh" onOpenChange={(open) => !open && onClose()}>
        <div className="modal-body organize-body">
          <DialogHeader title={TITLE} />
          {removed ? (
            <>
              <p role="status">{done.length ? "Removed:" : "Nothing was removed."}</p>
              {done.length > 0 && (
                <ul className="protect-found">
                  {done.map(([kind, count]) => (
                    <li key={kind}>
                      {HIDDEN_LABELS[kind].name}: {count.toLocaleString("en-US")}
                    </li>
                  ))}
                </ul>
              )}
              <p>The cleaned file is written when you save the document.</p>
            </>
          ) : (
            <p role="status">Nothing hidden was found.</p>
          )}
          <div className="modal-buttons">
            <Button variant="primary" label="Close" onClick={onClose} />
          </div>
        </div>
      </Dialog>
    );
  }

  return (
    <Frame
      title={TITLE}
      width={640}
      action="Remove selected"
      valid={kinds.length > 0}
      onSubmit={() => onRemove(kinds)}
      onCancel={onClose}
    >
      {!items ? (
        <ProgressBar
          label="Looking for hidden information…"
          isIndeterminate={!progress}
          value={progress?.done}
          max={progress?.total}
          hasValueLabel={!!progress}
        />
      ) : (
        <>
          <div className="protect-row">
            <Button label="Select all" size="sm" onClick={() => choose(items.map((i) => i.kind))} />
            <Button label="Select none" size="sm" onClick={() => choose([])} />
          </div>
          <ul className="protect-items">
            {items.map((item) => {
              const { name, about, caution } = HIDDEN_LABELS[item.kind];
              const on = kinds.includes(item.kind);
              return (
                <li key={item.kind}>
                  <CheckboxInput
                    label={`${name} (${plural(item.count, "item")})`}
                    description={about}
                    value={on}
                    onChange={(ticked) => choose(ticked ? [...kinds, item.kind] : kinds.filter((k) => k !== item.kind))}
                    status={on && caution ? { type: "warning", message: caution } : undefined}
                  />
                  {(item.examples.length > 0 || !!item.pages?.length) && (
                    <div className="protect-examples">
                      {item.examples.map((example, i) => (
                        <div key={i}>{example}</div>
                      ))}
                      {!!item.pages?.length && <div>{pageList(item.pages)}</div>}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Frame>
  );
}
