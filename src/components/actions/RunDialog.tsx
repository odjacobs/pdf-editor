/// Running an action: what on, what each step needs this time, how it is
/// going, and afterwards the log of what was done.
import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { TextInput } from "@astryxdesign/core/TextInput";
import { stepKind } from "../../actions/steps";
import type { RunAnswers } from "../../actions/runner";
import type { Action, FileLog, OutputRule, Progress } from "../../actions/types";
import { pickBatchFiles, pickBatchFolder, type BatchFile } from "../../platform/batch";
import { pickAnyFile } from "../../platform/files";
import { OutputFields } from "./OutputFields";
import "./actions.css";

export interface RunRequest {
  on: "open" | "files";
  files: BatchFile[];
  output: OutputRule;
  answers: RunAnswers;
}

export interface RunState {
  running: boolean;
  progress?: Progress;
  logs: FileLog[];
}

export interface RunDialogProps {
  action: Action;
  /** The open document's name; null when none is open. */
  openName: string | null;
  state: RunState | null;
  onStart: (request: RunRequest) => void;
  onStop: () => void;
  onSaveLog: (format: "txt" | "csv") => void;
  onClose: () => void;
}

const STATUS = { done: "Done", failed: "Failed", skipped: "Skipped", stopped: "Stopped" };

export function RunDialog({ action, openName, state, onStart, onStop, onSaveLog, onClose }: RunDialogProps) {
  const [on, setOn] = useState<"open" | "files">(openName && action.input === "open" ? "open" : "files");
  const [files, setFiles] = useState<BatchFile[]>([]);
  const [output, setOutput] = useState(action.output);
  const [answers, setAnswers] = useState<Required<RunAnswers>>({ passwords: {}, files: {} });

  /** Passwords typed a second time, by the same key. */
  const [again, setAgain] = useState<Record<string, string>>({});

  const inputs = action.steps.flatMap((step, i) => (stepKind(step.type)?.inputs?.(step.settings) ?? []).map((input) => ({ ...input, id: `${i}.${input.key}` })));
  const ready = (on === "open" || files.length > 0) && inputs.every((input) => (input.kind === "password" ? (input.optional || !!answers.passwords[input.id]) && (!input.repeat || again[input.id] === answers.passwords[input.id]) : input.optional || !!answers.files[input.id]));

  const add = async (more: Promise<BatchFile[]>) => {
    const added = await more;
    setFiles((now) => [...now, ...added]);
  };
  const chooseFile = async (id: string, accept: string) => {
    const file = await pickAnyFile(accept);
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    setAnswers((a) => ({ ...a, files: { ...a.files, [id]: { name: file.name, bytes } } }));
  };

  if (state) {
    const { progress, running, logs } = state;
    return (
      <Dialog isOpen purpose="form" width={720} maxHeight="90vh" onOpenChange={(open) => !open && !running && onClose()}>
        <div className="modal-body organize-body">
          <DialogHeader title={action.name} />
          {running && (
            <>
              <ProgressBar label="Action progress" isIndeterminate />
              <p role="status">
                {progress ? `File ${progress.file + 1} of ${progress.files} (${progress.fileName}), step ${progress.step + 1} of ${progress.steps}: ${progress.stepLabel}` : "Start in progress"}
              </p>
            </>
          )}
          {!running && (
            <p role="status">
              Run complete: {logs.filter((l) => l.status === "done").length} of {logs.length} done.
            </p>
          )}
          <ul className="actions-log" aria-label="Log">
            {logs.map((log, i) => (
              <li key={i}>
                <strong>
                  {log.name}: {STATUS[log.status]}
                </strong>{" "}
                ({(log.milliseconds / 1000).toFixed(1)} s)
                <ul>
                  {log.done.map((line, n) => (
                    <li key={n}>{line}</li>
                  ))}
                  {log.warnings.map((line, n) => (
                    <li key={`w${n}`}>Warning: {line}</li>
                  ))}
                  {log.error && <li className="actions-error">{log.error}</li>}
                  {log.outputs.map((line, n) => (
                    <li key={`o${n}`}>Saved: {line}</li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
          <div className="modal-buttons">
            {running ? (
              <Button label="Stop" onClick={onStop} />
            ) : (
              <>
                <span className="push-right">
                  <Button label="Save log as text" onClick={() => onSaveLog("txt")} />
                </span>
                <Button label="Save log as CSV" onClick={() => onSaveLog("csv")} />
                <Button variant="primary" label="Close" onClick={onClose} />
              </>
            )}
          </div>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog isOpen purpose="form" width={720} maxHeight="90vh" onOpenChange={(open) => !open && onClose()}>
      <form
        className="modal-body organize-body"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) onStart({ on, files, output, answers });
        }}
      >
        <DialogHeader title={`Run: ${action.name}`} />
        <ol>
          {action.steps.map((step, i) => (
            <li key={i}>
              {stepKind(step.type)?.label}: {stepKind(step.type)?.summary(step.settings)}
            </li>
          ))}
        </ol>
        <RadioList label="Run on" value={on} onChange={(v) => setOn(v as "open" | "files")}>
          <RadioListItem value="open" label={openName ? `The open document (${openName})` : "The open document (no document is open)"} isDisabled={!openName} />
          <RadioListItem value="files" label="Files or a folder" />
        </RadioList>
        {on === "files" && (
          <>
            <div className="actions-buttons">
              <Button label="Add files…" onClick={() => void add(pickBatchFiles())} />
              <Button label="Add a folder…" onClick={() => void add(pickBatchFolder().then((folder) => folder?.files ?? []))} />
              {files.length > 0 && <Button label="Clear" onClick={() => setFiles([])} />}
            </div>
            <p role="status">{files.length === 1 ? "1 file" : `${files.length} files`}</p>
            <ul className="actions-files">
              {files.map((file, i) => (
                <li key={i}>{file.name}</li>
              ))}
            </ul>
            <OutputFields output={output} onChange={setOutput} />
            {output.to === "same" && files.some((f) => !f.over) && <p>The program cannot replace some of these files. It will download their results.</p>}
            {output.to === "beside" && files.some((f) => !f.beside) && <p>The program cannot save a new file next to some of these files. It will download their results.</p>}
          </>
        )}
        {on === "open" && (
          <p>The action changes the open document. You can undo the changes. Save the document to keep them. The program saves the files that the steps create as separate files.</p>
        )}
        {inputs.map((input) =>
          input.kind === "password" ? (
            <div key={input.id} className="actions-fields">
              <TextInput
                type="password"
                label={input.label}
                description="The program uses it for this run only."
                autoComplete="new-password"
                value={answers.passwords[input.id] ?? ""}
                onChange={(value) => setAnswers((a) => ({ ...a, passwords: { ...a.passwords, [input.id]: value } }))}
              />
              {input.repeat && (
                <TextInput
                  type="password"
                  label={`${input.label}, again`}
                  autoComplete="new-password"
                  value={again[input.id] ?? ""}
                  onChange={(value) => setAgain((a) => ({ ...a, [input.id]: value }))}
                  status={again[input.id] && again[input.id] !== answers.passwords[input.id] ? { type: "error", message: "The passwords do not match." } : undefined}
                />
              )}
            </div>
          ) : (
            <div key={input.id}>
              <p>
                {input.label}: {answers.files[input.id]?.name ?? "no file selected"}
              </p>
              <Button label={`Select: ${input.label}…`} size="sm" onClick={() => void chooseFile(input.id, input.accept ?? "")} />
            </div>
          ),
        )}
        <div className="modal-buttons">
          <Button type="submit" variant="primary" label="Start" isDisabled={!ready} />
          <Button label="Cancel" onClick={onClose} />
        </div>
      </form>
    </Dialog>
  );
}
