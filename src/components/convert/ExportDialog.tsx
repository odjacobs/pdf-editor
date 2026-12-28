import { useState } from "react";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { Selector } from "@astryxdesign/core/Selector";
import type { ExcelExport, ImageExport, PowerPointExport, TextExport, WordExport } from "../../engine/types";
import { Frame } from "../organize/fields";
import { PageRangeField, type PageChoice } from "../organize/PageRangeField";
import { resolveRanges } from "../organize/helpers";
import { pagesOf } from "./convert";
import "./convert.css";

/** What to export as, with the settings of that kind. */
export type ExportChoice =
  | { format: "word"; options: WordExport }
  | { format: "excel"; options: ExcelExport }
  | { format: "powerpoint"; options: PowerPointExport }
  | { format: "pictures"; options: ImageExport }
  | { format: "text"; options: TextExport };

export interface ExportDialogProps {
  open: boolean;
  pageCount: number;
  /** Zero-based page being looked at. */
  current: number;
  onExport: (pages: number[], choice: ExportChoice) => void;
  onClose: () => void;
}

/** Choose what to turn the pages into: a Word, Excel or PowerPoint file, pictures, or plain text. */
export function ExportDialog(props: ExportDialogProps) {
  return props.open ? <Export {...props} /> : null;
}

const FORMATS: { value: ExportChoice["format"]; label: string; about: string }[] = [
  { value: "word", label: "Word document", about: "Text, tables and images that you can change" },
  { value: "excel", label: "Excel workbook", about: "The tables on the pages, as sheets" },
  { value: "powerpoint", label: "PowerPoint presentation", about: "A slide for each page" },
  { value: "pictures", label: "Images", about: "A PNG or JPEG file for each page" },
  { value: "text", label: "Plain text", about: "Only the text" },
];

function Export({ pageCount, current, onExport, onClose }: ExportDialogProps) {
  const [format, setFormat] = useState<ExportChoice["format"]>("word");
  const [choice, setChoice] = useState<PageChoice>({ which: "all", text: "", subset: "all" });
  const [layout, setLayout] = useState<WordExport["layout"]>("flow");
  const [pictures, setPictures] = useState(true);
  const [headers, setHeaders] = useState(true);
  const [sheets, setSheets] = useState<ExcelExport["sheets"]>("tables");
  const [typed, setTyped] = useState(true);
  const [slides, setSlides] = useState<PowerPointExport["slides"]>("editable");
  const [kind, setKind] = useState<ImageExport["format"]>("png");
  const [dpi, setDpi] = useState("150");
  const [between, setBetween] = useState<TextExport["between"]>("formFeed");

  const ranges = resolveRanges(choice, pageCount, current);
  const submit = () => {
    if ("error" in ranges) return;
    const pages = pagesOf(ranges, pageCount);
    if (format === "word") onExport(pages, { format, options: { layout, noPictures: !pictures, headers } });
    else if (format === "excel") onExport(pages, { format, options: { sheets, typed } });
    else if (format === "powerpoint") onExport(pages, { format, options: { slides, dpi: 150 } });
    else if (format === "pictures") onExport(pages, { format, options: { format: kind, dpi: Number(dpi), quality: 90 } });
    else onExport(pages, { format, options: { between } });
  };

  return (
    <Frame title="Export" width={640} action="Export…" valid={!("error" in ranges)} onSubmit={submit} onCancel={onClose}>
      <div className="convert-columns">
        <RadioList label="Export as" value={format} onChange={(value) => setFormat(value as ExportChoice["format"])}>
          {FORMATS.map(({ value, label, about }) => (
            <RadioListItem key={value} label={label} description={about} value={value} />
          ))}
        </RadioList>
        <PageRangeField value={choice} onChange={setChoice} pageCount={pageCount} current={current} />
      </div>
      <div className="convert-options">
        {format === "word" && (
          <>
            <RadioList label="Layout" value={layout} onChange={(value) => setLayout(value as WordExport["layout"])}>
              <RadioListItem label="Text that flows" description="Best for changes. Paragraphs continue from page to page." value="flow" />
              <RadioListItem label="Exact positions" description="Best for the same appearance. Each part stays at its position on the page." value="exact" />
            </RadioList>
            <CheckboxInput label="Include images" value={pictures} onChange={setPictures} />
            {layout === "flow" && <CheckboxInput label="Keep headers and footers" description="The text that repeats at the top and bottom of the pages, with automatic page numbers" value={headers} onChange={setHeaders} />}
          </>
        )}
        {format === "excel" && (
          <>
            <RadioList label="Sheets" value={sheets} onChange={(value) => setSheets(value as ExcelExport["sheets"])}>
              <RadioListItem label="A sheet for each table" description="Only the tables. The file does not include other text." value="tables" />
              <RadioListItem label="A sheet for each page" description="All the text of the page, with its tables in columns" value="pages" />
            </RadioList>
            <CheckboxInput label="Read numbers as numbers" description="You can then add them. Clear this check box to keep each cell exactly as written." value={typed} onChange={setTyped} />
          </>
        )}
        {format === "powerpoint" && (
          <RadioList label="Slides" value={slides} onChange={(value) => setSlides(value as PowerPointExport["slides"])}>
            <RadioListItem label="Text and images that you can change" value="editable" />
            <RadioListItem label="An image of each page" description="The slide looks exactly like the page. You cannot change its content." value="pictures" />
          </RadioList>
        )}
        {format === "pictures" && (
          <div className="convert-columns">
            <Selector
              label="Image type"
              options={[
                { value: "png", label: "PNG (exact)" },
                { value: "jpeg", label: "JPEG (smaller)" },
              ]}
              value={kind}
              onChange={(value) => setKind(value as ImageExport["format"])}
            />
            <Selector
              label="Resolution"
              options={[
                { value: "72", label: "72 pixels per inch (screen)" },
                { value: "150", label: "150 pixels per inch" },
                { value: "300", label: "300 pixels per inch (print)" },
                { value: "600", label: "600 pixels per inch" },
              ]}
              value={dpi}
              onChange={setDpi}
            />
          </div>
        )}
        {format === "text" && (
          <Selector
            label="Between pages"
            options={[
              { value: "formFeed", label: "A page break" },
              { value: "heading", label: "A line with the page number" },
              { value: "nothing", label: "Nothing" },
            ]}
            value={between}
            onChange={(value) => setBetween(value as TextExport["between"])}
          />
        )}
      </div>
    </Frame>
  );
}
