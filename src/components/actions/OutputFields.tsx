/// Where a run's results go, as the editor and the run dialog both ask it.
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { OutputRule } from "../../actions/types";

const clean = (text: string) => text.replace(/[\\/:*?"<>|]/g, "");

export function OutputFields({ output, onChange }: { output: OutputRule; onChange: (output: OutputRule) => void }) {
  return (
    <div className="actions-fields">
      <Selector
        label="Save results"
        options={[
          { value: "beside", label: "As a new file beside each file" },
          { value: "same", label: "Replace each file" },
          { value: "folder", label: "In a folder that you select at run time" },
        ]}
        value={output.to}
        onChange={(to) => onChange({ ...output, to: to as OutputRule["to"] })}
      />
      {output.to !== "same" && (
        <>
          <TextInput label="Text before the name" value={output.prefix} autoComplete="off" onChange={(prefix) => onChange({ ...output, prefix: clean(prefix) })} />
          <TextInput label="Text after the name" value={output.suffix} autoComplete="off" onChange={(suffix) => onChange({ ...output, suffix: clean(suffix) })} />
        </>
      )}
    </div>
  );
}
