import { useRef, useState } from "react";
import type { PageInfo, Rect } from "../../engine/types";
import { rectFrom, type Turn } from "../edit/geometry";
import { pointerOnPage } from "../edit/ObjectLayer";

export interface PlaceSignatureProps {
  page: PageInfo;
  /** Quarter turns clockwise the page is shown at. */
  turn?: Turn;
  /** The box dragged out, in page space. */
  onPlace: (bounds: Rect) => void;
}

/** Too small a box to hold a signature anyone could read, in points. */
const SMALLEST = 12;

/** Lies over a page while a place for a signature is being chosen: drag out the box it will fill. */
export function PlaceSignature({ page, turn = 0, onPlace }: PlaceSignatureProps) {
  const layer = useRef<HTMLDivElement>(null);
  const start = useRef<{ pointer: number; at: [number, number]; seen: [number, number] } | null>(null);
  // The box while it is dragged, as it is seen: in the layer's own pixels, whichever way the page is turned.
  const [box, setBox] = useState<Rect | null>(null);
  const at = (e: { clientX: number; clientY: number }) => pointerOnPage(e, layer.current!, turn, page);
  const seen = (e: { clientX: number; clientY: number }): [number, number] => {
    const frame = layer.current!.getBoundingClientRect();
    return [e.clientX - frame.left, e.clientY - frame.top];
  };
  const style = (r: Rect) => ({ left: r[0], top: r[1], width: r[2] - r[0], height: r[3] - r[1] });
  return (
    <div
      ref={layer}
      className="edit-layer place-signature"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current = { pointer: e.pointerId, at: at(e), seen: seen(e) };
      }}
      onPointerMove={(e) => {
        if (start.current?.pointer === e.pointerId) setBox(rectFrom(start.current.seen, seen(e)));
      }}
      onPointerUp={(e) => {
        if (start.current?.pointer !== e.pointerId) return;
        const made = rectFrom(start.current.at, at(e));
        start.current = null;
        setBox(null);
        if (made[2] - made[0] >= SMALLEST && made[3] - made[1] >= SMALLEST) onPlace(made);
      }}
      onPointerCancel={() => {
        start.current = null;
        setBox(null);
      }}
    >
      {box && <div className="place-signature-box" style={style(box)} />}
    </div>
  );
}
