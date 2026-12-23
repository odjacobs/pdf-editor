import { useEffect, useState } from "react";
import type { SignatureLook } from "../../engine/protect-types";
import { pictureType, previewLines } from "./sign";
import "./sign.css";

export interface SignaturePreviewProps {
  look: SignatureLook;
  name: string;
  /** As it is to be written. */
  date: string;
  reason: string;
  location: string;
}

/** A URL for a picture's bytes, for as long as they are shown. */
function usePictureUrl(bytes: Uint8Array | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!bytes) return setUrl(null);
    const made = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: pictureType(bytes) ?? "" }));
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [bytes]);
  return url;
}

/** Roughly what the signature will look like on the page. */
export function SignaturePreview({ look, name, date, reason, location }: SignaturePreviewProps) {
  const url = usePictureUrl(look.image);
  const lines = previewLines(look, { name, date, reason, location });
  return (
    <figure className="sign-preview">
      <div className="sign-preview-box">
        {url && <img src={url} alt="Your signature picture" />}
        {lines.length > 0 && (
          <div className="sign-preview-text">
            {lines.map((line, i) => (
              <span key={i}>{line}</span>
            ))}
          </div>
        )}
        {!url && !lines.length && <span>Nothing to show</span>}
      </div>
      <figcaption>Approximate preview. The layout on the page may differ.</figcaption>
    </figure>
  );
}
