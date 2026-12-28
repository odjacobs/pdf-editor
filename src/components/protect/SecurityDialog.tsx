import { useId, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { Permission, SecurityInfo, SecuritySettings } from "../../engine/protect-types";
import { Frame } from "../organize/fields";
import {
  CHANGE_OPTIONS,
  formFrom,
  passwordHint,
  PRINT_OPTIONS,
  securityErrors,
  settingsFrom,
  type ChangeChoice,
  type PrintChoice,
  type SecurityForm,
} from "./protect";
import "./protect.css";

export interface SecurityDialogProps {
  open: boolean;
  info: SecurityInfo;
  labels: Record<Permission, string>;
  /** The engine's own checks; what it returns is shown and holds Apply back. */
  check?: (settings: SecuritySettings) => string[];
  /** Null removes the protection. */
  onApply: (settings: SecuritySettings | null) => void;
  /** Offered when the document opened without full rights: ask for its permissions password. */
  onUnlock?: () => void;
  onClose: () => void;
}

/** How the document is protected, and passwords and permissions to give it. */
export function SecurityDialog(props: SecurityDialogProps) {
  return props.open ? <Security {...props} /> : null;
}

function Current({ info, labels }: Pick<SecurityDialogProps, "info" | "labels">) {
  return (
    <section className="protect-current" aria-label="Protection now">
      <p>
        {info.encrypted ? `This document has ${info.method ?? "encryption"} protection.` : "This document has no protection."}{" "}
        {info.openPassword ? "A password is necessary to open it." : "No password is necessary to open it."}
      </p>
      <dl className="protect-permissions">
        {(Object.keys(labels) as Permission[]).map((permission) => (
          <div key={permission}>
            <dt>{labels[permission]}</dt>
            <dd className={info.permissions[permission] ? undefined : "protect-denied"}>
              {info.permissions[permission] ? "Yes" : "No"}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

interface PasswordsProps {
  /** What the password is, for the labels: "Password to open". */
  name: string;
  password: string;
  confirm: string;
  errors: { password?: string; confirm?: string };
  onPassword: (value: string) => void;
  onConfirm: (value: string) => void;
}

function Passwords({ name, password, confirm, errors, onPassword, onConfirm }: PasswordsProps) {
  const [shown, setShown] = useState(false);
  const type = shown ? "text" : "password";
  return (
    <div className="protect-passwords">
      <TextInput
        type={type}
        label={name}
        value={password}
        autoComplete="new-password"
        hasSpellCheck={false}
        description={passwordHint(password) || undefined}
        onChange={onPassword}
        status={errors.password ? { type: "error", message: errors.password } : undefined}
      />
      <TextInput
        type={type}
        label={`${name} (again)`}
        value={confirm}
        autoComplete="new-password"
        hasSpellCheck={false}
        onChange={onConfirm}
        status={errors.confirm ? { type: "error", message: errors.confirm } : undefined}
      />
      <Button
        label={`${shown ? "Hide" : "Show"} ${name.toLowerCase()}`}
        variant="ghost"
        size="sm"
        onClick={() => setShown(!shown)}
      />
    </div>
  );
}

function Security({ info, labels, check, onApply, onUnlock, onClose }: SecurityDialogProps) {
  const [form, setForm] = useState<SecurityForm>(() => formFrom(info));
  const nothingId = useId();

  if (!info.fullAccess) {
    return (
      <Dialog isOpen purpose="form" width={620} maxHeight="90vh" onOpenChange={(open) => !open && onClose()}>
        <div className="modal-body organize-body">
          <DialogHeader title="Protect document" />
          <Current info={info} labels={labels} />
          <p>To change or remove this protection, you must type the permissions password. The password also removes the limits.</p>
          <div className="modal-buttons">
            {onUnlock && <Button label="Type the permissions password…" onClick={onUnlock} />}
            <Button variant="primary" label="Close" onClick={onClose} />
          </div>
        </div>
      </Dialog>
    );
  }

  const change = (patch: Partial<SecurityForm>) => setForm((f) => ({ ...f, ...patch }));
  const errors = securityErrors(form);
  const ok = !Object.keys(errors).length;
  const settings = settingsFrom(form);
  const problems = ok && check ? check(settings) : [];
  const anyPassword = form.requireOpen || form.restrict;

  return (
    <Frame
      title="Protect document"
      width={620}
      action="Apply"
      valid={ok && !problems.length}
      onSubmit={() => onApply(settings)}
      onCancel={onClose}
      extra={info.encrypted && <Button label="Remove protection" onClick={() => onApply(null)} />}
    >
      <Current info={info} labels={labels} />

      <CheckboxInput
        label="Set a password to open"
        aria-describedby={errors.nothing ? nothingId : undefined}
        value={form.requireOpen}
        onChange={(requireOpen) => change({ requireOpen })}
      />
      {form.requireOpen && (
        <Passwords
          name="Password to open"
          password={form.openPassword}
          confirm={form.openConfirm}
          errors={{ password: errors.openPassword, confirm: errors.openConfirm }}
          onPassword={(openPassword) => change({ openPassword })}
          onConfirm={(openConfirm) => change({ openConfirm })}
        />
      )}

      <CheckboxInput
        label="Limit what users can do"
        aria-describedby={errors.nothing ? nothingId : undefined}
        value={form.restrict}
        onChange={(restrict) => change({ restrict })}
      />
      {form.restrict && (
        <fieldset className="protect-group">
          <legend>Limits</legend>
          <Selector
            label="Print"
            options={PRINT_OPTIONS}
            value={form.choices.printing}
            onChange={(printing) => change({ choices: { ...form.choices, printing: printing as PrintChoice } })}
          />
          <Selector
            label="Changes that users can make"
            options={CHANGE_OPTIONS}
            value={form.choices.changes}
            onChange={(changes) => change({ choices: { ...form.choices, changes: changes as ChangeChoice } })}
          />
          <CheckboxInput
            label="Let users copy text and images"
            value={form.choices.copy}
            onChange={(copy) => change({ choices: { ...form.choices, copy } })}
          />
          <CheckboxInput
            label="Let screen readers read the text"
            value={form.choices.accessibility}
            onChange={(accessibility) => change({ choices: { ...form.choices, accessibility } })}
          />
          <Passwords
            name="Permissions password"
            password={form.permissionsPassword}
            confirm={form.permissionsConfirm}
            errors={{ password: errors.permissionsPassword, confirm: errors.permissionsConfirm }}
            onPassword={(permissionsPassword) => change({ permissionsPassword })}
            onConfirm={(permissionsConfirm) => change({ permissionsConfirm })}
          />
        </fieldset>
      )}

      {anyPassword && (
        <>
          <RadioList label="Encryption" value={form.method} onChange={(m) => change({ method: m as SecurityForm["method"] })}>
            <RadioListItem value="aes-256" label="AES 256-bit" description="Recommended." />
            <RadioListItem value="aes-128" label="AES 128-bit" description="For old PDF programs." />
          </RadioList>
          <p className="protect-warning">
            If you forget a password, you cannot get it back. This dialog box does not show the current passwords. To keep
            them, type them again.
          </p>
        </>
      )}

      {errors.nothing && <p id={nothingId}>{errors.nothing}</p>}
      {problems.length > 0 && (
        <ul className="protect-problems" role="alert">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      )}
      <p>The protection starts when you save the document.</p>
    </Frame>
  );
}
