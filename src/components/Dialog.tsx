import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog as AstryxDialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { TextInput } from "@astryxdesign/core/TextInput";

export interface DialogButton {
  id: string;
  label: string;
  /**
   * "primary" and "destructive" mark the default action: it is focused and
   * Enter triggers it. "destructive" is for one that removes something.
   */
  kind?: "primary" | "destructive";
}

interface DialogRequest {
  title: string;
  message: string;
  buttons: DialogButton[];
  /** Show a password field; its value is returned with the primary button. */
  password?: boolean;
  /** Show a text field, starting with `initial`; its value is returned with the primary button. */
  text?: { label: string; initial: string };
  resolve: (result: { button: string; value: string } | null) => void;
}

export interface Dialogs {
  /** Ask the user to pick one of `buttons`. Resolves to its id, or null if dismissed. */
  choose(options: { title: string; message: string; buttons: DialogButton[] }): Promise<string | null>;
  /** Ask for a password. Resolves to null if the user cancels. */
  askPassword(options: { title: string; message: string }): Promise<string | null>;
  /** Ask for a line of text. Resolves to null if the user cancels. */
  askText(options: { title: string; message: string; label: string; initial?: string }): Promise<string | null>;
  /** Render this somewhere in the tree. */
  element: ReactNode;
}

/**
 * Modal dialogs drawn inside the app. These replace window.confirm/prompt,
 * which the webview lets the user permanently suppress.
 */
export function useDialogs(): Dialogs {
  const [request, setRequest] = useState<DialogRequest | null>(null);
  const sequence = useRef(0);

  const show = (options: Omit<DialogRequest, "resolve">) =>
    new Promise<{ button: string; value: string } | null>((resolve) => {
      sequence.current++;
      setRequest((previous) => {
        // Only one dialog at a time: a new one dismisses whatever was open.
        previous?.resolve(null);
        return { ...options, resolve };
      });
    });

  return {
    choose: async (options) => (await show(options))?.button ?? null,
    askPassword: async (options) => {
      const result = await show({
        ...options,
        password: true,
        buttons: [
          { id: "ok", label: "OK", kind: "primary" },
          { id: "cancel", label: "Cancel" },
        ],
      });
      return result?.button === "ok" ? result.value : null;
    },
    askText: async ({ label, initial = "", ...options }) => {
      const result = await show({
        ...options,
        text: { label, initial },
        buttons: [
          { id: "ok", label: "OK", kind: "primary" },
          { id: "cancel", label: "Cancel" },
        ],
      });
      return result?.button === "ok" ? result.value : null;
    },
    element: request && (
      <ModalDialog
        key={sequence.current}
        request={request}
        onResult={(result) => {
          setRequest(null);
          request.resolve(result);
        }}
      />
    ),
  };
}

function ModalDialog({
  request,
  onResult,
}: {
  request: DialogRequest;
  onResult: (result: { button: string; value: string } | null) => void;
}) {
  const [value, setValue] = useState(request.text?.initial ?? "");
  const primary = request.buttons.find((b) => b.kind);
  const primaryButton = useRef<HTMLButtonElement>(null);

  const passwordInput = useRef<HTMLInputElement>(null);

  // The password field, or else the default action, takes the focus once the
  // dialog has placed its own, so typing or Enter works straight away.
  useEffect(() => {
    const frame = requestAnimationFrame(() =>
      (request.password || request.text ? passwordInput : primaryButton).current?.focus(),
    );
    return () => cancelAnimationFrame(frame);
  }, [request.password]);

  return (
    // "form" keeps a click outside from dismissing a question; Esc still cancels.
    <AstryxDialog isOpen purpose="form" width={400} onOpenChange={(open) => !open && onResult(null)}>
      <form
        className="modal-body"
        onSubmit={(e) => {
          e.preventDefault();
          if (primary) onResult({ button: primary.id, value });
        }}
      >
        <DialogHeader title={request.title} />
        <p>{request.message}</p>
        {request.password && (
          <TextInput
            ref={passwordInput}
            type="password"
            label="Password"
            isLabelHidden
            autoComplete="off"
            value={value}
            onChange={setValue}
          />
        )}
        {request.text && (
          <TextInput ref={passwordInput} label={request.text.label} isLabelHidden autoComplete="off" value={value} onChange={setValue} />
        )}
        <div className="modal-buttons">
          {request.buttons.map((button) => (
            <Button
              key={button.id}
              ref={button === primary ? primaryButton : undefined}
              type={button === primary ? "submit" : "button"}
              variant={button.kind ?? "secondary"}
              label={button.label}
              onClick={button === primary ? undefined : () => onResult({ button: button.id, value })}
            />
          ))}
        </div>
      </form>
    </AstryxDialog>
  );
}
