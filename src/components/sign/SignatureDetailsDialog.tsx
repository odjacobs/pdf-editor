import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import type { CertificateInfo, SignatureCheck, SignatureInfo } from "../../engine/protect-types";
import {
  certifyName,
  describeChange,
  formatWhen,
  groupFingerprint,
  signerName,
  signingTime,
  verdict,
  type Allowed,
} from "./sign";
import { StatusIcon } from "./SignaturesPanel";
import "./sign.css";

export interface SignatureDetailsDialogProps {
  open: boolean;
  info: SignatureInfo;
  check: SignatureCheck | null;
  /** Whether what was done after the signature is permitted. */
  allowed?: Allowed;
  /** False in the browser build. */
  canCheck?: boolean;
  onClose: () => void;
}

const TABS = [
  { id: "summary", label: "Summary" },
  { id: "certificate", label: "Certificate" },
  { id: "technical", label: "Technical" },
] as const;
type TabId = (typeof TABS)[number]["id"];

/** Everything known about one signature. */
export function SignatureDetailsDialog(props: SignatureDetailsDialogProps) {
  // Mounted anew each time, so that it opens on the summary.
  return props.open ? <Details key={props.info.fieldName} {...props} /> : null;
}

function Details({ info, check, allowed, canCheck = true, onClose }: SignatureDetailsDialogProps) {
  const [tab, setTab] = useState<TabId>("summary");
  const id = useId();
  const tabList = useRef<HTMLDivElement>(null);

  const tabKeys = (e: KeyboardEvent) => {
    const at = TABS.findIndex((t) => t.id === tab);
    const to =
      e.key === "ArrowRight"
        ? (at + 1) % TABS.length
        : e.key === "ArrowLeft"
          ? (at + TABS.length - 1) % TABS.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? TABS.length - 1
              : -1;
    if (to < 0) return;
    e.preventDefault();
    setTab(TABS[to].id);
    tabList.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[to]?.focus();
  };

  // A check that failed says nothing but why.
  const found = check && check.error === undefined ? check : null;
  const content: Record<TabId, ReactNode> = {
    summary: <Summary info={info} check={check} allowed={allowed} canCheck={canCheck} />,
    certificate: found?.chain.length ? <Chain chain={found.chain} trust={found.trustDetail} /> : <p>There is no certificate.</p>,
    technical: <Technical info={info} check={found} />,
  };

  return (
    <Dialog isOpen purpose="info" width={640} maxHeight="90vh" onOpenChange={(open) => !open && onClose()}>
      <div className="modal-body">
        <DialogHeader title={`Signature: ${info.fieldName}`} />
        <div ref={tabList} className="sign-tabs" role="tablist" aria-label="Signature details" onKeyDown={tabKeys}>
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              id={`${id}-tab-${t.id}`}
              aria-selected={tab === t.id}
              aria-controls={`${id}-panel`}
              tabIndex={tab === t.id ? 0 : -1}
              className="sign-tab"
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="sign-scroll" role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${tab}`} tabIndex={0}>
          {content[tab]}
        </div>
        <div className="modal-buttons">
          <Button label="Close" variant="primary" onClick={onClose} />
        </div>
      </div>
    </Dialog>
  );
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </>
  );
}

function Summary({ info, check, allowed, canCheck }: Omit<SignatureDetailsDialogProps, "open" | "onClose">) {
  const found = check && check.error === undefined ? check : null;
  const v = canCheck
    ? verdict(info, check, allowed)
    : { level: "unknown" as const, headline: "The program cannot validate signatures here", detail: "" };
  const claimed = found?.claimedTime ?? info.date;
  const stamp = found?.timestamp;
  return (
    <div className="sign-stack">
      <div className="sign-verdict">
        <StatusIcon level={v.level} />
        <div>
          <strong>{v.headline}</strong>
          {v.detail && <p>{v.detail}</p>}
        </div>
      </div>
      <dl className="sign-facts">
        <Fact name="Signer">{signerName(info, found)}</Fact>
        <Fact name="Signed">{signingTime(info, found)}</Fact>
        {stamp && claimed && <Fact name="Time from the signer's computer">{formatWhen(claimed)}</Fact>}
        {stamp && !stamp.intact && (
          <Fact name="Timestamp">
            {formatWhen(stamp.time)} by {stamp.authority}: the program cannot validate it
          </Fact>
        )}
        {info.reason && <Fact name="Reason">{info.reason}</Fact>}
        {info.location && <Fact name="Location">{info.location}</Fact>}
        {info.contact && <Fact name="Contact">{info.contact}</Fact>}
        <Fact name="Certification">{info.certify ? `Certified: ${certifyName(info.certify)}` : "Not a certification signature"}</Fact>
        <Fact name="Covers">{info.coversWholeFile ? "The whole document" : "An earlier version of the document"}</Fact>
        {found && <Fact name="Trust">{found.trustDetail}</Fact>}
      </dl>
      <section aria-label="Later changes">
        <h3>Later changes</h3>
        {info.changesAfter.length ? (
          <ul>
            {info.changesAfter.map((c, i) => (
              <li key={i}>{describeChange(c)}</li>
            ))}
          </ul>
        ) : (
          <p>{info.coversWholeFile ? "None." : "The file has new content after this signature. The program did not identify a specific change."}</p>
        )}
        {allowed && !info.coversWholeFile && <p>{allowed.why}</p>}
      </section>
      <Notes notes={found?.notes} />
    </div>
  );
}

function Notes({ notes }: { notes?: string[] }) {
  if (!notes?.length) return null;
  return (
    <section aria-label="More information">
      <h3>More information</h3>
      <ul>
        {notes.map((n, i) => (
          <li key={i}>{n}</li>
        ))}
      </ul>
    </section>
  );
}

function Chain({ chain, trust }: { chain: CertificateInfo[]; trust: string }) {
  /** Which fingerprint was last copied, and whether that worked. */
  const [copied, setCopied] = useState<{ at: number; ok: boolean } | null>(null);
  const copy = async (at: number, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied({ at, ok: true });
    } catch {
      setCopied({ at, ok: false });
    }
  };
  return (
    <div className="sign-stack">
      <p>{trust}</p>
      <ol className="sign-chain" aria-label="Certificates, with the signer's certificate first">
        {chain.map((c, i) => (
          <li key={i}>
            <dl className="sign-facts">
              <Fact name={i === 0 ? "Signer" : "Higher certificate"}>{c.subject}</Fact>
              <Fact name="Issued by">{c.issuer}</Fact>
              <Fact name="Valid from">{formatWhen(c.validFrom)}</Fact>
              <Fact name="Valid to">{formatWhen(c.validTo)}</Fact>
              <Fact name="Serial number">
                <span className="sign-code">{c.serial}</span>
              </Fact>
              <Fact name="SHA-256 fingerprint">
                <span className="sign-code">{groupFingerprint(c.fingerprint)}</span>
              </Fact>
            </dl>
            <div className="sign-row">
              <Button label="Copy fingerprint" size="sm" onClick={() => void copy(i, groupFingerprint(c.fingerprint))} />
              <span role="status">{copied?.at === i ? (copied.ok ? "Copied" : "The program cannot copy it") : ""}</span>
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}

function Technical({ info, check }: { info: SignatureInfo; check: SignatureCheck | null }) {
  return (
    <div className="sign-stack">
      <dl className="sign-facts">
        <Fact name="Format">{info.subFilter || "None"}</Fact>
        <Fact name="Algorithm">{check?.algorithm || "Unknown"}</Fact>
        <Fact name="Byte range">
          <span className="sign-code">{info.byteRange ? info.byteRange.join(", ") : "None"}</span>
        </Fact>
        <Fact name="Size of the signature">{info.contents.length.toLocaleString()} bytes</Fact>
      </dl>
      <Notes notes={check?.notes} />
    </div>
  );
}
