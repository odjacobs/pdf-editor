/// The kinds of audio and video file this app knows, by name and MIME type.
/// Plain functions, used by the engine and the page alike. A clip's name comes
/// from the document, so it is never trusted: only these endings are ever
/// written to disk or handed to another program. Playlists (.m3u, .asx,
/// .wpl) are left out on purpose, since they send a player elsewhere.

interface Format {
  type: string;
  content: "video" | "audio";
  /** Other names the same thing goes by. */
  also?: string[];
}

const FORMATS: Record<string, Format> = {
  mp4: { type: "video/mp4", content: "video" },
  m4v: { type: "video/x-m4v", content: "video" },
  mov: { type: "video/quicktime", content: "video" },
  webm: { type: "video/webm", content: "video" },
  ogv: { type: "video/ogg", content: "video" },
  mkv: { type: "video/x-matroska", content: "video" },
  avi: { type: "video/x-msvideo", content: "video", also: ["video/avi", "video/msvideo"] },
  wmv: { type: "video/x-ms-wmv", content: "video" },
  asf: { type: "video/x-ms-asf", content: "video" },
  mpg: { type: "video/mpeg", content: "video" },
  mpeg: { type: "video/mpeg", content: "video" },
  "3gp": { type: "video/3gpp", content: "video" },
  "3g2": { type: "video/3gpp2", content: "video" },
  flv: { type: "video/x-flv", content: "video" },
  mp3: { type: "audio/mpeg", content: "audio", also: ["audio/mp3", "audio/x-mp3"] },
  m4a: { type: "audio/mp4", content: "audio", also: ["audio/x-m4a"] },
  aac: { type: "audio/aac", content: "audio" },
  wav: { type: "audio/wav", content: "audio", also: ["audio/x-wav", "audio/wave"] },
  ogg: { type: "audio/ogg", content: "audio" },
  oga: { type: "audio/ogg", content: "audio" },
  opus: { type: "audio/ogg", content: "audio" },
  weba: { type: "audio/webm", content: "audio" },
  flac: { type: "audio/flac", content: "audio", also: ["audio/x-flac"] },
  aif: { type: "audio/aiff", content: "audio", also: ["audio/x-aiff"] },
  aiff: { type: "audio/aiff", content: "audio" },
  au: { type: "audio/basic", content: "audio" },
  wma: { type: "audio/x-ms-wma", content: "audio" },
  mid: { type: "audio/midi", content: "audio", also: ["audio/x-midi"] },
  midi: { type: "audio/midi", content: "audio" },
};

export const MEDIA_EXTENSIONS = Object.keys(FORMATS);

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

const byExtension = (ext: string): Format | null => (Object.hasOwn(FORMATS, ext) ? FORMATS[ext] : null);

/** The ending that goes with a MIME type; empty when the type is not one of these. */
function extensionFor(type: string): string {
  const t = type.split(";")[0].trim().toLowerCase();
  return MEDIA_EXTENSIONS.find((e) => FORMATS[e].type === t || FORMATS[e].also?.includes(t)) ?? "";
}

/**
 * What a file is, from the type the document states and else from its name.
 * Null when neither says it is audio or video.
 */
export function mediaFormat(name: string, type = ""): { type: string; content: "video" | "audio" } | null {
  const stated = type.split(";")[0].trim().toLowerCase();
  const format = byExtension(extensionFor(stated)) ?? byExtension(extensionOf(name));
  if (format) return { type: format.type, content: format.content };
  const content = /^(video|audio)\/[\w.+-]+$/.exec(stated)?.[1];
  return content ? { type: stated, content: content as "video" | "audio" } : null;
}

/**
 * A name to save a clip under: no folders, nothing a file system refuses, and
 * an ending that says it is audio or video. A name with any other ending gets
 * the right one after it, so that "clip.exe" can never be run as a program.
 */
export function safeClipName(name: string, type = ""): string {
  let base = name.split(/[\\/]/).pop()!.replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, "").replace(/[. ]+$/, "").trim();
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(base)) base = `_${base}`;
  const known = byExtension(extensionOf(base));
  const ext = known ? extensionOf(base) : extensionFor(type) || "bin";
  const stem = (known ? base.slice(0, base.lastIndexOf(".")) : base).slice(0, 100).replace(/^\.+/, "") || "clip";
  return `${stem}.${ext}`;
}
