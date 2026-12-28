/// Making or changing an action: its name, its steps in order with each
/// one's settings, and what it runs on.
import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { actionProblem, newStep } from "../../actions/actions";
import { STEPS, stepKind } from "../../actions/steps";
import type { Action, Step } from "../../actions/types";
import { Frame } from "../organize/fields";
import { OutputFields } from "./OutputFields";
import { StepFields } from "./StepFields";
import "./actions.css";

/** A step with a key of its own, so that what is typed stays with it when steps are moved. */
type Row = Step & { key: number };

export function EditorDialog({ action, onSave, onCancel }: { action: Action; onSave: (action: Action) => void; onCancel: () => void }) {
  const [draft, setDraft] = useState(action);
  const [rows, setRows] = useState<Row[]>(() => action.steps.map((step, key) => ({ ...step, key })));
  const [open, setOpen] = useState<number | null>(null);
  const [next, setNext] = useState(action.steps.length);
  const whole: Action = { ...draft, steps: rows.map(({ key: _key, ...step }) => step) };
  const problem = actionProblem(whole);
  const change = (patch: Partial<Action>) => setDraft((d) => ({ ...d, ...patch }));

  const add = (type: string) => {
    setRows([...rows, { ...newStep(type), key: next }]);
    setOpen(next);
    setNext(next + 1);
  };
  const move = (i: number, by: number) => {
    const moved = [...rows];
    moved.splice(i + by, 0, ...moved.splice(i, 1));
    setRows(moved);
  };

  return (
    <Frame title="Action" width={720} action="Save" valid={!problem} onSubmit={() => onSave(whole)} onCancel={onCancel}>
      <TextInput label="Name" value={draft.name} autoComplete="off" onChange={(name) => change({ name })} />
      <TextInput label="Description" value={draft.description} autoComplete="off" onChange={(description) => change({ description })} />

      <h3>Steps</h3>
      <ol className="actions-steps">
        {rows.map((row, i) => {
          const kind = stepKind(row.type)!;
          return (
            <li key={row.key} aria-label={kind.label}>
              <div className="actions-step">
                <div className="actions-name">
                  <strong>
                    {i + 1}. {kind.label}
                  </strong>
                  <span>{kind.summary(row.settings)}</span>
                </div>
                <div className="actions-buttons">
                  <Button size="sm" label={open === row.key ? "Done" : "Settings"} onClick={() => setOpen(open === row.key ? null : row.key)} />
                  <Button size="sm" label="Up" isDisabled={i === 0} onClick={() => move(i, -1)} />
                  <Button size="sm" label="Down" isDisabled={i === rows.length - 1} onClick={() => move(i, 1)} />
                  <Button size="sm" label="Remove" onClick={() => setRows(rows.filter((r) => r.key !== row.key))} />
                </div>
              </div>
              {open === row.key && (
                <StepFields kind={kind} settings={row.settings} onChange={(settings) => setRows(rows.map((r) => (r.key === row.key ? { ...r, settings } : r)))} />
              )}
            </li>
          );
        })}
      </ol>
      <Selector label="Add a step" placeholder="Select a step" options={STEPS.map((kind) => ({ value: kind.type, label: `${kind.group}: ${kind.label}` }))} value="" onChange={(type) => type && add(type as string)} />

      <h3>Run options</h3>
      <Selector
        label="Run on"
        options={[
          { value: "open", label: "The open document" },
          { value: "files", label: "Files that you select at run time" },
        ]}
        value={draft.input}
        onChange={(input) => change({ input: input as Action["input"] })}
      />
      <OutputFields output={draft.output} onChange={(output) => change({ output })} />
      <Selector
        label="Files with an open password"
        options={[
          { value: "ask", label: "Ask for the password once" },
          { value: "skip", label: "Skip these files" },
          { value: "stop", label: "Stop the run" },
        ]}
        value={draft.protectedFiles}
        onChange={(v) => change({ protectedFiles: v as Action["protectedFiles"] })}
      />
      <Selector
        label="When a step fails on a file"
        options={[
          { value: "continue", label: "Continue with the next file" },
          { value: "stop", label: "Stop the run" },
        ]}
        value={draft.onFailure}
        onChange={(v) => change({ onFailure: v as Action["onFailure"] })}
      />
      {problem && <p role="status">{problem}</p>}
    </Frame>
  );
}
