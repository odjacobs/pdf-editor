import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { AccessibilityInfo } from "../../engine/types";
import "./accessibility.css";

export interface DocumentDialogProps {
  info: AccessibilityInfo;
  /** A title to offer when the document has none. */
  suggestion: string;
  onApply: (changes: { title?: string; lang?: string; displayTitle?: boolean; marked?: boolean }) => void;
  onClose: () => void;
}

/** What the document says about itself to assistive technology: title, language, and whether it is tagged. */
export function DocumentDialog({ info, suggestion, onApply, onClose }: DocumentDialogProps) {
  const [title, setTitle] = useState(info.title || suggestion);
  const [lang, setLang] = useState(info.lang);
  // Offered ticked: a reader should hear the title, not the file name.
  const [displayTitle, setDisplayTitle] = useState(true);
  const [marked, setMarked] = useState(info.marked);
  const changes = {
    ...(title !== info.title && { title }),
    ...(lang !== info.lang && { lang: lang.trim() }),
    ...(displayTitle !== info.displayTitle && { displayTitle }),
    ...(marked !== info.marked && { marked }),
  };
  return (
    <Dialog isOpen purpose="form" width={460} onOpenChange={(open) => !open && onClose()}>
      <form
        className="modal-body"
        onSubmit={(e) => {
          e.preventDefault();
          if (Object.keys(changes).length) onApply(changes);
          else onClose();
        }}
      >
        <DialogHeader title="Title and language" />
        <TextInput label="Title" value={title} onChange={setTitle} />
        <TextInput label="Language" description="A code such as en-US, fr or de" value={lang} onChange={setLang} />
        <CheckboxInput label="Show the title in the title bar" description="Instead of the file name" value={displayTitle} onChange={setDisplayTitle} />
        {info.tagged && <CheckboxInput label="Mark the document as tagged" description="Says that the tags can be relied on" value={marked} onChange={setMarked} />}
        <div className="modal-buttons">
          <Button type="submit" variant="primary" label="Apply" />
          <Button label="Cancel" onClick={onClose} />
        </div>
      </form>
    </Dialog>
  );
}
