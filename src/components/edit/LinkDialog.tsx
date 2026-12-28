import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { LinkTarget } from "../../engine/edit-types";
import { Frame } from "../organize/fields";
import { parseWhole } from "../organize/helpers";

const HELP = "Type a web address (for example, example.com) or a mail address (mailto:name@example.com).";
/** A domain name with an optional port and whatever follows it. */
const BARE = /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+(?:\p{L}{2,}|xn--[a-z0-9-]+)(?::\d{1,5})?(?:[/?#].*)?$/iu;

/** The address a link can be given for what was typed, or why there is none. */
export function parseAddress(text: string): { uri: string } | { error: string } {
  const typed = text.trim();
  if (!typed) return { error: HELP };
  if (/[\s\p{Cc}]/u.test(typed)) return { error: "An address cannot contain spaces." };
  if (/^mailto:/i.test(typed)) {
    return /^mailto:[^@?]+@[^@?]+(\?.*)?$/i.test(typed) || /^mailto:([^@?,]+@[^@?,]+,)+[^@?,]+@[^@?,]+(\?.*)?$/i.test(typed)
      ? { uri: typed }
      : { error: "Type a mail address as mailto:name@example.com." };
  }
  const uri = /^https?:\/\//i.test(typed) ? typed : BARE.test(typed) ? `https://${typed}` : null;
  if (uri === null) return { error: HELP };
  try {
    // Refuses a missing host and a port out of range.
    new URL(uri);
  } catch {
    return { error: HELP };
  }
  return { uri };
}

export interface LinkDialogProps {
  open: boolean;
  pageCount: number;
  /** Where the link leads now; null when making a new one. */
  initial: LinkTarget | null;
  /** Zero-based page being looked at. */
  currentPage: number;
  onApply: (target: LinkTarget) => void;
  /** Offered when the link exists already. */
  onRemove?: () => void;
  onClose: () => void;
}

/** Choose where a link leads. */
export function LinkDialog(props: LinkDialogProps) {
  // Mounted anew each time it opens, so it starts from what it is given.
  return props.open ? <LinkForm {...props} /> : null;
}

function LinkForm({ pageCount, initial, currentPage, onApply, onRemove, onClose }: LinkDialogProps) {
  const [kind, setKind] = useState<"page" | "address">(initial && initial.page === null ? "address" : "page");
  const [page, setPage] = useState(String((initial?.page ?? currentPage) + 1));
  const [address, setAddress] = useState(initial?.uri ?? "");

  const number = parseWhole(page, 1, pageCount);
  const parsed = parseAddress(address);
  const valid = kind === "page" ? !Number.isNaN(number) : "uri" in parsed;

  const apply = () => {
    if (kind === "address") {
      if ("uri" in parsed) onApply({ page: null, at: null, uri: parsed.uri });
    } else {
      // The spot on the page is kept while the page is.
      const at = initial?.page === number - 1 ? initial.at : null;
      onApply({ page: number - 1, at, uri: null });
    }
  };

  return (
    <Frame
      title={initial ? "Edit link" : "Add link"}
      width={440}
      action="Apply"
      valid={valid}
      onSubmit={apply}
      onCancel={onClose}
      extra={initial && onRemove && <Button label="Remove link" onClick={onRemove} />}
    >
      <RadioList label="Link to" value={kind} onChange={(value) => setKind(value as "page" | "address")}>
        <RadioListItem label="A page in this document" value="page" />
        <RadioListItem label="A web or mail address" value="address" />
      </RadioList>
      {kind === "page" ? (
        <TextInput
          label={`Page number (1 to ${pageCount})`}
          value={page}
          onChange={setPage}
          autoComplete="off"
          status={valid ? undefined : { type: "error", message: `Type a number from 1 to ${pageCount}.` }}
        />
      ) : (
        <TextInput
          label="Address"
          value={address}
          onChange={setAddress}
          autoComplete="off"
          hasSpellCheck={false}
          // Nothing typed yet is not a mistake.
          status={"error" in parsed && address.trim() ? { type: "error", message: parsed.error } : undefined}
        />
      )}
    </Frame>
  );
}
