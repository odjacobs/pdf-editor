import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Selector } from "@astryxdesign/core/Selector";
import type { FromImages } from "../../engine/types";
import { Frame } from "../organize/fields";
import { STANDARD_SIZES, type SizeName } from "../organize/helpers";
import { plural, sizeText } from "./convert";
import "./convert.css";

export interface FromPicturesDialogProps {
  open: boolean;
  /** Ask for picture files. */
  pick: () => Promise<File[]>;
  onCreate: (files: File[], options: FromImages) => void;
  onClose: () => void;
}

/** Make a new PDF with a page for each of some pictures. */
export function FromPicturesDialog(props: FromPicturesDialogProps) {
  return props.open ? <FromPictures {...props} /> : null;
}

function FromPictures({ pick, onCreate, onClose }: FromPicturesDialogProps) {
  const [files, setFiles] = useState<File[]>([]);
  const [size, setSize] = useState<"image" | SizeName>("image");
  const [turn, setTurn] = useState(true);
  const add = async () => {
    const more = await pick();
    if (more.length) setFiles((have) => [...have, ...more]);
  };
  const submit = () => onCreate(files, size === "image" ? { page: "image" } : { page: STANDARD_SIZES[size], turn, margin: 36 });
  return (
    <Frame title="Create a PDF from images" width={560} action="Create" valid={files.length > 0} onSubmit={submit} onCancel={onClose} extra={files.length > 0 && <Button label="Clear" onClick={() => setFiles([])} />}>
      <div className="protect-row">
        <Button label={files.length ? "Add more images…" : "Select images…"} onClick={() => void add()} />
        <span role="status">{files.length ? plural(files.length, "image") : "Select PNG, JPEG, TIFF, GIF or BMP files. The program creates a page for each, in this order."}</span>
      </div>
      {files.length > 0 && (
        <ul className="convert-files" aria-label="Images">
          {files.map((file, i) => (
            <li key={i}>
              <span>{file.name}</span>
              <span>{sizeText(file.size)}</span>
            </li>
          ))}
        </ul>
      )}
      <Selector
        label="Page size"
        options={[{ value: "image", label: "The size of each image" }, ...(Object.keys(STANDARD_SIZES) as SizeName[]).map((name) => ({ value: name, label: name }))]}
        value={size}
        onChange={(value) => setSize(value as "image" | SizeName)}
      />
      {size !== "image" && <CheckboxInput label="Rotate the page for images that are wider than tall" value={turn} onChange={setTurn} />}
    </Frame>
  );
}
