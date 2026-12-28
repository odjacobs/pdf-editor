import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Selector } from "@astryxdesign/core/Selector";
import type { Standard, StandardOptions, StandardProblem, StandardReport } from "../../engine/types";
import { pageList, plural } from "./convert";
import "./convert.css";

export interface StandardDialogProps {
  open: boolean;
  /** What a check of the document against a standard found; null while checking. */
  report: StandardReport | null;
  onCheck: (standard: Standard) => void;
  onConvert: (options: StandardOptions) => void;
  working: boolean;
  /** After a conversion that could not be done: what stood in the way. */
  refused?: StandardProblem[];
  onClose: () => void;
}

/** Check the document against an archival or printing standard, and save a copy that meets it. */
export function StandardDialog(props: StandardDialogProps) {
  return props.open ? <Standards {...props} /> : null;
}

const STANDARDS: { value: Standard; label: string }[] = [
  { value: "PDF/A-2b", label: "PDF/A-2b: for archives (the usual selection)" },
  { value: "PDF/A-1b", label: "PDF/A-1b: for archives, the oldest and most strict" },
  { value: "PDF/A-2u", label: "PDF/A-2u: for archives, with text that is always searchable" },
  { value: "PDF/A-3b", label: "PDF/A-3b: for archives, with attachments" },
  { value: "PDF/X-1a", label: "PDF/X-1a: for a print shop, only CMYK and spot inks" },
  { value: "PDF/X-3", label: "PDF/X-3: for a print shop, color-managed" },
];
const CONDITIONS: { value: NonNullable<StandardOptions["intent"]>; label: string }[] = [
  { value: "FOGRA39", label: "Coated paper, Europe (FOGRA39)" },
  { value: "GRACoL2006", label: "Coated paper, North America, sheetfed (GRACoL 2006)" },
  { value: "SWOP2006", label: "Coated paper, North America, web (SWOP 2006)" },
  { value: "JapanColor2001", label: "Coated paper, Japan (Japan Color 2001)" },
];

function Standards({ report, onCheck, onConvert, working, refused, onClose }: StandardDialogProps) {
  const [standard, setStandard] = useState<Standard>(report?.standard ?? "PDF/A-2b");
  const [intent, setIntent] = useState<NonNullable<StandardOptions["intent"]>>("FOGRA39");
  const [bleed, setBleed] = useState("0");
  const [allowLoss, setAllowLoss] = useState(false);
  const printing = standard.startsWith("PDF/X");
  const current = report?.standard === standard ? report : null;
  const problems = refused ?? current?.problems ?? [];
  const stuck = problems.filter((p) => !p.fixable);
  const losing = problems.filter((p) => p.fixable && p.loss);
  const canConvert = !!current && !current.conforms && !stuck.length && (!losing.length || allowLoss) && !working;

  const choose = (next: Standard) => {
    setStandard(next);
    setAllowLoss(false);
    onCheck(next);
  };
  return (
    <Dialog isOpen purpose="form" width={640} maxHeight="90vh" onOpenChange={(open) => !open && !working && onClose()}>
      <div className="modal-body organize-body">
        <DialogHeader title="PDF/A and PDF/X" />
        <Selector label="Standard" options={STANDARDS} value={standard} onChange={(value) => choose(value as Standard)} />
        {printing && (
          <div className="convert-columns">
            <Selector label="Print condition" description="If you are not sure, ask the print shop." options={CONDITIONS} value={intent} onChange={(value) => setIntent(value as typeof intent)} />
            <Selector
              label="Bleed"
              description="The distance that ink continues past the cut edge. It applies to pages that do not give a cut edge."
              options={[
                { value: "0", label: "None: cut at the page edge" },
                { value: "8.504", label: "3 mm" },
                { value: "9", label: "⅛ inch" },
              ]}
              value={bleed}
              onChange={setBleed}
            />
          </div>
        )}
        {working || !current ? (
          <ProgressBar label={working ? "Conversion in progress" : "Check in progress"} isIndeterminate />
        ) : current.conforms ? (
          <p role="status">The program found no problems for {standard}. The file says that it is {current.claimed}.</p>
        ) : (
          <>
            <p role="status">
              {stuck.length
                ? `The program cannot convert this document to ${standard}. It cannot correct ${plural(stuck.length, "problem")}.`
                : `This document is not ${standard} now${current.claimed ? `, but it says that it is ${current.claimed}` : ""}. The program can correct all the findings in a copy.`}
            </p>
            <ul className="convert-problems" aria-label="Findings">
              {problems.map((problem, i) => (
                <li key={i} className={!problem.fixable ? "stuck" : problem.loss ? "loss" : undefined}>
                  {problem.message}
                  {problem.pages?.length ? ` (${pageList(problem.pages)}${problem.count > problem.pages.length ? " and more" : ""})` : ""}
                  <small>{!problem.fixable ? "The program cannot correct this" : problem.loss ? `The conversion corrects this. ${problem.loss}.` : "The conversion corrects this"}</small>
                </li>
              ))}
            </ul>
            {losing.length > 0 && !stuck.length && <CheckboxInput label="Convert with these losses" description="The copy loses the data that the marked findings give. The open document does not change." value={allowLoss} onChange={setAllowLoss} />}
          </>
        )}
        <p className="convert-note">The check examines the most common problems: fonts, color, transparency, scripts, attachments and comments. It is not a full validation. For example, it does not find a character width that is different in the font and in the file. If a standard is mandatory, examine the result with the validator of the recipient.</p>
        <div className="modal-buttons">
          <Button variant="primary" label="Convert and save as…" isDisabled={!canConvert} onClick={() => onConvert({ standard, allowLoss, ...(printing ? { intent, bleed: Number(bleed) } : {}) })} />
          <Button label="Close" isDisabled={working} onClick={onClose} />
        </div>
      </div>
    </Dialog>
  );
}
