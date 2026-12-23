import { Button } from "@astryxdesign/core/Button";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { ReplaceResult } from "../../engine/edit-types";
import "./format.css";

/** More skipped places than this are only counted: a list that long is no help. */
const LISTED = 200;

export interface ReplaceFieldsProps {
  replacement: string;
  onReplacement: (text: string) => void;
  /** Whether there is a current hit to replace. */
  canReplace: boolean;
  /** Hits found so far; null while nothing has been searched for. */
  total: number | null;
  searching: boolean;
  onReplaceOne: () => void;
  onReplaceAll: () => void;
  busy: boolean;
  /** What the last run did; null before one. */
  result: ReplaceResult | null;
  /** Show a page (counted from 0) on which something was left alone. */
  onShowSkipped?: (page: number) => void;
}

/** The replace half of find and replace, to sit under the search box. */
export function ReplaceFields(props: ReplaceFieldsProps) {
  const { total, searching, busy, result, onShowSkipped } = props;
  const one = props.canReplace && !busy;
  const skipped = result?.skipped ?? [];
  const failed = `${skipped.length.toLocaleString()} could not be replaced`;

  return (
    <div className="replace-fields">
      <TextInput
        label="Replace with"
        isLabelHidden
        placeholder="Replace with"
        width="100%"
        value={props.replacement}
        onChange={props.onReplacement}
        autoComplete="off"
        hasSpellCheck={false}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (one) props.onReplaceOne();
        }}
      />
      <div className="replace-buttons">
        <Button size="sm" label="Replace" isDisabled={!one} onClick={props.onReplaceOne} />
        <Button
          size="sm"
          label={total ? `Replace all ${total.toLocaleString()}` : "Replace all"}
          isDisabled={!total || searching || busy}
          onClick={props.onReplaceAll}
        />
      </div>
      <div className="replace-result">
        {/* Always there, so that what appears in it is announced. */}
        <div role="status">
          {result && `${result.replaced.toLocaleString()} replaced.`}
          {skipped.length > 0 && <span className="replace-hidden"> {failed}.</span>}
        </div>
        {skipped.length > 0 && (
          <details className="replace-skipped">
            <summary>{failed}</summary>
            <ul>
              {skipped.slice(0, LISTED).map((s, i) => (
                <li key={i}>
                  <button type="button" disabled={!onShowSkipped} onClick={() => onShowSkipped?.(s.page)}>
                    Page {s.page + 1}: “{s.match}”. {s.reason}
                  </button>
                </li>
              ))}
              {skipped.length > LISTED && <li>And {(skipped.length - LISTED).toLocaleString()} more.</li>}
            </ul>
          </details>
        )}
      </div>
    </div>
  );
}
