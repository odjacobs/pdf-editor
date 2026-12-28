import { useState, type ReactNode } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { Slider } from "@astryxdesign/core/Slider";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { MediaClipInfo, MediaOptions, NewClip } from "../../engine/types";
import { MEDIA_EXTENSIONS, mediaFormat } from "../../engine/media-formats";
import { pickAnyFile } from "../../platform/files";
import "./media.css";

function Frame({ title, onClose, buttons, children }: { title: string; onClose: () => void; buttons: ReactNode; children: ReactNode }) {
  return (
    <Dialog isOpen purpose="form" width={440} onOpenChange={(open) => !open && onClose()}>
      <div className="modal-body media-dialog">
        <DialogHeader title={title} />
        {children}
        <div className="modal-buttons">{buttons}</div>
      </div>
    </Dialog>
  );
}

function OptionFields({ value, onChange }: { value: MediaOptions; onChange: (value: MediaOptions) => void }) {
  return (
    <>
      <CheckboxInput label="Show the player's controls" value={value.controls} onChange={(controls) => onChange({ ...value, controls })} />
      <CheckboxInput label="Repeat continuously" value={value.repeat === 0} onChange={(on) => onChange({ ...value, repeat: on ? 0 : 1 })} />
      <CheckboxInput label="Start when the page opens" description="Other PDF programs can prevent this, or ask first." value={value.autoPlay} onChange={(autoPlay) => onChange({ ...value, autoPlay })} />
      <Slider label="Volume" min={0} max={100} step={5} value={Math.round(value.volume * 100)} onChange={(v: number) => onChange({ ...value, volume: v / 100 })} />
    </>
  );
}

const NEW_OPTIONS: MediaOptions = { volume: 1, repeat: 1, controls: true, autoPlay: false, fit: "contain" };

export interface AddProps {
  kind: "video" | "audio";
  /** Given what to add: drag out its place, or (`middle`) put it in the middle of the current page. */
  onAdd: (clip: NewClip, options: MediaOptions, middle: boolean) => void;
  onClose: () => void;
}

export function AddMediaDialog({ kind, onAdd, onClose }: AddProps) {
  const [from, setFrom] = useState<"file" | "url">("file");
  const [file, setFile] = useState<File | null>(null);
  const [url, setUrl] = useState("");
  const [options, setOptions] = useState(NEW_OPTIONS);
  const [problem, setProblem] = useState<string | null>(null);
  const noun = kind === "video" ? "video" : "sound";
  const accept = [`${kind}/*`, ...MEDIA_EXTENSIONS.filter((e) => mediaFormat(`a.${e}`)!.content === kind).map((e) => `.${e}`)].join(",");
  const ready = from === "file" ? file !== null : /^https?:\/\/\S+$/i.test(url.trim());

  const choose = async () => {
    const picked = await pickAnyFile(accept);
    if (!picked) return;
    const format = mediaFormat(picked.name, picked.type);
    setProblem(format?.content === kind ? null : `${picked.name} is not a ${noun} file that the program can use.`);
    setFile(format?.content === kind ? picked : null);
  };

  const add = async (middle: boolean) => {
    if (from === "file") {
      onAdd({ name: file!.name, type: file!.type || undefined, bytes: new Uint8Array(await file!.arrayBuffer()) }, options, middle);
    } else {
      const address = url.trim();
      const last = address.split(/[?#]/)[0].split("/").pop() ?? "";
      const name = mediaFormat(last)?.content === kind ? last : kind === "video" ? "video.mp4" : "sound.mp3";
      onAdd({ name, url: address }, options, middle);
    }
  };

  return (
    <Frame
      title={kind === "video" ? "Add video" : "Add sound"}
      onClose={onClose}
      buttons={
        <>
          <Button label="Cancel" onClick={onClose} />
          <Button label="Center of this page" isDisabled={!ready} onClick={() => void add(true)} />
          <Button variant="primary" label="Drag to set the area" isDisabled={!ready} onClick={() => void add(false)} />
        </>
      }
    >
      <RadioList label="Clip location" value={from} onChange={(value) => setFrom(value as "file" | "url")}>
        <RadioListItem label="A file, embedded in the PDF" value="file" />
        <RadioListItem label="A link to a web address" value="url" />
      </RadioList>
      {from === "file" ? (
        <div className="media-file">
          <Button label="Select file…" onClick={() => void choose()} />
          <span className="media-detail">{file ? file.name : "No file selected"}</span>
        </div>
      ) : (
        <TextInput label="Address" placeholder="https://" value={url} onChange={setUrl} />
      )}
      {problem && <p className="panel-error" role="alert">{problem}</p>}
      <OptionFields value={options} onChange={setOptions} />
    </Frame>
  );
}

export interface OptionsProps {
  clip: MediaClipInfo;
  onApply: (options: MediaOptions, poster: "keep" | "frame" | Uint8Array) => void;
  onClose: () => void;
}

export function MediaOptionsDialog({ clip, onApply, onClose }: OptionsProps) {
  const [options, setOptions] = useState(clip.options);
  const [poster, setPoster] = useState<"keep" | "frame" | Uint8Array>("keep");
  const [chosen, setChosen] = useState("");
  const choose = async () => {
    const picked = await pickAnyFile("image/png,image/jpeg,.png,.jpg,.jpeg");
    if (!picked) return;
    setPoster(new Uint8Array(await picked.arrayBuffer()));
    setChosen(picked.name);
  };
  return (
    <Frame
      title="Clip options"
      onClose={onClose}
      buttons={
        <>
          <Button label="Cancel" onClick={onClose} />
          <Button variant="primary" label="Apply" onClick={() => onApply(options, poster)} />
        </>
      }
    >
      <OptionFields value={options} onChange={setOptions} />
      <div className="media-file">
        <Button label="Select an image…" onClick={() => void choose()} />
        {clip.content === "video" && clip.sources[0]?.where === "embedded" && <Button label="Use the first frame" onClick={() => (setPoster("frame"), setChosen("The first frame"))} />}
        <span className="media-detail">{chosen || "Image not changed"}</span>
      </div>
    </Frame>
  );
}
