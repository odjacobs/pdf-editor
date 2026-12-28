/// Audio and video: reading each kind of clip a PDF can carry, sound objects
/// turned into WAV sample for sample, and putting clips in. The documents are
/// built here; their "video" bytes are stand-ins, since the engine never
/// decodes a clip.
import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { mediaFormat, safeClipName } from "../src/engine/media-formats";
import { soundToWav } from "../src/engine/media-wav";
import type { MediaClipInfo, MediaOptions } from "../src/engine/media-types";
import type { Rect } from "../src/engine/types";
import { mupdf, validatePdf } from "./helpers";

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Obj = ReturnType<Doc["newDictionary"]>;

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => new TextDecoder().decode(data);
const OPTIONS: MediaOptions = { volume: 0.5, repeat: 3, controls: true, autoPlay: false, fit: "contain" };

/** A document of one 200 by 300 page, with whatever `build` puts in its list of annotations. */
function make(build: (d: Doc, add: (entries: Record<string, unknown>) => Obj, page: Obj) => void, rotate: 0 | 90 = 0): Uint8Array {
  const d = new mupdf.PDFDocument();
  d.insertPage(-1, d.addPage([0, 0, 200, 300], rotate, d.newDictionary(), ""));
  const page = d.findPage(0);
  page.put("Annots", d.newArray());
  const add = (entries: Record<string, unknown>) => {
    const annot = d.addObject({ Type: d.newName("Annot"), Rect: [20, 200, 120, 260], ...entries });
    page.get("Annots").push(annot);
    return annot;
  };
  build(d, add, page);
  const out = d.saveToBuffer("compress=yes").asUint8Array().slice();
  d.destroy();
  return out;
}

const embedded = (d: Doc, name: string, type: string, data: Uint8Array) => d.addEmbeddedFile(name, type, data, new Date(), new Date(), true);
const clip = (d: Doc, file: unknown, type: string) => d.addObject({ Type: d.newName("MediaClip"), S: d.newName("MCD"), CT: d.newString(type), D: file });
const rendition = (d: Doc, media: unknown, params?: unknown) => d.addObject({ Type: d.newName("Rendition"), S: d.newName("MR"), C: media, ...(params ? { P: params } : {}) });

function open(data: Uint8Array) {
  const engine = createEngine(mupdf);
  engine.open(data);
  return engine;
}
const clipsOf = (data: Uint8Array) => open(data).mediaClips(0, 10);
const only = (clips: MediaClipInfo[]) => {
  expect(clips).toHaveLength(1);
  return clips[0];
};

describe("reading Screen annotations", () => {
  const withClip = make((d, add, page) => {
    const screen = add({ Subtype: d.newName("Screen"), T: d.newString("Tour") });
    const params = { BE: { V: 40, C: true, RC: 0, F: 1 } };
    const action = { S: d.newName("Rendition"), OP: 0, AN: screen, R: rendition(d, clip(d, embedded(d, "tour.mp4", "video/mp4", bytes("MP4 DATA")), "video/mp4"), params) };
    screen.put("A", action);
    const opening = d.newDictionary();
    opening.put("PO", action);
    screen.put("AA", opening);
    // A link that stops it.
    add({ Subtype: d.newName("Link"), Rect: [20, 150, 60, 170], A: { S: d.newName("Rendition"), OP: 1, AN: screen } });
    void page;
  });

  it("finds an embedded clip, its play settings and what stops it", () => {
    const engine = open(withClip);
    const found = only(engine.mediaClips(0, 10));
    expect(found).toMatchObject({ page: 0, annotation: "Screen", content: "video", title: "Tour", editable: true, hidden: false, bounds: [20, 40, 120, 100] });
    expect(found.options).toEqual({ volume: 0.4, repeat: 0, controls: true, autoPlay: true, fit: "cover" });
    expect(found.sources).toEqual([{ name: "tour.mp4", type: "video/mp4", content: "video", size: 8, link: null, where: "embedded" }]);
    expect(found.controls).toEqual([{ bounds: [20, 130, 60, 150], op: "stop" }]);
    const data = engine.mediaData(0, found.id, 0);
    expect([data.name, data.type, text(data.bytes)]).toEqual(["tour.mp4", "video/mp4", "MP4 DATA"]);
  });

  it("reports an address and a file beside the document without their bytes", () => {
    const data = make((d, add) => {
      for (const file of [{ FS: d.newName("URL"), F: d.newString("https://example.org/a/talk.webm") }, d.newString("media/talk.mp3")]) {
        const screen = add({ Subtype: d.newName("Screen") });
        screen.put("A", { S: d.newName("Rendition"), OP: 0, AN: screen, R: rendition(d, clip(d, file, "")) });
      }
    });
    const [web, file] = clipsOf(data);
    expect(web.sources[0]).toMatchObject({ where: "url", link: "https://example.org/a/talk.webm", type: "video/webm", size: null });
    expect(file.sources[0]).toMatchObject({ where: "file", link: "media/talk.mp3", type: "audio/mpeg" });
    expect(() => open(data).mediaData(0, web.id, 0)).toThrow("not in the document");
  });

  it("offers what a selector offers, in order, and takes a rendition from the page's open action", () => {
    const data = make((d, add, page) => {
      const screen = add({ Subtype: d.newName("Screen") });
      const selector = {
        Type: d.newName("Rendition"),
        S: d.newName("SR"),
        R: [rendition(d, clip(d, embedded(d, "a.wmv", "video/x-ms-wmv", bytes("one")), "video/x-ms-wmv")), rendition(d, clip(d, embedded(d, "a.webm", "video/webm", bytes("two")), "video/webm"))],
      };
      page.put("AA", { O: { S: d.newName("Rendition"), OP: 0, AN: screen, R: selector } });
    });
    const found = only(clipsOf(data));
    expect(found.sources.map((s) => s.name)).toEqual(["a.wmv", "a.webm"]);
    expect(found.options.autoPlay).toBe(true);
  });

  it("lists nothing for a Screen annotation with no clip", () => {
    expect(clipsOf(make((d, add) => add({ Subtype: d.newName("Screen") })))).toEqual([]);
  });
});

describe("reading RichMedia, Movie and sound actions", () => {
  const rich = (assets: (d: Doc) => [string, Obj][], instances: (d: Doc, asset: (name: string) => Obj) => unknown[], subtype = "Video") =>
    make((d, add) => {
      const files = assets(d);
      const byName = new Map(files);
      add({
        Subtype: d.newName("RichMedia"),
        RichMediaContent: {
          Assets: { Names: files.flatMap(([name, spec]) => [d.newString(name), spec]) },
          Configurations: [{ Subtype: d.newName(subtype), Instances: instances(d, (name) => byName.get(name)!) }],
        },
        RichMediaSettings: { Activation: { Condition: d.newName("PV") } },
      });
    });

  it("finds the video behind Acrobat's player", () => {
    const data = rich(
      (d) => [
        ["VideoPlayer.swf", embedded(d, "VideoPlayer.swf", "application/x-shockwave-flash", bytes("FWS"))],
        ["film.mp4", embedded(d, "film.mp4", "video/mp4", bytes("the film"))],
      ],
      (d, asset) => [{ Subtype: d.newName("Flash"), Asset: asset("VideoPlayer.swf"), Params: { FlashVars: d.newString("source=film.mp4&skin=x.swf&volume=0.60") } }],
    );
    const engine = open(data);
    const found = only(engine.mediaClips(0, 1));
    expect(found).toMatchObject({ annotation: "RichMedia", content: "video", editable: false });
    expect(found.options).toMatchObject({ volume: 0.6, controls: true, autoPlay: true });
    expect(text(engine.mediaData(0, found.id, 0).bytes)).toBe("the film");
  });

  it("reads a video asset played directly", () => {
    const data = rich(
      (d) => [["clip.mov", embedded(d, "clip.mov", "video/quicktime", bytes("mov"))]],
      (d, asset) => [{ Subtype: d.newName("Video"), Asset: asset("clip.mov") }],
    );
    expect(only(clipsOf(data)).sources[0]).toMatchObject({ name: "clip.mov", type: "video/quicktime" });
  });

  it("reports plain Flash as Flash, with nothing to play, and 3D as 3D", () => {
    const swf = (d: Doc): [string, Obj][] => [["game.swf", embedded(d, "game.swf", "application/x-shockwave-flash", bytes("FWS"))]];
    const flash = only(clipsOf(rich(swf, (d, asset) => [{ Subtype: d.newName("Flash"), Asset: asset("game.swf") }], "Flash")));
    expect(flash).toMatchObject({ content: "flash", sources: [] });
    const model = only(clipsOf(rich((d) => [["m.u3d", embedded(d, "m.u3d", "model/u3d", bytes("U3D"))]], (d, asset) => [{ Subtype: d.newName("3D"), Asset: asset("m.u3d") }], "3D")));
    expect(model).toMatchObject({ content: "3d", sources: [] });
  });

  it("reads a Movie annotation", () => {
    const data = make((d, add) => {
      add({ Subtype: d.newName("Movie"), Movie: { F: embedded(d, "old.avi", "video/x-msvideo", bytes("avi")) }, A: { ShowControls: true, Volume: 0.25, Mode: d.newName("Repeat") } });
    });
    const found = only(clipsOf(data));
    expect(found).toMatchObject({ annotation: "Movie", content: "video" });
    expect(found.options).toMatchObject({ volume: 0.25, controls: true, repeat: 0 });
    expect(found.sources[0]).toMatchObject({ name: "old.avi", where: "embedded" });
  });

  it("reads a sound on an annotation and a sound action on a link", () => {
    const data = make((d, add) => {
      const sound = d.addStream(new Uint8Array([0, 128, 255]), { Type: d.newName("Sound"), R: 8000 });
      add({ Subtype: d.newName("Sound"), Sound: sound });
      add({ Subtype: d.newName("Link"), Rect: [20, 100, 60, 120], A: { S: d.newName("Sound"), Sound: sound, Volume: 0.5, Repeat: true } });
      add({ Subtype: d.newName("Link"), Rect: [20, 10, 60, 30], A: { S: d.newName("URI"), URI: d.newString("https://example.org") } });
    });
    const engine = open(data);
    const [note, link] = engine.mediaClips(0, 1);
    expect(note).toMatchObject({ annotation: "Sound", content: "audio" });
    expect(link).toMatchObject({ annotation: "SoundAction", bounds: [20, 180, 60, 200], options: { volume: 0.5, repeat: 0 } });
    expect([...engine.mediaData(0, link.id, 0).bytes.subarray(44, 47)]).toEqual([0, 128, 255]);
  });

  it("reads annotations with most of their parts missing without complaint", () => {
    const data = make((d, add) => {
      add({ Subtype: d.newName("RichMedia") });
      add({ Subtype: d.newName("RichMedia"), Rect: null, RichMediaContent: { Configurations: [null, { Instances: [null, {}] }] } });
      add({ Subtype: d.newName("Movie") });
      add({ Subtype: d.newName("Sound") });
      const screen = add({ Subtype: d.newName("Screen") });
      screen.put("A", { S: d.newName("Rendition"), OP: 0, AN: screen, R: { S: d.newName("MR") } });
    });
    const found = clipsOf(data);
    expect(found.map((c) => c.sources.length)).toEqual([0, 0, 0, 0, 0]);
  });

  it("does not count multimedia as comments", () => {
    const data = make((d, add) => add({ Subtype: d.newName("Movie"), Movie: { F: d.newString("a.mp4") } }));
    expect(open(data).comments(0, 1)).toEqual([]);
  });
});

/** The samples and format of a WAV file. */
function parseWav(wav: Uint8Array) {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  expect(text(wav.subarray(0, 4)) + text(wav.subarray(8, 16))).toBe("RIFFWAVEfmt ");
  expect(view.getUint32(4, true)).toBe(wav.length - 8);
  const bits = view.getUint16(34, true);
  const length = view.getUint32(40, true);
  const samples = Array.from({ length: length / (bits / 8) }, (_, i) => (bits === 8 ? view.getUint8(44 + i) : view.getInt16(44 + i * 2, true)));
  return { channels: view.getUint16(22, true), rate: view.getUint32(24, true), bits, samples };
}

describe("sound objects as WAV", () => {
  // Stored most significant byte first. Each case: what is stored, and the samples WAV should hold.
  const cases: [string, string, number, number[], number, number[]][] = [
    ["8-bit unsigned", "Raw", 8, [0, 127, 128, 255], 8, [0, 127, 128, 255]],
    ["8-bit signed", "Signed", 8, [0x80, 0xff, 0x00, 0x7f], 8, [0, 127, 128, 255]],
    ["16-bit unsigned", "Raw", 16, [0x00, 0x00, 0x7f, 0xff, 0x80, 0x00, 0xff, 0xff], 16, [-32768, -1, 0, 32767]],
    ["16-bit signed", "Signed", 16, [0x80, 0x00, 0xff, 0xff, 0x12, 0x34, 0x7f, 0xff], 16, [-32768, -1, 0x1234, 32767]],
    // Values from the G.711 tables.
    ["mu-law", "muLaw", 8, [0xff, 0x7f, 0x80, 0x00], 16, [0, 0, 32124, -32124]],
    ["A-law", "ALaw", 8, [0xd5, 0x55, 0xaa, 0x2a], 16, [8, -8, 32256, -32256]],
  ];
  for (const [label, encoding, bits, stored, outBits, want] of cases) {
    for (const channels of [1, 2]) {
      it(`${label}, ${channels === 1 ? "mono" : "stereo"}`, () => {
        const data = make((d, add) => {
          add({ Subtype: d.newName("Sound"), Sound: d.addStream(new Uint8Array(stored), { Type: d.newName("Sound"), R: 11025, C: channels, B: bits, E: d.newName(encoding) }) });
        });
        const engine = open(data);
        const found = only(engine.mediaClips(0, 1));
        expect(parseWav(engine.mediaData(0, found.id, 0).bytes)).toEqual({ channels, rate: 11025, bits: outBits, samples: want });
      });
    }
  }

  it("pads an odd length and refuses what it cannot decode", () => {
    expect(soundToWav({ rate: 8000, channels: 1, bits: 8, encoding: "Raw", data: new Uint8Array(3) })).toHaveLength(48);
    expect(() => soundToWav({ rate: 8000, channels: 1, bits: 4, encoding: "Raw", data: new Uint8Array(2) })).toThrow();
    expect(() => soundToWav({ rate: 0, channels: 1, bits: 8, encoding: "Raw", data: new Uint8Array(2) })).toThrow();
  });
});

describe("names and types", () => {
  it("never lets a clip be saved as a program", () => {
    expect(safeClipName("../../run.exe", "video/mp4")).toBe("run.exe.mp4");
    expect(safeClipName("C:\\x\\a.bat")).toBe("a.bat.bin");
    expect(safeClipName("a.MP4")).toBe("a.mp4");
    expect(safeClipName("con.wav")).toBe("_con.wav");
    expect(safeClipName("list.m3u", "audio/x-mpegurl")).toBe("list.m3u.bin");
    expect(safeClipName("..")).toBe("clip.bin");
  });
  it("knows a file by its stated type or its name", () => {
    expect(mediaFormat("a.bin", "audio/x-wav")).toEqual({ type: "audio/wav", content: "audio" });
    expect(mediaFormat("a.webm")).toEqual({ type: "video/webm", content: "video" });
    expect(mediaFormat("a.pdf")).toBeNull();
  });
});

// A 2 by 2 red PNG.
const poster = () => {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 2, 2], false);
  pixmap.getPixels().set([255, 0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 0]);
  const png = pixmap.asPNG().slice();
  pixmap.destroy();
  return png;
};

/** The colour drawn at a point of the page, in page space. */
function colourAt(data: Uint8Array, x: number, y: number) {
  const d = mupdf.Document.openDocument(data, "application/pdf");
  const page = d.loadPage(0);
  const pixmap = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true);
  const at = (Math.floor(y) * pixmap.getWidth() + Math.floor(x)) * 3;
  const colour = [...pixmap.getPixels().slice(at, at + 3)];
  pixmap.destroy();
  page.destroy();
  d.destroy();
  return colour;
}

describe("putting clips in", () => {
  const blank = (rotate: 0 | 90 = 0) => make(() => {}, rotate);
  const place: Rect = [30, 40, 130, 140];
  const saved = (engine: ReturnType<typeof open>) => engine.save().bytes!;

  it("adds a video as a Screen annotation that survives saving, with its poster showing", () => {
    const engine = open(blank());
    engine.insertMedia(0, place, { name: "my film.mp4", bytes: bytes("pretend film") }, OPTIONS, poster());
    const out = saved(engine);
    validatePdf(out);
    expect(colourAt(out, 80, 90)).toEqual([255, 0, 0]);
    const again = open(out);
    const found = only(again.mediaClips(0, 1));
    expect(found).toMatchObject({ annotation: "Screen", content: "video", title: "my film.mp4", bounds: place, editable: true, options: OPTIONS });
    expect(text(again.mediaData(0, found.id, 0).bytes)).toBe("pretend film");

    const d = new mupdf.PDFDocument(out);
    const screen = d.findPage(0).get("Annots", 0);
    expect(screen.get("A", "S").asName()).toBe("Rendition");
    expect(screen.get("A", "AN").asIndirect()).toBe(screen.asIndirect());
    expect(screen.get("A", "R", "C", "CT").asString()).toBe("video/mp4");
    expect(screen.get("A", "R", "C", "P", "TF").asString()).toBe("TEMPACCESS");
    d.destroy();
  });

  it("keeps the poster through a save that rewrites and renumbers the whole file", () => {
    const engine = open(blank());
    engine.insertMedia(0, place, { name: "a.webm", bytes: bytes("x") }, OPTIONS, poster());
    const out = engine.save({ optimize: true }).bytes!;
    validatePdf(out);
    expect(colourAt(out, 80, 90)).toEqual([255, 0, 0]);
  });

  it("draws a speaker for sound and stands a poster upright on a turned page", () => {
    const sound = open(blank());
    sound.insertMedia(0, place, { name: "talk.wav", bytes: soundToWav({ rate: 8000, channels: 1, bits: 8, encoding: "Raw", data: new Uint8Array(8) }) }, OPTIONS);
    const out = saved(sound);
    validatePdf(out);
    expect(colourAt(out, 40, 50)).toEqual([237, 237, 237]);
    expect(only(clipsOf(out))).toMatchObject({ content: "audio", sources: [{ name: "talk.wav", size: 52 }] });

    const turned = open(blank(90));
    turned.insertMedia(0, place, { name: "a.mp4", bytes: bytes("x") }, OPTIONS, poster());
    const sideways = saved(turned);
    validatePdf(sideways);
    expect(colourAt(sideways, 80, 90)).toEqual([255, 0, 0]);
    expect(only(clipsOf(sideways)).bounds).toEqual(place);
  });

  it("links to an address instead of embedding", () => {
    const engine = open(blank());
    engine.insertMedia(0, place, { name: "talk.mp4", url: "https://example.org/talk.mp4" }, OPTIONS);
    const out = saved(engine);
    validatePdf(out);
    expect(only(clipsOf(out)).sources[0]).toMatchObject({ where: "url", link: "https://example.org/talk.mp4" });
    expect(() => engine.insertMedia(0, place, { name: "a.mp4", url: "file:///c:/a.mp4" }, OPTIONS)).toThrow("web address");
    expect(() => engine.insertMedia(0, place, { name: "a.exe", bytes: bytes("MZ") }, OPTIONS)).toThrow("not a type");
  });

  it("changes options and poster, moves, resizes and deletes, each undone in one step", () => {
    const engine = open(blank());
    engine.insertMedia(0, place, { name: "a.mp4", bytes: bytes("x") }, OPTIONS);
    const id = () => only(engine.mediaClips(0, 1)).id;

    engine.setMediaOptions(0, id(), { volume: 1, repeat: 0, controls: false, autoPlay: true, fit: "contain" });
    expect(only(engine.mediaClips(0, 1)).options).toEqual({ volume: 1, repeat: 0, controls: false, autoPlay: true, fit: "contain" });
    engine.setMediaOptions(0, id(), OPTIONS);
    expect(only(engine.mediaClips(0, 1)).options).toEqual(OPTIONS);

    engine.setMediaPoster(0, id(), poster());
    expect(colourAt(saved(engine), 80, 90)).toEqual([255, 0, 0]);

    engine.moveAnnotation(0, id(), 10, 20);
    expect(only(engine.mediaClips(0, 1)).bounds).toEqual([40, 60, 140, 160]);
    engine.resizeAnnotation(0, id(), 0.5, 2);
    expect(only(engine.mediaClips(0, 1)).bounds).toEqual([40, 60, 90, 260]);
    const moved = saved(engine);
    validatePdf(moved);
    // The picture moved and stretched with its frame.
    expect(colourAt(moved, 65, 160)).toEqual([255, 0, 0]);

    engine.deleteAnnotation(0, id());
    expect(engine.mediaClips(0, 1)).toEqual([]);
    validatePdf(saved(engine));
    engine.undo();
    expect(only(engine.mediaClips(0, 1)).bounds).toEqual([40, 60, 90, 260]);
  });

  it("is one undo step to add", () => {
    const engine = open(blank());
    engine.insertMedia(0, place, { name: "a.mp4", bytes: bytes("x") }, { ...OPTIONS, autoPlay: true });
    const info = engine.undo();
    expect(info.canUndo).toBe(false);
    expect(engine.mediaClips(0, 1)).toEqual([]);
  });

  it("will not hand out a clip from a document that may not be copied from", () => {
    const engine = open(blank());
    engine.insertMedia(0, place, { name: "a.mp4", bytes: bytes("x") }, OPTIONS);
    const d = new mupdf.PDFDocument(saved(engine));
    // Printing only.
    const locked = d.saveToBuffer("encrypt=aes-256,owner-password=secret,permissions=4").asUint8Array().slice();
    d.destroy();
    const reader = open(locked);
    const found = only(reader.mediaClips(0, 1));
    expect(() => reader.mediaData(0, found.id, 0, true)).toThrow("You cannot copy its content");
    // Playing it in place is reading the document, which its protection allows.
    expect(reader.mediaData(0, found.id, 0).bytes.length).toBeGreaterThan(0);
  });
});
