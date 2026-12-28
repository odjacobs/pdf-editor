import { useState } from "react";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Frame } from "../organize/fields";
import "./sign.css";

export interface OpenIdentityDialogProps {
  open: boolean;
  fileName: string;
  onOpen: (password: string) => void;
  busy?: boolean;
  error?: string | null;
  onClose: () => void;
}

/** Ask for the password of a .pfx file. It is held only while the dialog is up. */
export function OpenIdentityDialog(props: OpenIdentityDialogProps) {
  return props.open ? <Password key={props.fileName} {...props} /> : null;
}

function Password({ fileName, onOpen, busy, error, onClose }: OpenIdentityDialogProps) {
  const [password, setPassword] = useState("");
  const [shown, setShown] = useState(false);
  return (
    <Frame
      title="Open a digital ID"
      width={440}
      action={busy ? "Open in progress" : "Open"}
      // A file may have no password at all.
      valid={!busy}
      onSubmit={() => onOpen(password)}
      onCancel={onClose}
    >
      <p>Type the password for {fileName}. The program does not keep it.</p>
      <TextInput
        label="Password"
        type={shown ? "text" : "password"}
        value={password}
        autoComplete="off"
        hasSpellCheck={false}
        hasAutoFocus
        onChange={setPassword}
        status={error ? { type: "error", message: error } : undefined}
      />
      <CheckboxInput label="Show password" value={shown} onChange={setShown} />
    </Frame>
  );
}
