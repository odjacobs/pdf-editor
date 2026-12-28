/// Writing a PowerPoint presentation: a slide for each page.
import type { PageLayout, Paragraph, Picture, StyledRun, Table } from "./convert-types";
import { emu, hex, Package, REL_TYPE, relations, type Relation, xml, XML_HEAD } from "./office";

const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const P = "http://schemas.openxmlformats.org/presentationml/2006/main";
const NAMESPACES = `xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"`;
const KIND = "application/vnd.openxmlformats-officedocument.presentationml";

/** A slide's content: either what the page holds, or a picture of the whole page. */
export type SlideSource = { layout: PageLayout } | { width: number; height: number; picture: { format: "png" | "jpeg"; bytes: Uint8Array } };

interface Slide {
  shapes: string[];
  relations: Relation[];
  ids: number;
}

/** Text sizes in hundredths of a point. */
const size100 = (points: number) => Math.max(100, Math.round(points * 100));

function runXml(slide: Slide, run: StyledRun, scale: number): string {
  let link = "";
  if (run.link && !run.link.startsWith("#")) {
    const id = `rId${slide.relations.length + 1}`;
    slide.relations.push({ id, type: REL_TYPE.hyperlink, target: run.link, external: true });
    link = `<a:hlinkClick r:id="${id}"/>`;
  }
  const baseline = run.shift ? ` baseline="${run.shift === "super" ? 30000 : -25000}"` : "";
  const props =
    `<a:rPr lang="en-US" sz="${size100(run.size * scale)}"${run.bold ? ' b="1"' : ""}${run.italic ? ' i="1"' : ""}${baseline} dirty="0">` +
    `<a:solidFill><a:srgbClr val="${hex(run.color)}"/></a:solidFill><a:latin typeface="${xml(run.font)}"/><a:ea typeface="${xml(run.font)}"/><a:cs typeface="${xml(run.font)}"/>${link}</a:rPr>`;
  return `<a:r>${props}<a:t>${xml(run.text)}</a:t></a:r>`;
}

function paragraphXml(slide: Slide, p: Paragraph, scale: number): string {
  const align = { left: "l", center: "ctr", right: "r", justify: "just" }[p.align];
  const first = p.runs[0];
  const runs = p.marker && first ? [{ ...first, text: `${p.marker} ${first.text}` }, ...p.runs.slice(1)] : p.runs;
  const spacing = p.leading ? `<a:lnSpc><a:spcPct val="${Math.round(Math.max(0.7, Math.min(3, p.leading / 1.2)) * 100000)}"/></a:lnSpc>` : "";
  return `<a:p><a:pPr algn="${align}">${spacing}<a:buNone/></a:pPr>${runs.map((r) => runXml(slide, r, scale)).join("")}</a:p>`;
}

interface Place {
  scale: number;
  dx: number;
  dy: number;
}
const frame = (box: number[], at: Place) =>
  `<a:off x="${emu(box[0] * at.scale + at.dx)}" y="${emu(box[1] * at.scale + at.dy)}"/><a:ext cx="${emu((box[2] - box[0]) * at.scale)}" cy="${emu((box[3] - box[1]) * at.scale)}"/>`;

function textBox(slide: Slide, p: Paragraph, at: Place): string {
  const id = ++slide.ids;
  // A little room to the right, so that a font a touch wider than the page's does not wrap the last word.
  const slack = (p.runs[0]?.size ?? 10) * 0.6;
  const box = [p.box[0], p.box[1], p.box[2] + slack, p.box[3]];
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Text ${id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm>${frame(box, at)}</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
    `<p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" rtlCol="0" anchor="t"><a:noAutofit/></a:bodyPr><a:lstStyle/>${paragraphXml(slide, p, at.scale)}</p:txBody></p:sp>`
  );
}

function pictureShape(pack: Package, slide: Slide, picture: Pick<Picture, "format" | "bytes">, box: number[], at: Place): string {
  const name = pack.picture("ppt/media", picture.format, picture.bytes);
  const rel = `rId${slide.relations.length + 1}`;
  slide.relations.push({ id: rel, type: REL_TYPE.image, target: `../media/${name}` });
  const id = ++slide.ids;
  return (
    `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="Picture ${id}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>` +
    `<p:blipFill><a:blip r:embed="${rel}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
    `<p:spPr><a:xfrm>${frame(box, at)}</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
  );
}

function tableShape(slide: Slide, table: Table, at: Place): string {
  const id = ++slide.ids;
  const line = (side: string) => (table.ruled ? `<a:${side} w="6350"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:${side}>` : `<a:${side} w="0"><a:noFill/></a:${side}>`);
  const rows = table.rows.map((height, row) => {
    let cells = "";
    for (let column = 0; column < table.columns.length; column++) {
      const own = table.cells.find((c) => c.row === row && c.column === column);
      // A place covered by a cell that starts to the left or above still has an (empty) cell of its own in PowerPoint.
      const cover = own ? undefined : table.cells.find((c) => c.row <= row && c.row + c.rowSpan > row && c.column <= column && c.column + c.columnSpan > column);
      const spans =
        (own && own.columnSpan > 1 ? ` gridSpan="${own.columnSpan}"` : "") +
        (own && own.rowSpan > 1 ? ` rowSpan="${own.rowSpan}"` : "") +
        (cover && cover.column < column ? ' hMerge="1"' : "") +
        (cover && cover.row < row ? ' vMerge="1"' : "");
      const body = own?.paragraphs.length ? own.paragraphs.map((p) => paragraphXml(slide, p, at.scale)).join("") : '<a:p><a:endParaRPr lang="en-US" dirty="0"/></a:p>';
      const fill = own?.fill !== undefined ? `<a:solidFill><a:srgbClr val="${hex(own.fill)}"/></a:solidFill>` : "<a:noFill/>";
      cells +=
        `<a:tc${spans}><a:txBody><a:bodyPr/><a:lstStyle/>${body}</a:txBody>` +
        `<a:tcPr marL="${emu(3 * at.scale)}" marR="${emu(3 * at.scale)}" marT="${emu(at.scale)}" marB="${emu(at.scale)}">${line("lnL")}${line("lnR")}${line("lnT")}${line("lnB")}${fill}</a:tcPr></a:tc>`;
    }
    return `<a:tr h="${emu(height * at.scale)}">${cells}</a:tr>`;
  });
  return (
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table ${id}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm>${frame(table.box, at)}</p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">` +
    `<a:tbl><a:tblPr/><a:tblGrid>${table.columns.map((w) => `<a:gridCol w="${emu(w * at.scale)}"/>`).join("")}</a:tblGrid>${rows.join("")}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
  );
}

const GROUP = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const COLOR_MAP = 'bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"';

function themeXml(): string {
  const color = (name: string, value: string) => `<a:${name}><a:srgbClr val="${value}"/></a:${name}>`;
  const fonts = (name: string) => `<a:${name}><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:${name}>`;
  const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const line = `<a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>`;
  const effect = "<a:effectStyle><a:effectLst/></a:effectStyle>";
  return (
    `${XML_HEAD}<a:theme xmlns:a="${A}" name="Plain"><a:themeElements><a:clrScheme name="Plain">` +
    '<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>' +
    color("dk2", "44546A") + color("lt2", "E7E6E6") + color("accent1", "4472C4") + color("accent2", "ED7D31") + color("accent3", "A5A5A5") +
    color("accent4", "FFC000") + color("accent5", "5B9BD5") + color("accent6", "70AD47") + color("hlink", "0563C1") + color("folHlink", "954F72") +
    `</a:clrScheme><a:fontScheme name="Plain">${fonts("majorFont")}${fonts("minorFont")}</a:fontScheme>` +
    `<a:fmtScheme name="Plain"><a:fillStyleLst>${fill}${fill}${fill}</a:fillStyleLst><a:lnStyleLst>${line}${line}${line}</a:lnStyleLst>` +
    `<a:effectStyleLst>${effect}${effect}${effect}</a:effectStyleLst><a:bgFillStyleLst>${fill}${fill}${fill}</a:bgFillStyleLst></a:fmtScheme>` +
    "</a:themeElements></a:theme>"
  );
}

/** A presentation with a slide for each page. Slides are all the size of the first page; other pages are fitted onto them. */
export function powerPointPresentation(sources: SlideSource[]): Uint8Array {
  if (!sources.length) throw new Error("There are no pages to export.");
  const sizeOf = (s: SlideSource) => ("layout" in s ? [s.layout.width, s.layout.height] : [s.width, s.height]);
  let [width, height] = sizeOf(sources[0]);
  // PowerPoint takes slides from one inch to fifty-six inches a side.
  const fit = Math.max(72 / Math.min(width, height), 1) * Math.min(4032 / Math.max(width, height), 1);
  [width, height] = [width * fit, height * fit];
  const pack = new Package();
  sources.forEach((source, n) => {
    const [w, h] = sizeOf(source);
    const scale = Math.min(width / w, height / h);
    const at: Place = { scale, dx: (width - w * scale) / 2, dy: (height - h * scale) / 2 };
    const slide: Slide = { shapes: [], relations: [{ id: "rId1", type: REL_TYPE.slideLayout, target: "../slideLayouts/slideLayout1.xml" }], ids: 1 };
    if ("layout" in source) {
      const blocks = [...source.layout.header, ...source.layout.blocks, ...source.layout.footer];
      // Pictures first, so that text set over one stays in front of it.
      for (const block of blocks) if (block.kind === "picture") slide.shapes.push(pictureShape(pack, slide, block, block.box, at));
      for (const block of blocks) {
        if (block.kind === "paragraph") slide.shapes.push(textBox(slide, block, at));
        else if (block.kind === "table") slide.shapes.push(tableShape(slide, block, at));
      }
    } else {
      slide.shapes.push(pictureShape(pack, slide, source.picture, [0, 0, w, h], at));
    }
    pack.add(
      `ppt/slides/slide${n + 1}.xml`,
      `${XML_HEAD}<p:sld ${NAMESPACES}><p:cSld><p:spTree>${GROUP}${slide.shapes.join("")}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`,
      `${KIND}.slide+xml`,
    );
    pack.add(`ppt/slides/_rels/slide${n + 1}.xml.rels`, relations(slide.relations));
  });

  pack.add(
    "ppt/slideLayouts/slideLayout1.xml",
    `${XML_HEAD}<p:sldLayout ${NAMESPACES} type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>${GROUP}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`,
    `${KIND}.slideLayout+xml`,
  );
  pack.add("ppt/slideLayouts/_rels/slideLayout1.xml.rels", relations([{ id: "rId1", type: REL_TYPE.slideMaster, target: "../slideMasters/slideMaster1.xml" }]));
  const level = (n: number) => `<a:lvl${n}pPr marL="0" algn="l"><a:defRPr sz="1800"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/></a:defRPr></a:lvl${n}pPr>`;
  pack.add(
    "ppt/slideMasters/slideMaster1.xml",
    `${XML_HEAD}<p:sldMaster ${NAMESPACES}><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>${GROUP}</p:spTree></p:cSld>` +
      `<p:clrMap ${COLOR_MAP}/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>` +
      `<p:txStyles><p:titleStyle>${level(1)}</p:titleStyle><p:bodyStyle>${level(1)}</p:bodyStyle><p:otherStyle>${level(1)}</p:otherStyle></p:txStyles></p:sldMaster>`,
    `${KIND}.slideMaster+xml`,
  );
  pack.add(
    "ppt/slideMasters/_rels/slideMaster1.xml.rels",
    relations([
      { id: "rId1", type: REL_TYPE.slideLayout, target: "../slideLayouts/slideLayout1.xml" },
      { id: "rId2", type: REL_TYPE.theme, target: "../theme/theme1.xml" },
    ]),
  );
  pack.add("ppt/theme/theme1.xml", themeXml(), "application/vnd.openxmlformats-officedocument.theme+xml");
  const slides = sources.map((_, n) => `<p:sldId id="${256 + n}" r:id="rId${n + 2}"/>`);
  pack.add(
    "ppt/presentation.xml",
    `${XML_HEAD}<p:presentation ${NAMESPACES}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
      `<p:sldIdLst>${slides.join("")}</p:sldIdLst><p:sldSz cx="${emu(width)}" cy="${emu(height)}"/><p:notesSz cx="${emu(height)}" cy="${emu(width)}"/></p:presentation>`,
    `${KIND}.presentation.main+xml`,
  );
  pack.add(
    "ppt/_rels/presentation.xml.rels",
    relations([
      { id: "rId1", type: REL_TYPE.slideMaster, target: "slideMasters/slideMaster1.xml" },
      ...sources.map((_, n) => ({ id: `rId${n + 2}`, type: REL_TYPE.slide, target: `slides/slide${n + 1}.xml` })),
    ]),
  );
  pack.add("_rels/.rels", relations([{ id: "rId1", type: REL_TYPE.document, target: "ppt/presentation.xml" }]));
  return pack.build();
}
