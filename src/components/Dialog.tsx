import { useEffect, useRef, useState, type ReactNode } from "react";

export interface DialogButton {
  id: string;
  label: string;
  /** "primary" is the default action: it is focused and Enter triggers it. */
  kind?: "primary";
}

interface DialogRequest {
  title: string;
  message: string;
  buttons: DialogButton[];
  /** Show a password field; its value is returned with the primary button. */
  password?: boolean;
  resolve: (result: { button: string; value: string } | null) => void;
}

export interface Dialogs {
  /** Ask the user to pick one of `buttons`. Resolves to its id, or null if dismissed. */
  choose(options: { title: string; message: string; buttons: DialogButton[] }): Promise<string | null>;
  /** Ask for a password. Resolves to null if the user cancels. */
  askPassword(options: { title: string; message: string }): Promise<string | null>;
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
  const dialog = useRef<HTMLDialogElement>(null);
  const [value, setValue] = useState("");
  const primary = request.buttons.find((b) => b.kind === "primary");

  // showModal() gives focus trapping, an inert background and Esc handling.
  useEffect(() => {
    const el = dialog.current;
    if (el && !el.open) el.showModal();
    return () => el?.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      className="modal"
      aria-labelledby="modal-title"
      onCancel={(e) => {
        e.preventDefault();
        onResult(null);
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (primary) onResult({ button: primary.id, value });
        }}
      >
        <h2 id="modal-title">{request.title}</h2>
        <p>{request.message}</p>
        {request.password && (
          <input
            type="password"
            aria-label="Password"
            autoFocus
            autoComplete="off"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        )}
        <div className="modal-buttons">
          {request.buttons.map((button) => (
            <button
              key={button.id}
              type={button === primary ? "submit" : "button"}
              className={button.kind}
              autoFocus={button === primary && !request.password}
              onClick={button === primary ? undefined : () => onResult({ button: button.id, value })}
            >
              {button.label}
            </button>
          ))}
        </div>
      </form>
    </dialog>
  );
}
