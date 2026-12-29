import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { Setting } from "../app/feature";

interface Props {
  /** The name that the user's comments show. */
  author: string;
  onAuthor: (name: string) => void;
  /** The choices that the features give. Each is on or off. */
  settings: Setting[];
  /** The unit that measurements on the page use, and the units there are. */
  unit: string;
  units: { label: string; value: string }[];
  onUnit: (unit: string) => void;
  onClose: () => void;
}

/** The choices that stay from one use of the program to the next. Nothing changes until the user presses OK. */
export function PreferencesDialog({ author, onAuthor, settings, unit, units, onUnit, onClose }: Props) {
  const [name, setName] = useState(author);
  const [values, setValues] = useState(() => settings.map((s) => s.value));

  const [measure, setMeasure] = useState(unit);
  const apply = () => {
    if (measure !== unit) onUnit(measure);
    if (name.trim() !== author) onAuthor(name);
    settings.forEach((setting, i) => values[i] !== setting.value && setting.onChange(values[i]));
    onClose();
  };

  return (
    <Dialog isOpen purpose="form" width={520} maxHeight="90vh" onOpenChange={(open) => !open && onClose()}>
      <form
        className="modal-body preferences"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          apply();
        }}
      >
        <DialogHeader title="Preferences" />
        <h3>Comments</h3>
        <TextInput
          label="Your name"
          description="Your comments show this name. Other persons can then identify your comments. The program saves the name in each file where you add comments."
          autoComplete="off"
          value={name}
          onChange={setName}
        />
        <h3>Measurements</h3>
        <RadioList label="Unit for lengths and areas" value={measure} onChange={(value) => setMeasure(String(value))}>
          {units.map((u) => (
            <RadioListItem key={u.value} label={u.label} value={u.value} />
          ))}
        </RadioList>
        {settings.map((setting, i) => (
          <div key={setting.label} className="preferences-group">
            {setting.group !== settings[i - 1]?.group && <h3>{setting.group}</h3>}
            <CheckboxInput label={setting.label} description={setting.description} value={values[i]} onChange={(on) => setValues((list) => list.map((v, at) => (at === i ? on : v)))} />
          </div>
        ))}
        <div className="modal-buttons">
          <Button type="submit" variant="primary" label="OK" />
          <Button label="Cancel" onClick={onClose} />
        </div>
      </form>
    </Dialog>
  );
}
