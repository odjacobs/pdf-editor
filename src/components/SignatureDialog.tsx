import { useEffect, useRef, useState } from "react";
import type { Point } from "../engine/types";

/** A signature ready to be placed: drawn strokes, or a picture. */
export type Signature =
  | { kind: "ink"; strokes: Point[][]; width: number; height: number }
  | { kind: "image"; dataUrl: string; width: number; height: number };

const STORAGE_KEY = "pdf-editor.signature";
const PAD_WIDTH = 460;
const PAD_HEIGHT = 170;

/** The signature remembered on this computer, if any. */
export function loadSignature(): Signature | null {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return stored ? (JSON.parse(stored) as Signature) : null;
  } catch {
    return null;
  }
}

/** Remember a signature on this computer, or forget it with null. */
export function storeSignature(signature: Signature | null) {
  try {
    if (signature) localStorage.setItem(STORAGE_KEY, JSON.stringify(signature));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage full or unavailable: the signature simply is not remembered.
  }
}

/** Move strokes so their bounding box starts at the origin, and measure it. */
function normaliseStrokes(strokes: Point[][]): Signature | null {
  const points = strokes.flat();
  if (points.length < 2) return null;
  const x0 = Math.min(...points.map((p) => p[0]));
  const y0 = Math.min(...points.map((p) => p[1]));
  const width = Math.max(...points.map((p) => p[0])) - x0;
  const height = Math.max(...points.map((p) => p[1])) - y0;
  if (width < 4 && height < 4) return null;
  return {
    kind: "ink",
    strokes: strokes.map((s) => s.map(([x, y]): Point => [x - x0, y - y0])),
    width: Math.max(width, 1),
    height: Math.max(height, 1),
  };
}

interface Props {
  initial: Signature | null;
  /** Called with the chosen signature, or null if the dialog was cancelled. */
  onDone: (signature: Signature | null, remember: boolean) => void;
}

/** Draw a signature with the pointer, or choose a picture of one. */
export function SignatureDialog({ initial, onDone }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const drawing = useRef(false);
  // A remembered drawing is shown centred on the pad, ready to reuse.
  const [strokes, setStrokes] = useState<Point[][]>(() =>
    initial?.kind === "ink"
      ? initial.strokes.map((s) =>
          s.map(([x, y]): Point => [
            x + (PAD_WIDTH - initial.width) / 2,
            y + (PAD_HEIGHT - initial.height) / 2,
          ]),
        )
      : [],
  );
  const [image, setImage] = useState(initial?.kind === "image" ? initial : null);
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const el = dialog.current;
    if (el && !el.open) el.showModal();
    return () => el?.close();
  }, []);

  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, PAD_WIDTH, PAD_HEIGHT);
    if (image) {
      const picture = new Image();
      picture.onload = () => {
        const scale = Math.min(PAD_WIDTH / image.width, PAD_HEIGHT / image.height, 1);
        const [w, h] = [image.width * scale, image.height * scale];
        ctx.drawImage(picture, (PAD_WIDTH - w) / 2, (PAD_HEIGHT - h) / 2, w, h);
      };
      picture.src = image.dataUrl;
      return;
    }
    ctx.lineWidth = 2.2;
    ctx.lineCap = ctx.lineJoin = "round";
    ctx.strokeStyle = "#111";
    for (const stroke of strokes) {
      ctx.beginPath();
      stroke.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.stroke();
    }
  }, [strokes, image]);

  const toPoint = (e: React.PointerEvent): Point => {
    const box = canvas.current!.getBoundingClientRect();
    return [
      ((e.clientX - box.left) / box.width) * PAD_WIDTH,
      ((e.clientY - box.top) / box.height) * PAD_HEIGHT,
    ];
  };

  const chooseImage = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      const picture = new Image();
      await new Promise((resolve, reject) => {
        picture.onload = resolve;
        picture.onerror = () => reject(new Error("That file is not a picture this app can read"));
        picture.src = dataUrl;
      });
      setStrokes([]);
      setImage({ kind: "image", dataUrl, width: picture.naturalWidth, height: picture.naturalHeight });
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const signature = image ?? normaliseStrokes(strokes);

  return (
    <dialog
      ref={dialog}
      className="modal signature"
      aria-labelledby="signature-title"
      onCancel={(e) => {
        e.preventDefault();
        onDone(null, false);
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (signature) onDone(signature, remember);
        }}
      >
        <h2 id="signature-title">Signature</h2>
        <p>Draw your signature below, or choose a picture of it. Then click the page to place it.</p>
        <canvas
          ref={canvas}
          className="signature-pad"
          width={PAD_WIDTH}
          height={PAD_HEIGHT}
          aria-label="Signature drawing area"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            drawing.current = true;
            setImage(null);
            const p = toPoint(e);
            setStrokes((all) => [...all, [p]]);
          }}
          onPointerMove={(e) => {
            if (!drawing.current) return;
            const p = toPoint(e);
            setStrokes((all) => [...all.slice(0, -1), [...all[all.length - 1], p]]);
          }}
          onPointerUp={() => (drawing.current = false)}
          onPointerCancel={() => (drawing.current = false)}
        />
        {error && <p className="modal-error">{error}</p>}
        <label className="modal-check">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          Remember this signature on this computer
        </label>
        <input
          ref={fileInput}
          type="file"
          accept="image/png,image/jpeg"
          hidden
          onChange={(e) => chooseImage(e.target.files?.[0])}
        />
        <div className="modal-buttons">
          <button
            type="button"
            onClick={() => {
              setStrokes([]);
              setImage(null);
            }}
          >
            Clear
          </button>
          <button type="button" className="push-right" onClick={() => fileInput.current?.click()}>
            Use picture…
          </button>
          <button type="button" onClick={() => onDone(null, false)}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={!signature}>
            Place
          </button>
        </div>
      </form>
    </dialog>
  );
}
