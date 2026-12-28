import { useEffect, useRef, useState } from "react";
import { reason } from "./reason";
import type { OpenDoc, useDocument } from "./useDocument";
import type { Tool } from "../components/AnnotationLayer";
import {
  NewIdentityDialog,
  OpenIdentityDialog,
  SignDialog,
  SignatureDetailsDialog,
  type SignChoice,
  type SignaturesPanelProps,
} from "../components/sign";
import type { EngineClient } from "../engine/client";
import type { FieldSummary, Identity, Rect, SignRequest, SignatureCheck, SignatureInfo, SignatureLook } from "../engine/types";
import type { NativeFile } from "../platform/files";
import { canSign, checkSignature, createIdentity, forgetIdentity, isSignable, listIdentities, openIdentity, pickIdentityFile } from "../platform/sign";

interface Args {
  engine: EngineClient;
  doc: OpenDoc | null;
  sign: ReturnType<typeof useDocument>["sign"];
  setError: (message: string | null) => void;
  setTool: (tool: Tool) => void;
  goTo: (page: number, at?: [number, number]) => void;
  /** Whether the list of signatures is on show. */
  listing: boolean;
}

type Listed = SignatureInfo & { allowed: { ok: boolean; why: string } };
type Place = { page: number; field: number } | { page: number; bounds: Rect | null };

/** What was chosen last time, kept on this computer when the user asks for that. */
interface Remembered {
  reason?: string;
  location?: string;
  tsaUrl?: string;
  look?: Omit<SignatureLook, "image">;
}
const KEPT = "sign-defaults";
function remembered(): Remembered {
  try {
    return JSON.parse(localStorage.getItem(KEPT) ?? "{}") as Remembered;
  } catch {
    return {};
  }
}

/** The time now as ISO 8601 with this computer's offset, as a signature states it. */
function now(): string {
  const d = new Date();
  const off = -d.getTimezoneOffset();
  const two = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, "0");
  const local = new Date(d.getTime() + off * 60_000).toISOString().slice(0, 19);
  return `${local}${off < 0 ? "-" : "+"}${two(off / 60)}:${two(off % 60)}`;
}

/** A timestamp and the certificates of its authority need more room than a bare signature. */
const ROOM = { plain: 16384, stamped: 32768 };

/**
 * Signing with a certificate and looking at the signatures a document has:
 * the identities to sign with, the dialogs, and what checking found.
 */
export function useSign({ engine, doc, sign, setError, setTool, goTo, listing }: Args) {
  const [identities, setIdentities] = useState<Identity[] | null>(null);
  const [place, setPlace] = useState<Place | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [side, setSide] = useState<{ kind: "new" } | { kind: "open"; file: NativeFile } | null>(null);
  const [sideError, setSideError] = useState<string | null>(null);
  const [signatures, setSignatures] = useState<Listed[] | null>(null);
  const [empty, setEmpty] = useState<{ page: number; field: number; name: string }[]>([]);
  const [checks, setChecks] = useState<Record<string, SignatureCheck | "checking" | undefined>>({});
  const [details, setDetails] = useState<string | null>(null);
  const revision = doc?.revision ?? 0;
  const pageCount = doc?.pages.length ?? 0;
  const file = isSignable(doc?.handle) ? doc.handle : null;
  // Checking reads the file on disk, which is the document only while nothing in it is unsaved.
  const canCheck = canSign && !!file && !doc?.dirty && !doc?.unwritten;
  const watching = listing || !!place || !!details;
  const round = useRef(0);

  // What was read and what a check found hold only for the document as it was then. (While a
  // signature is being made the engine holds it unfinished, with no byte range yet.)
  useEffect(() => {
    round.current++;
    setChecks({});
    setSignatures(null);
  }, [revision, doc?.name]);

  useEffect(() => {
    if (!watching || !pageCount) return;
    let stale = false;
    Promise.all([engine.call("signatures"), engine.call("allFields")])
      .then(([found, fields]) => {
        if (stale) return;
        setSignatures(found);
        const signed = new Set(found.map((s) => s.fieldName));
        setEmpty(
          (fields as FieldSummary[])
            .filter((f) => f.type === "signature" && !signed.has(f.name) && f.page >= 0)
            .map((f) => ({ page: f.page, field: f.id, name: f.name })),
        );
      })
      .catch((err) => console.error("Reading the signatures failed", err));
    return () => {
      stale = true;
    };
  }, [engine, watching, revision, pageCount]);

  const check = async (which: SignatureInfo[]) => {
    if (!file || !canCheck || !which.length) return;
    const mine = round.current;
    setChecks((c) => ({ ...c, ...Object.fromEntries(which.map((s) => [s.fieldName, "checking" as const])) }));
    for (const info of which) {
      const found = await checkSignature(file, info).catch(
        (err): SignatureCheck => ({ intact: false, trust: "unknown", trustDetail: "", chain: [], algorithm: "", notes: [], error: reason(err) }),
      );
      if (mine !== round.current) return;
      setChecks((c) => ({ ...c, [info.fieldName]: found }));
    }
  };

  // Signatures are checked as soon as they are listed, as far as they can be.
  useEffect(() => {
    if (!listing || !canCheck || !signatures?.length) return;
    void check(signatures.filter((s) => !checks[s.fieldName]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listing, canCheck, signatures]);

  const refresh = () =>
    listIdentities()
      .then(setIdentities)
      .catch((err) => {
        setIdentities([]);
        setFailure(reason(err));
      });

  const begin = (where: Place) => {
    setFailure(null);
    setPlace(where);
    setIdentities(null);
    void refresh();
  };

  /** Start signing: at a place to be dragged out, or with nothing shown on any page. */
  const open = (kind: "sign" | "invisible") => {
    if (!doc) return;
    setError(null);
    if (kind === "sign") return setTool("certsign");
    begin({ page: 0, bounds: null });
  };

  const doSign = async (choice: SignChoice) => {
    const identity = identities?.find((i) => i.id === choice.identity);
    if (!place || !identity || busy) return;
    const tsaUrl = choice.tsaUrl;
    const request: SignRequest = {
      where: place,
      signer: identity.name,
      reason: choice.reason || undefined,
      location: choice.location || undefined,
      contact: choice.contact || undefined,
      look: choice.look,
      certify: choice.certify ?? undefined,
      date: now(),
      reserve: tsaUrl ? ROOM.stamped : ROOM.plain,
    };
    setBusy(true);
    setFailure(null);
    try {
      const signed = await sign(request, identity.id, tsaUrl);
      if (!signed) return;
      if (choice.remember) {
        const { image: _image, ...look } = choice.look;
        const keep: Remembered = { reason: choice.reason, location: choice.location, tsaUrl: choice.tsaUrl ?? undefined, look };
        localStorage.setItem(KEPT, JSON.stringify(keep));
      }
      setPlace(null);
      setTool("select");
      if (signed.warnings.length) setError(`The program signed the document. ${signed.warnings.join(" ")}`);
    } catch (err) {
      setFailure(reason(err));
    } finally {
      setBusy(false);
    }
  };

  const shown = details ? signatures?.find((s) => s.fieldName === details) : undefined;
  const shownCheck = shown ? checks[shown.fieldName] : undefined;
  const kept = remembered();

  const element = (
    <>
      {place && (
        <SignDialog
          open
          identities={identities}
          available={canSign}
          where={"field" in place ? "field" : place.bounds ? "new" : "invisible"}
          firstSignature={signatures !== null && !signatures.length}
          defaults={Object.keys(kept).length ? kept : undefined}
          onOpenIdentity={() => {
            setSideError(null);
            void pickIdentityFile()
              .then((picked) => picked && setSide({ kind: "open", file: picked }))
              .catch((err) => setFailure(reason(err)));
          }}
          onNewIdentity={() => {
            setSideError(null);
            setSide({ kind: "new" });
          }}
          onForgetIdentity={(id) => void forgetIdentity(id).then(refresh)}
          onSign={(choice) => void doSign(choice)}
          busy={busy}
          error={failure}
          onClose={() => !busy && setPlace(null)}
        />
      )}
      {side?.kind === "open" && (
        <OpenIdentityDialog
          open
          fileName={side.file.name}
          busy={busy}
          error={sideError}
          onOpen={(password) => {
            setBusy(true);
            openIdentity(side.file, password)
              .then(async () => {
                await refresh();
                setSide(null);
              })
              .catch((err) => setSideError(reason(err)))
              .finally(() => setBusy(false));
          }}
          onClose={() => !busy && setSide(null)}
        />
      )}
      {side?.kind === "new" && (
        <NewIdentityDialog
          open
          busy={busy}
          error={sideError}
          onCreate={(identity, password) => {
            setBusy(true);
            createIdentity(identity, password)
              .then(async (made) => {
                if (!made) return;
                await refresh();
                setSide(null);
              })
              .catch((err) => setSideError(reason(err)))
              .finally(() => setBusy(false));
          }}
          onClose={() => !busy && setSide(null)}
        />
      )}
      {shown && (
        <SignatureDetailsDialog
          open
          info={shown}
          check={shownCheck && shownCheck !== "checking" ? shownCheck : null}
          allowed={shown.allowed}
          canCheck={canCheck}
          onClose={() => setDetails(null)}
        />
      )}
    </>
  );

  const panel: SignaturesPanelProps = {
    signatures,
    checks,
    allowed: Object.fromEntries((signatures ?? []).map((s) => [s.fieldName, s.allowed])),
    emptyFields: empty,
    canCheck,
    onSelect: (info) => info.page >= 0 && goTo(info.page, info.bounds ? [info.bounds[0], info.bounds[1]] : undefined),
    onDetails: (info) => {
      setDetails(info.fieldName);
      if (!checks[info.fieldName]) void check([info]);
    },
    onCheckAll: () => void check(signatures ?? []),
    onSignField: (page, field) => begin({ page, field }),
  };

  return { open, placeAt: (page: number, bounds: Rect) => begin({ page, bounds }), element, panel, busy };
}
