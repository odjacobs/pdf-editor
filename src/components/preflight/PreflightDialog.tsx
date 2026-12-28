import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Selector } from "@astryxdesign/core/Selector";
import { BUILT_IN, CHECKS, NOT_CHECKED, checkInfo, singleCheck } from "../../engine/preflight-profiles";
import type { CheckId, PreflightProfile } from "../../engine/preflight-types";
import { isBuiltIn } from "./store";
import "./preflight.css";

export interface PreflightDialogProps {
  own: PreflightProfile[];
  /** The profile chosen last, by name. */
  chosen: string;
  onChoose: (name: string) => void;
  onAnalyze: (profile: PreflightProfile, andFix: boolean) => void;
  onNew: () => void;
  onCopy: (profile: PreflightProfile) => void;
  onEdit: (profile: PreflightProfile) => void;
  onDelete: (profile: PreflightProfile) => void;
  onImport: () => void;
  onExport: (profile: PreflightProfile) => void;
  /** Pages done of those to be looked through, while analyzing. */
  progress: { done: number; total: number } | null;
  onStop: () => void;
  onClose: () => void;
}

/** Choose what to check the document against, look after one's own profiles, and analyze. */
export function PreflightDialog(props: PreflightDialogProps) {
  const [mode, setMode] = useState<"profile" | "single">("profile");
  const [check, setCheck] = useState<CheckId>("font-not-embedded");
  const [limit, setLimit] = useState("");
  const all = [...BUILT_IN, ...props.own];
  const profile = all.find((p) => p.name === props.chosen) ?? all[0];
  const info = checkInfo(check);
  const number = limit === "" ? info.limit?.initial : Number(limit);
  const badLimit = !!info.limit && !(number! >= info.limit.min && number! <= info.limit.max);
  const picked = () => (mode === "profile" ? profile : singleCheck(check, number));
  const busy = !!props.progress;

  return (
    <Dialog isOpen purpose="form" width={620} maxHeight="90vh" onOpenChange={(open) => !open && !busy && props.onClose()}>
      <div className="modal-body organize-body">
        <DialogHeader title="Preflight" />
        <Selector
          label="Look for"
          options={[
            { value: "profile", label: "Everything in a profile" },
            { value: "single", label: "One thing" },
          ]}
          value={mode}
          onChange={(v) => setMode(v as typeof mode)}
        />
        {mode === "profile" ? (
          <>
            <Selector label="Profile" options={all.map((p) => ({ value: p.name, label: isBuiltIn(p.name) ? p.name : `${p.name} (yours)` }))} value={profile.name} onChange={(v) => props.onChoose(String(v))} />
            {profile.description && <p className="preflight-note">{profile.description}</p>}
            <div className="preflight-buttons" role="group" aria-label="Profiles">
              <Button size="sm" label="New profile" onClick={props.onNew} />
              <Button size="sm" label="Copy profile" onClick={() => props.onCopy(profile)} />
              <Button size="sm" label="Edit profile" isDisabled={isBuiltIn(profile.name)} onClick={() => props.onEdit(profile)} />
              <Button size="sm" label="Delete profile" isDisabled={isBuiltIn(profile.name)} onClick={() => props.onDelete(profile)} />
              <Button size="sm" label="Import profile" onClick={props.onImport} />
              <Button size="sm" label="Export profile" onClick={() => props.onExport(profile)} />
            </div>
          </>
        ) : (
          <>
            <Selector
              label="Check"
              options={CHECKS.map((c) => ({ value: c.id, label: c.title }))}
              value={check}
              onChange={(v) => {
                setCheck(v as CheckId);
                setLimit("");
              }}
            />
            {info.limit && (
              <label className="preflight-limit">
                {info.limit.label}
                <input type="number" step="any" min={info.limit.min} max={info.limit.max} value={limit === "" ? info.limit.initial : limit} onChange={(e) => setLimit(e.target.value)} />
              </label>
            )}
          </>
        )}
        <p className="preflight-note">{NOT_CHECKED}</p>
        {props.progress && <ProgressBar label={`Analyzing page ${props.progress.done} of ${props.progress.total}`} value={props.progress.done} max={Math.max(1, props.progress.total)} />}
        <div className="modal-buttons">
          {busy ? (
            <Button label="Stop" onClick={props.onStop} />
          ) : (
            <>
              <Button variant="primary" label="Analyze" isDisabled={badLimit} onClick={() => props.onAnalyze(picked(), false)} />
              <Button label="Analyze and fix" tooltip="Puts fonts in the file, thickens hairlines and sets page boxes where the profile finds them wanting, then analyzes again" isDisabled={badLimit} onClick={() => props.onAnalyze(picked(), true)} />
              <Button label="Close" onClick={props.onClose} />
            </>
          )}
        </div>
      </div>
    </Dialog>
  );
}
