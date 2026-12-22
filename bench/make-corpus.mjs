// Generates the large PDFs the benchmarks run against, into bench/corpus/.
// They are written directly, object by object, so that making a 500 MB file
// needs little memory. Usage: node bench/make-corpus.mjs [--scan-mb=500] [--only=text,scan,vector,form]
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import * as mupdf from "mupdf";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "corpus");
fs.mkdirSync(dir, { recursive: true });
const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith("--" + name + "="));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const scanMb = Number(arg("scan-mb", "500"));
const only = arg("only", "text,scan,vector,form").split(",");

/** A small repeatable random number generator, so every run makes the same files. */
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

class PdfWriter {
  constructor(file) {
    this.fd = fs.openSync(file, "w");
    this.pos = 0;
    this.offsets = [];
    this.next = 1;
    this.write("%PDF-1.7\n%\xE2\xE3\xCF\xD3\n");
  }
  write(data) {
    const buf = typeof data === "string" ? Buffer.from(data, "latin1") : data;
    fs.writeSync(this.fd, buf);
    this.pos += buf.length;
  }
  alloc() {
    return this.next++;
  }
  /** Write object `id`. With a stream, `dict` is the dictionary's entries without the brackets. */
  obj(id, dict, stream) {
    this.offsets[id] = this.pos;
    if (stream) {
      this.write(id + " 0 obj\n<<" + dict + "/Length " + stream.length + ">>\nstream\n");
      this.write(stream);
      this.write("\nendstream\nendobj\n");
    } else {
      this.write(id + " 0 obj\n" + dict + "\nendobj\n");
    }
  }
  flate(id, dict, text) {
    this.obj(id, dict + "/Filter/FlateDecode", zlib.deflateSync(Buffer.from(text, "latin1")));
  }
  end(root) {
    const xref = this.pos;
    let table = "xref\n0 " + this.next + "\n0000000000 65535 f \n";
    for (let i = 1; i < this.next; i++) table += String(this.offsets[i]).padStart(10, "0") + " 00000 n \n";
    this.write(table + "trailer\n<</Size " + this.next + "/Root " + root + " 0 R>>\nstartxref\n" + xref + "\n%%EOF\n");
    fs.closeSync(this.fd);
    return this.pos;
  }
}

const WORDS = ("the of and to in is that for it as was with be by on not he this are or his from at which but have an had they you were " +
  "their one all we can her has there been if more when will would who so no process system output value result between through " +
  "production inventory throughput constraint schedule capacity measure improve document section figure table engine render page").split(" ");

function sentence(rand, words) {
  let out = "";
  for (let i = 0; i < words; i++) out += (i ? " " : "") + WORDS[Math.floor(rand() * WORDS.length)];
  return out;
}

function makeText(file, pages) {
  const w = new PdfWriter(file);
  const catalog = w.alloc(), tree = w.alloc(), helv = w.alloc(), times = w.alloc();
  w.obj(helv, "<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>");
  w.obj(times, "<</Type/Font/Subtype/Type1/BaseFont/Times-Roman/Encoding/WinAnsiEncoding>>");
  const kids = [];
  for (let p = 0; p < pages; p++) {
    const rand = rng(p + 1);
    let c = "BT /F1 16 Tf 72 730 Td (Chapter " + (1 + Math.floor(p / 20)) + ", page " + (p + 1) + ") Tj ET\n";
    c += "BT /F2 11 Tf 72 700 Td 14 TL\n";
    for (let line = 0; line < 44; line++) {
      const text = line === 20 ? "needle" + (p + 1) + " " + sentence(rand, 10) : sentence(rand, 13);
      c += "(" + text + ") Tj T*\n";
    }
    c += "ET\n0.5 w 72 60 m 540 60 l S\nBT /F1 9 Tf 300 45 Td (" + (p + 1) + ") Tj ET\n";
    const content = w.alloc(), page = w.alloc();
    w.flate(content, "", c);
    w.obj(page, "<</Type/Page/Parent " + tree + " 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 " + helv + " 0 R/F2 " + times + " 0 R>>>>/Contents " + content + " 0 R>>");
    kids.push(page + " 0 R");
  }
  w.obj(tree, "<</Type/Pages/Count " + pages + "/Kids[" + kids.join(" ") + "]>>");
  w.obj(catalog, "<</Type/Catalog/Pages " + tree + " 0 R>>");
  return w.end(catalog);
}

/** One letter-size page at 200 dpi that compresses like a scan: paper grain with rows of dark marks. */
function scanJpeg(seed) {
  const W = 1700, H = 2200;
  const rand = rng(seed);
  const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, W, H], false);
  const px = pix.getPixels();
  for (let i = 0; i < px.length; i++) px[i] = 228 + ((rand() * 20) | 0);
  for (let y = 180; y < H - 180; y += 44) {
    let x = 160;
    while (x < W - 200) {
      const len = 20 + ((rand() * 110) | 0);
      for (let dy = 0; dy < 22; dy++) {
        for (let dx = 0; dx < len; dx++) {
          if (rand() < 0.55) px[(y + dy) * W + x + dx] = 20 + ((rand() * 60) | 0);
        }
      }
      x += len + 18;
    }
  }
  const jpeg = Buffer.from(pix.asJPEG(80));
  pix.destroy();
  return { jpeg, W, H };
}

function makeScan(file, megabytes) {
  const w = new PdfWriter(file);
  const catalog = w.alloc(), tree = w.alloc();
  const kids = [];
  const target = megabytes * 1024 * 1024;
  for (let p = 0; w.pos < target; p++) {
    const { jpeg, W, H } = scanJpeg(p + 1);
    const image = w.alloc(), content = w.alloc(), page = w.alloc();
    w.obj(image, "/Type/XObject/Subtype/Image/Width " + W + "/Height " + H + "/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode", jpeg);
    w.obj(content, "", Buffer.from("q 612 0 0 792 0 0 cm /Im0 Do Q"));
    w.obj(page, "<</Type/Page/Parent " + tree + " 0 R/MediaBox[0 0 612 792]/Resources<</XObject<</Im0 " + image + " 0 R>>>>/Contents " + content + " 0 R>>");
    kids.push(page + " 0 R");
  }
  w.obj(tree, "<</Type/Pages/Count " + kids.length + "/Kids[" + kids.join(" ") + "]>>");
  w.obj(catalog, "<</Type/Catalog/Pages " + tree + " 0 R>>");
  return w.end(catalog);
}

/** A 36 x 48 inch drawing dense with strokes, curves and fills, like a map or CAD sheet. */
function makeVector(file) {
  const W = 2592, H = 3456;
  const w = new PdfWriter(file);
  const catalog = w.alloc(), tree = w.alloc(), helv = w.alloc(), content = w.alloc(), page = w.alloc();
  const rand = rng(7);
  const n = (v) => v.toFixed(1);
  const parts = [];
  for (let i = 0; i < 15000; i++) {
    const x = rand() * W, y = rand() * H, s = 4 + rand() * 30;
    parts.push(n(0.6 + rand() * 0.4) + " " + n(0.6 + rand() * 0.4) + " " + n(0.6 + rand() * 0.4) + " rg " +
      n(x) + " " + n(y) + " m " + n(x + s) + " " + n(y + rand() * s) + " l " + n(x + rand() * s) + " " + n(y + s) + " l h f");
  }
  for (let i = 0; i < 60000; i++) {
    let x = rand() * W, y = rand() * H;
    let s = n(rand() * 0.6) + " " + n(rand() * 0.6) + " " + n(rand() * 0.6) + " RG " + n(0.2 + rand()) + " w " + n(x) + " " + n(y) + " m";
    for (let k = 0; k < 5; k++) {
      x += (rand() - 0.5) * 60;
      y += (rand() - 0.5) * 60;
      s += " " + n(x) + " " + n(y) + " l";
    }
    parts.push(s + " S");
  }
  for (let i = 0; i < 20000; i++) {
    const x = rand() * W, y = rand() * H, d = (v) => n(v + (rand() - 0.5) * 80);
    parts.push("0.2 0.3 0.6 RG 0.4 w " + n(x) + " " + n(y) + " m " + d(x) + " " + d(y) + " " + d(x) + " " + d(y) + " " + n(x + 40) + " " + n(y + 40) + " c S");
  }
  parts.push("BT /F1 6 Tf 0 g");
  for (let i = 0; i < 8000; i++) parts.push("1 0 0 1 " + n(rand() * W) + " " + n(rand() * H) + " Tm (L" + i + ") Tj");
  parts.push("ET");
  w.obj(helv, "<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>");
  w.flate(content, "", parts.join("\n"));
  w.obj(page, "<</Type/Page/Parent " + tree + " 0 R/MediaBox[0 0 " + W + " " + H + "]/Resources<</Font<</F1 " + helv + " 0 R>>>>/Contents " + content + " 0 R>>");
  w.obj(tree, "<</Type/Pages/Count 1/Kids[" + page + " 0 R]>>");
  w.obj(catalog, "<</Type/Catalog/Pages " + tree + " 0 R>>");
  return w.end(catalog);
}

function makeForm(file, pages) {
  const w = new PdfWriter(file);
  const catalog = w.alloc(), tree = w.alloc(), helv = w.alloc(), zapf = w.alloc(), on = w.alloc(), off = w.alloc();
  w.obj(helv, "<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>");
  w.obj(zapf, "<</Type/Font/Subtype/Type1/BaseFont/ZapfDingbats>>");
  w.obj(on, "/Type/XObject/Subtype/Form/BBox[0 0 12 12]/Resources<</Font<</ZaDb " + zapf + " 0 R>>>>", Buffer.from("q BT /ZaDb 10 Tf 2 2 Td (4) Tj ET Q"));
  w.obj(off, "/Type/XObject/Subtype/Form/BBox[0 0 12 12]", Buffer.from("q Q"));
  const kids = [], fields = [];
  for (let p = 0; p < pages; p++) {
    const page = w.alloc(), content = w.alloc();
    const annots = [];
    let c = "BT /F1 14 Tf 72 740 Td (Form page " + (p + 1) + ") Tj ET\n";
    for (let row = 0; row < 30; row++) {
      const y = 700 - row * 21;
      c += "BT /F1 9 Tf 72 " + (y + 4) + " Td (Field " + (row + 1) + ") Tj ET\n0.5 w 150 " + y + " 300 16 re S\n";
      const field = w.alloc();
      w.obj(field, "<</Type/Annot/Subtype/Widget/FT/Tx/T(p" + p + "_t" + row + ")/Rect[150 " + y + " 450 " + (y + 16) + "]/P " + page + " 0 R/F 4/DA(/Helv 10 Tf 0 g)>>");
      annots.push(field + " 0 R");
      if (row % 5 === 0) {
        const box = w.alloc();
        w.obj(box, "<</Type/Annot/Subtype/Widget/FT/Btn/T(p" + p + "_c" + row + ")/Rect[470 " + (y + 2) + " 482 " + (y + 14) + "]/P " + page + " 0 R/F 4/V/Off/AS/Off/MK<</BC[0 0 0]/CA(4)>>/AP<</N<</Yes " + on + " 0 R/Off " + off + " 0 R>>>>>>");
        annots.push(box + " 0 R");
        c += "470 " + (y + 2) + " 12 12 re S\n";
      }
    }
    fields.push(...annots);
    w.flate(content, "", c);
    w.obj(page, "<</Type/Page/Parent " + tree + " 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 " + helv + " 0 R>>>>/Contents " + content + " 0 R/Annots[" + annots.join(" ") + "]>>");
    kids.push(page + " 0 R");
  }
  w.obj(tree, "<</Type/Pages/Count " + pages + "/Kids[" + kids.join(" ") + "]>>");
  w.obj(catalog, "<</Type/Catalog/Pages " + tree + " 0 R/AcroForm<</Fields[" + fields.join(" ") + "]/DA(/Helv 0 Tf 0 g)/DR<</Font<</Helv " + helv + " 0 R/ZaDb " + zapf + " 0 R>>>>>>>>");
  return w.end(catalog);
}

const jobs = {
  text: ["text-5000.pdf", (f) => makeText(f, 5000)],
  scan: ["scan-" + scanMb + "mb.pdf", (f) => makeScan(f, scanMb)],
  vector: ["vector-sheet.pdf", (f) => makeVector(f)],
  form: ["form-200.pdf", (f) => makeForm(f, 200)],
};
for (const name of only) {
  const [file, make] = jobs[name];
  const started = Date.now();
  const size = make(path.join(dir, file));
  console.log(file.padEnd(20), (size / 1048576).toFixed(1).padStart(8), "MB", ((Date.now() - started) / 1000).toFixed(1) + " s");
}
