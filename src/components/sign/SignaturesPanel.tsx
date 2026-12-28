import { useRef, useState, type KeyboardEvent } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CircleCheck, CircleHelp, CircleX, TriangleAlert } from "lucide-react";
import type { SignatureCheck, SignatureInfo } from "../../engine/protect-types";
import { certifyName, signerName, signingTime, summary, verdict, type Allowed, type Level, type Verdict } from "./sign";
import "../panels/panels.css";
import "./sign.css";

const ICONS = { ok: CircleCheck, warn: TriangleAlert, bad: CircleX, unknown: CircleHelp };

/** A mark beside a verdict. The words say the same, so it is hidden from screen readers. */
export function StatusIcon({ level }: { level: Level }) {
  const Icon = ICONS[level];
  return <Icon className={`sign-icon sign-${level}`} size={18} aria-hidden />;
}

const CANNOT_CHECK: Verdict = { level: "unknown", headline: "The program cannot validate signatures here", detail: "" };

export interface SignaturesPanelProps {
  /** Null while the document is being read. */
  signatures: SignatureInfo[] | null;
  /** By field name. */
  checks: Record<string, SignatureCheck | "checking" | undefined>;
  /** By field name: whether what was done after each signature is permitted. */
  allowed?: Record<string, Allowed | undefined>;
  emptyFields: { page: number; field: number; name: string }[];
  /** False in the browser build. */
  canCheck: boolean;
  onSelect: (info: SignatureInfo) => void;
  onDetails: (info: SignatureInfo) => void;
  onCheckAll: () => void;
  onSignField: (page: number, field: number) => void;
}

/** The document's signatures, what checking them found, and the fields still to be signed. */
export function SignaturesPanel(props: SignaturesPanelProps) {
  const { signatures, checks, allowed, emptyFields, canCheck, onSelect, onDetails, onCheckAll, onSignField } = props;
  const [active, setActive] = useState(0);
  const list = useRef<HTMLUListElement>(null);

  if (!signatures) {
    return (
      <p className="panel-note" role="status">
        The program reads the signatures.
      </p>
    );
  }

  const verdicts = signatures.map((s) => (canCheck ? verdict(s, checks[s.fieldName], allowed?.[s.fieldName]) : CANNOT_CHECK));
  const overall = canCheck ? summary(verdicts) : CANNOT_CHECK;
  const checking = signatures.some((s) => checks[s.fieldName] === "checking");
  const current = Math.min(active, signatures.length - 1);

  const keys = (e: KeyboardEvent, at: number) => {
    const to =
      e.key === "ArrowDown"
        ? Math.min(at + 1, signatures.length - 1)
        : e.key === "ArrowUp"
          ? Math.max(at - 1, 0)
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? signatures.length - 1
              : -1;
    if (to >= 0) {
      e.preventDefault();
      setActive(to);
      list.current?.querySelectorAll<HTMLButtonElement>(".sign-entry")[to]?.focus();
    } else if (e.key === "Enter") {
      // Instead of the click that Enter would make, which only goes to the signature.
      e.preventDefault();
      onDetails(signatures[at]);
    }
  };

  return (
    <div className="panel-scroll">
      {signatures.length === 0 ? (
        <p className="panel-note">This document has no signatures.</p>
      ) : (
        <>
          <div className="sign-banner">
            <StatusIcon level={overall.level} />
            <strong role="status">{overall.headline}</strong>
            <Button label="Validate again" size="sm" isDisabled={!canCheck || checking} onClick={onCheckAll} />
          </div>
          <ul ref={list} className="sign-list" aria-label="Signatures">
            {signatures.map((s, i) => {
              const check = checks[s.fieldName];
              const found = check === "checking" ? undefined : check;
              const v = verdicts[i];
              return (
                <li key={s.fieldName}>
                  <button
                    type="button"
                    className="sign-entry"
                    tabIndex={i === current ? 0 : -1}
                    aria-keyshortcuts="Enter"
                    onFocus={() => setActive(i)}
                    onClick={() => onSelect(s)}
                    onDoubleClick={() => onDetails(s)}
                    onKeyDown={(e) => keys(e, i)}
                  >
                    <StatusIcon level={v.level} />
                    <span className="sign-entry-text">
                      <strong>{v.headline}</strong>
                      <span>{signerName(s, found)}</span>
                      <span>{signingTime(s, found)}</span>
                      {s.reason && <span>Reason: {s.reason}</span>}
                      {s.certify && <span>Certified: {certifyName(s.certify)}</span>}
                      <span>{s.coversWholeFile ? "Covers the whole document" : "Covers an earlier version of the document"}</span>
                    </span>
                  </button>
                  <div className="sign-entry-actions">
                    <Button
                      label="Details"
                      aria-label={`Details of the signature in ${s.fieldName}`}
                      size="sm"
                      variant="ghost"
                      onClick={() => onDetails(s)}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {emptyFields.length > 0 && (
        <section aria-label="Unsigned signature fields">
          <h3 className="sign-heading">Unsigned signature fields</h3>
          <ul className="sign-list">
            {emptyFields.map((f) => (
              <li key={`${f.page}:${f.field}:${f.name}`} className="sign-empty">
                <span>
                  {f.name}
                  <small>{f.page < 0 ? "On no page" : `Page ${f.page + 1}`}</small>
                </span>
                <Button label="Sign" aria-label={`Sign ${f.name}`} size="sm" onClick={() => onSignField(f.page, f.field)} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
