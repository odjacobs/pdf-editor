import { useState } from "react";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { NewIdentity } from "../../engine/protect-types";
import { Frame } from "../organize/fields";
import { identityErrors, newIdentity, passwordHint, type IdentityForm } from "./sign";
import "./sign.css";

export interface NewIdentityDialogProps {
  open: boolean;
  /** The caller then asks where to save the .pfx file. */
  onCreate: (identity: NewIdentity, password: string) => void;
  busy?: boolean;
  error?: string | null;
  onClose: () => void;
}

const COUNTRIES = [
  ["AU", "Australia"],
  ["BR", "Brazil"],
  ["CA", "Canada"],
  ["CN", "China"],
  ["FR", "France"],
  ["DE", "Germany"],
  ["IN", "India"],
  ["IE", "Ireland"],
  ["IT", "Italy"],
  ["JP", "Japan"],
  ["MX", "Mexico"],
  ["NL", "Netherlands"],
  ["ES", "Spain"],
  ["GB", "United Kingdom"],
  ["US", "United States"],
];
const NONE = "none";
const OTHER = "other";

/** Make a self-signed digital ID. */
export function NewIdentityDialog(props: NewIdentityDialogProps) {
  return props.open ? <Create {...props} /> : null;
}

function Create({ onCreate, busy, error, onClose }: NewIdentityDialogProps) {
  const [form, setForm] = useState<IdentityForm>({
    name: "",
    organization: "",
    unit: "",
    email: "",
    country: "",
    years: 3,
    key: "rsa-2048",
    password: "",
    confirm: "",
  });
  const [otherCountry, setOtherCountry] = useState(false);
  const [shown, setShown] = useState(false);
  const set = (patch: Partial<IdentityForm>) => setForm((f) => ({ ...f, ...patch }));
  const errors = identityErrors(form);
  const problem = Object.values(errors)[0];
  // Nothing is called wrong before something has been typed there.
  const status = (field: keyof typeof errors) =>
    errors[field] && form[field] ? { type: "error" as const, message: errors[field]! } : undefined;
  const type = shown ? "text" : "password";

  return (
    <Frame
      title="Create a digital ID"
      width={560}
      action={busy ? "Creation in progress" : "Create…"}
      valid={!busy && !problem}
      onSubmit={() => onCreate(newIdentity(form), form.password)}
      onCancel={onClose}
    >
      <div className="sign-scroll">
        <p>
          This creates a self-signed ID. Only you confirm your name. A signature with this ID shows if the document changed.
          Other people cannot make sure of your identity if they do not trust your certificate.
        </p>
        <TextInput label="Name" isRequired value={form.name} autoComplete="off" onChange={(name) => set({ name })} status={status("name")} />
        <div className="sign-pair">
          <TextInput label="Organization" value={form.organization} onChange={(organization) => set({ organization })} status={status("organization")} />
          <TextInput label="Unit" value={form.unit} onChange={(unit) => set({ unit })} status={status("unit")} />
        </div>
        <TextInput label="Email" type="email" value={form.email} autoComplete="off" onChange={(email) => set({ email })} status={status("email")} />
        <div className="sign-pair">
          <Selector
            label="Country"
            options={[
              { value: NONE, label: "None" },
              ...COUNTRIES.map(([value, label]) => ({ value, label: `${label} (${value})` })),
              { value: OTHER, label: "Other…" },
            ]}
            value={otherCountry ? OTHER : form.country || NONE}
            onChange={(v) => {
              setOtherCountry(v === OTHER);
              set({ country: v === OTHER || v === NONE ? "" : String(v) });
            }}
          />
          {otherCountry && (
            <TextInput label="Country code (two letters)" value={form.country} autoComplete="off" onChange={(country) => set({ country })} status={status("country")} />
          )}
        </div>
        <div className="sign-pair">
          <Selector
            label="Valid for"
            options={[1, 2, 3, 5].map((n) => ({ value: String(n), label: n === 1 ? "1 year" : `${n} years` }))}
            value={String(form.years)}
            onChange={(v) => set({ years: Number(v) })}
          />
          <Selector
            label="Key"
            options={[
              { value: "rsa-2048", label: "RSA 2048 (recommended)" },
              { value: "rsa-3072", label: "RSA 3072" },
              { value: "p-256", label: "P-256 (elliptic curve)" },
            ]}
            value={form.key}
            onChange={(v) => set({ key: v as IdentityForm["key"] })}
          />
        </div>
        <TextInput
          label="Password for the file"
          type={type}
          isRequired
          description={passwordHint(form.password)}
          value={form.password}
          autoComplete="new-password"
          hasSpellCheck={false}
          onChange={(password) => set({ password })}
        />
        <TextInput
          label="Password again"
          type={type}
          isRequired
          value={form.confirm}
          autoComplete="new-password"
          hasSpellCheck={false}
          onChange={(confirm) => set({ confirm })}
          status={status("confirm")}
        />
        <CheckboxInput label="Show password" value={shown} onChange={setShown} />
        <p>Keep this password in a safe location. You cannot get it back. You cannot use the file without it.</p>
      </div>
      {error && (
        <p className="sign-failure" role="alert">
          {error}
        </p>
      )}
      {problem && (
        <p className="sign-problem" role="status">
          {problem}
        </p>
      )}
    </Frame>
  );
}
