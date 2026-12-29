import { useEffect, useRef } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { CodeEditor } from "./CodeEditor";
import "./scripts.css";

export interface ConsoleLine {
  kind: "input" | "output" | "note" | "error";
  text: string;
}

interface Props {
  lines: ConsoleLine[];
  code: string;
  onCode: (code: string) => void;
  onRun: () => void;
  onClear: () => void;
  enabled: boolean;
  onClose: () => void;
}

/** Type script and run it against the open document; what scripts print and fail at is listed here. */
export function ConsoleDialog({ lines, code, onCode, onRun, onClear, enabled, onClose }: Props) {
  const output = useRef<HTMLDivElement>(null);
  useEffect(() => {
    output.current?.scrollTo(0, output.current.scrollHeight);
  }, [lines]);
  return (
    <Dialog isOpen purpose="form" width={720} onOpenChange={(open) => !open && onClose()}>
      <div className="modal-body">
        <DialogHeader title="JavaScript console" />
        <p>
          Scripts cannot get access to your computer or the network. When a script asks a question, the program shows it to you. Then the script runs again with your answer.
        </p>
        <div className="scripts-output" ref={output} role="log" aria-label="Output">
          {lines.map((line, i) => (
            <pre key={i} className={line.kind}>
              {line.text}
            </pre>
          ))}
        </div>
        <CodeEditor label="Code to run" rows={6} value={code} onChange={onCode} onRun={onRun} />
        {!enabled && <p>To run code here, turn on Run document scripts in the Preferences window (Edit menu).</p>}
        <div className="modal-buttons">
          <span className="push-right">
            <Button label="Clear output" onClick={onClear} />
          </span>
          <Button label="Close" onClick={onClose} />
          <Button label="Run (Ctrl+Enter)" variant="primary" isDisabled={!enabled || !code.trim()} onClick={onRun} />
        </div>
      </div>
    </Dialog>
  );
}
