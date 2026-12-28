import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { CHECKS, cleanProfile } from "../../engine/preflight-profiles";
import type { CheckId, PreflightProfile, Severity } from "../../engine/preflight-types";
import type { Standard } from "../../engine/types";
import "./preflight.css";

interface Props {
  profile: PreflightProfile;
  /** Names another profile already has. */
  taken: string[];
  onSave: (profile: PreflightProfile) => void;
  onCancel: () => void;
}

type Row = { on: boolean; severity: Severity; limit: string };

const STANDARDS = ["PDF/X-1a", "PDF/X-3", "PDF/A-1b", "PDF/A-2b", "PDF/A-2u", "PDF/A-3b"];

/** A profile of the user's own: which checks it makes, how serious each finding is, and their numbers. */
export function ProfileEditor({ profile, taken, onSave, onCancel }: Props) {
  const [name, setName] = useState(profile.name);
  const [description, setDescription] = useState(profile.description ?? "");
  const [standard, setStandard] = useState<string>(profile.standard ?? "none");
  const [rows, setRows] = useState<Record<string, Row>>(() =>
    Object.fromEntries(
      CHECKS.map((c) => {
        const held = profile.checks[c.id];
        return [c.id, { on: !!held, severity: held?.severity ?? "warning", limit: c.limit ? String(held?.limit ?? c.limit.initial) : "" }];
      }),
    ),
  );
  const [error, setError] = useState<string | null>(null);
  const set = (id: CheckId, patch: Partial<Row>) => setRows((r) => ({ ...r, [id]: { ...r[id], ...patch } }));

  const save = () => {
    const trimmed = name.trim();
    if (!trimmed) return setError("Give the profile a name");
    if (taken.includes(trimmed)) return setError("Another profile has that name");
    const checks = Object.fromEntries(CHECKS.filter((c) => rows[c.id].on).map((c) => [c.id, { severity: rows[c.id].severity, ...(c.limit ? { limit: Number(rows[c.id].limit) } : {}) }]));
    try {
      onSave(cleanProfile({ name: trimmed, description, checks, ...(standard === "none" ? {} : { standard: standard as Standard }) }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const groups = [...new Set(CHECKS.map((c) => c.group))];
  return (
    <Dialog isOpen purpose="form" width={720} maxHeight="90vh" onOpenChange={(open) => !open && onCancel()}>
      <div className="modal-body organize-body">
        <DialogHeader title="Edit profile" />
        <TextInput label="Name" value={name} onChange={setName} />
        <TextInput label="Description" value={description} onChange={setDescription} />
        <Selector
          label="Also hold the document to a standard"
          options={[{ value: "none", label: "None" }, ...STANDARDS.map((s) => ({ value: s, label: s }))]}
          value={standard}
          onChange={(v) => setStandard(String(v))}
        />
        <div className="preflight-checks">
          {groups.map((group) => (
            <fieldset key={group}>
              <legend>{group}</legend>
              {CHECKS.filter((c) => c.group === group).map((c) => (
                <div key={c.id} className="preflight-check">
                  <CheckboxInput label={c.title} value={rows[c.id].on} onChange={(on) => set(c.id, { on })} />
                  {c.limit ? (
                    <label className="preflight-limit">
                      {c.limit.label}
                      <input type="number" step="any" min={c.limit.min} max={c.limit.max} aria-label={`${c.title}: ${c.limit.label}`} value={rows[c.id].limit} disabled={!rows[c.id].on} onChange={(e) => set(c.id, { limit: e.target.value })} />
                    </label>
                  ) : (
                    <span />
                  )}
                  <select aria-label={`${c.title}: severity`} value={rows[c.id].severity} disabled={!rows[c.id].on} onChange={(e) => set(c.id, { severity: e.target.value as Severity })}>
                    <option value="error">Error</option>
                    <option value="warning">Warning</option>
                    <option value="info">Information</option>
                  </select>
                </div>
              ))}
            </fieldset>
          ))}
        </div>
        {error && (
          <p className="panel-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-buttons">
          <Button variant="primary" label="Save profile" onClick={save} />
          <Button label="Cancel" onClick={onCancel} />
        </div>
      </div>
    </Dialog>
  );
}
