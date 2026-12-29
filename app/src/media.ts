/* Pictures and attachments on this device.
   A file is fetched from GitHub once per session and kept in memory. When the person chose "Cihaza kaydet" for
   that kind of media (Settings → Medya), it is also kept in IndexedDB, so it opens again without the network;
   "GitHub'dan aktar" keeps nothing on the device. Sending adds a ~1 KB preview and the size to images and videos;
   profile photos are shrunk until they fit in 50 KB. */
import { PHOTO_MAX, type Bus, type FileRef, type Upload } from "../../core/src/index.ts";
import { S } from "./i18n.tsx";
import { fullest } from "./quota.tsx";

export type MediaKind = "image" | "video" | "audio" | "file";
export type MediaMode = "save" | "stream";
const MODES = "oc.media";

export function mediaModes(): Record<MediaKind, MediaMode> {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(MODES) ?? "{}"); } catch { /* defaults */ }
  return { image: "save", video: "stream", audio: "save", file: "save", ...saved };
}
export const setMediaMode = (kind: MediaKind, mode: MediaMode) => localStorage.setItem(MODES, JSON.stringify({ ...mediaModes(), [kind]: mode }));

const EXT: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", m4v: "video/mp4", m4a: "audio/mp4", mp3: "audio/mpeg", ogg: "audio/ogg", opus: "audio/ogg", wav: "audio/wav", weba: "audio/webm", aac: "audio/aac", flac: "audio/flac", svg: "image/svg+xml" };
export const mimeOf = (f: Pick<FileRef, "name" | "type">) => f.type || EXT[f.name.split(".").pop()?.toLowerCase() ?? ""] || "";
const DOCS: Record<string, string> = { html: "text/html", htm: "text/html", xhtml: "application/xhtml+xml", pdf: "application/pdf", svg: "image/svg+xml", txt: "text/plain", log: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json", xml: "text/xml", zip: "application/zip", apk: "application/vnd.android.package-archive", epub: "application/epub+zip", doc: "application/msword", xls: "application/vnd.ms-excel", ppt: "application/vnd.ms-powerpoint", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation" };
/** The type other apps know a file by: from its name, as the sender's browser is often unsure ("" or octet-stream).
 *  Source code and settings are text, whatever a type list makes of ".ts" (a video). "" leaves it to Android. */
export function openType(f: Pick<FileRef, "name" | "type">): string {
  const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
  return DOCS[ext] || EXT[ext] || (TEXT.has(ext) ? "text/plain" : "") || (f.type === "application/octet-stream" ? "" : f.type) || "";
}
/** Files that are plain text inside. */
export const TEXT = new Set("txt log md markdown csv tsv json jsonl xml yml yaml toml ini cfg conf env js mjs cjs ts tsx jsx css scss html htm svg py rb go rs java kt swift c h cpp hpp cs php sh bash zsh ps1 bat sql graphql vue svelte lua r pl diff patch gradle properties tex srt vtt".split(" "));
export const extOf = (name: string) => (/\.[^.\s/]{1,12}$/.test(name) ? name.split(".").pop()!.toLowerCase() : "");
export type PreviewKind = "page" | "pdf" | "docx" | "xlsx" | "pptx" | "csv" | "zip" | "drawing" | "markdown" | "text";
const KINDS: Record<string, PreviewKind> = { html: "page", htm: "page", xhtml: "page", pdf: "pdf", docx: "docx", docm: "docx", dotx: "docx", xlsx: "xlsx", xlsm: "xlsx", pptx: "pptx", pptm: "pptx", ppsx: "pptx", csv: "csv", tsv: "csv", zip: "zip", excalidraw: "drawing", md: "markdown", markdown: "markdown" };
/** How the app shows what is in a file that is no photo, video or sound (preview.ts); null: it can't. */
export function previewKind(f: Pick<FileRef, "name">): PreviewKind | null {
  const ext = extOf(f.name);
  return KINDS[ext] ?? (TEXT.has(ext) || !ext ? "text" : null);
}
export function kindOf(f: Pick<FileRef, "name" | "type">): Exclude<MediaKind, "file"> | null {
  const ext = extOf(f.name);
  if (ext !== "svg" && TEXT.has(ext)) return null; // TypeScript's .ts is a video to some browsers
  const m = mimeOf(f);
  return m.startsWith("image/") ? "image" : m.startsWith("video/") ? "video" : m.startsWith("audio/") ? "audio" : null;
}

// ---------- device store (IndexedDB: works in the phone's WebView, Electron and browsers) ----------
function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("opencommunicate", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("files");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function tx<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const req = run(db.transaction("files", mode).objectStore("files"));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
const stored = (path: string) => tx<Uint8Array | undefined>("readonly", (s) => s.get(path)).catch(() => undefined);
const store = (path: string, data: Uint8Array) => tx("readwrite", (s) => s.put(data, path)).catch(() => undefined);
export const clearStored = () => { thumbs.clear(); return tx("readwrite", (s) => s.clear()); };
export async function storedSize(): Promise<number> {
  const all = await tx<(Uint8Array | string)[]>("readonly", (s) => s.getAll()).catch(() => []);
  return all.reduce((n, d) => n + (typeof d === "string" ? d.length : d.byteLength), 0);
}

const memory = new Map<string, Promise<Uint8Array>>();

/** A file's bytes: from memory, else from the device, else from GitHub, opened if it is sealed (then kept on the
 *  device if `keep`). */
export function fetchFile(bus: Bus, file: string | Pick<FileRef, "path" | "k" | "iv">, keep: boolean): Promise<Uint8Array> {
  const ref = typeof file === "string" ? { path: file } : file, path = ref.path;
  let p = memory.get(path);
  if (!p) {
    p = (async () => {
      const local = await stored(path);
      if (local) return local;
      const data = await bus.fileOf(ref);
      if (keep) await store(path, data);
      return data;
    })();
    memory.set(path, p);
    p.catch(() => memory.delete(path));
  }
  return p;
}
/** Is the file already here (this session, or kept on the device)? Then it shows without a tap. */
export const isLocal = async (path: string) => memory.has(path) || !!(await stored(path));
/** Something this device just sent: no need to download it again. */
export function remember(path: string, data: Uint8Array, keep: boolean) {
  memory.set(path, Promise.resolve(data));
  if (keep) store(path, data);
}

// ---------- thumbnails and what a page keeps: small strings beside the files ----------
const note = (key: string) => tx<string | undefined>("readonly", (s) => s.get(key) as IDBRequest<string | undefined>).catch(() => undefined);
const write = (key: string, value: string) => tx("readwrite", (s) => s.put(value, key)).catch(() => undefined);
/** What a web page sent as a file put in its localStorage (choices ticked, a high score). */
export const kept = async (path: string) => (await note(`page:${path}`)) ?? "";
export const keepFor = (path: string, value: string) => { if (value.length <= 512 * 1024) write(`page:${path}`, value); };

const AUTO_MAX = 2 * 1024 * 1024; // a file this small is fetched for its thumbnail as its card comes into view
const thumbs = new Map<string, Promise<string | null>>();
let line: Promise<unknown> = Promise.resolve(); // one at a time: a chat can open on twenty files
/** A file's thumbnail, made on this device once and kept. null: none can be made, or the file is big and not here yet
 *  (ask again once it is), or GitHub's hourly quota is half used. */
export function thumbFor(bus: Bus, file: FileRef): Promise<string | null> {
  const had = thumbs.get(file.path);
  if (had) return had;
  const job = (async () => {
    const was = await note(`thumb:${file.path}`);
    if (was?.startsWith("data:")) return was;
    if (was === "" || was === "2") return null;
    const sound = kindOf(file) === "audio", quota = fullest(bus.quota);
    if (!sound && !previewKind(file)) return null;
    if (!(await isLocal(file.path)) && (file.size > AUTO_MAX || (quota && quota.used / quota.limit > 0.5))) { thumbs.delete(file.path); return null; }
    const turn = line.then(async () => {
      const data = await fetchFile(bus, file, mediaModes()[sound ? "audio" : "file"] === "save");
      await write(`thumb:${file.path}`, was ? "2" : "1"); // a file that brings the app down is tried twice, not at every start
      const c = await (await import("./preview.ts")).thumbnail(file, data, sound).catch(() => null);
      const t = c ? await dataUrl(await encode(c, 0.75)) : "";
      await write(`thumb:${file.path}`, t);
      return t || null;
    });
    line = turn.catch(() => {});
    return turn;
  })();
  thumbs.set(file.path, job);
  job.catch(() => thumbs.delete(file.path));
  return job;
}

const urls = new Map<string, string>();
export function objectUrl(path: string, data: Uint8Array, type: string): string {
  if (!urls.has(path)) urls.set(path, URL.createObjectURL(new Blob([data as BlobPart], { type })));
  return urls.get(path)!;
}

// ---------- previews and shrinking (canvas) ----------
function canvasFor(src: CanvasImageSource, w: number, h: number, max: number) {
  const k = Math.min(1, max / Math.max(w, h));
  const c = Object.assign(document.createElement("canvas"), { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) });
  c.getContext("2d")!.drawImage(src, 0, 0, c.width, c.height);
  return c;
}
const blobOf = (c: HTMLCanvasElement, type: string, q: number) => new Promise<Blob | null>((r) => c.toBlob(r, type, q));
/** WebP where the device can encode it (a canvas that can't hands back PNG instead), else JPEG. */
async function encode(c: HTMLCanvasElement, q: number): Promise<Blob> {
  const webp = await blobOf(c, "image/webp", q);
  return webp?.type === "image/webp" ? webp : (await blobOf(c, "image/jpeg", q))!;
}
const dataUrl = (b: Blob) => new Promise<string>((r) => { const f = new FileReader(); f.onload = () => r(String(f.result)); f.readAsDataURL(b); });

/** A frame of a video (a moment in, past a black first frame), or null if this device can't decode it. */
function videoFrame(file: File): Promise<{ v: HTMLVideoElement; done: () => void } | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = Object.assign(document.createElement("video"), { muted: true, playsInline: true, preload: "auto", src: url });
    const done = () => URL.revokeObjectURL(url);
    const fail = () => { done(); resolve(null); };
    const timer = setTimeout(fail, 5000);
    v.onerror = () => { clearTimeout(timer); fail(); };
    v.onloadedmetadata = () => { v.currentTime = Math.min(0.5, (v.duration || 1) / 3); };
    v.onseeked = () => { clearTimeout(timer); resolve({ v, done }); };
  });
}

/** A voice message recorded in the app: the file, with how long it is. */
export type VoiceFile = File & { dur: number };

/** Size and a ~1 KB preview for an image or video about to be sent, length for a voice message, a 1 to 3 KB thumbnail
 *  for a document. */
export async function describe(file: File): Promise<Pick<Upload, "type" | "w" | "h" | "thumb" | "voice" | "dur">> {
  const type = file.type || mimeOf({ name: file.name });
  if ("dur" in file) return { type, voice: true, dur: (file as VoiceFile).dur };
  try {
    if (type.startsWith("image/")) {
      const bmp = await createImageBitmap(file);
      const thumb = await dataUrl(await encode(canvasFor(bmp, bmp.width, bmp.height, 24), 0.5));
      return { type, w: bmp.width, h: bmp.height, thumb };
    }
    if (type.startsWith("video/")) {
      const f = await videoFrame(file);
      if (!f) return { type };
      const thumb = await dataUrl(await encode(canvasFor(f.v, f.v.videoWidth, f.v.videoHeight, 24), 0.5));
      const out = { type, w: f.v.videoWidth, h: f.v.videoHeight, thumb };
      f.done();
      return out;
    }
    if (type.startsWith("audio/") || previewKind(file)) {
      const make = async () => (await import("./preview.ts")).thumbnail(file, new Uint8Array(await file.arrayBuffer()), type.startsWith("audio/"));
      const c = await Promise.race([make(), new Promise<null>((r) => setTimeout(r, 3000, null))]); // sending doesn't wait on a big document
      if (c) return { ...(type ? { type } : {}), thumb: await dataUrl(await encode(canvasFor(c, c.width, c.height, 128), 0.4)) };
    }
  } catch { /* sent without a preview */ }
  return type ? { type } : {};
}

/** A photo shrunk (and re-encoded) until it fits in `max` bytes, for a profile picture. */
export async function shrinkPhoto(file: File, max = PHOTO_MAX): Promise<{ data: Uint8Array; ext: string; url: string }> {
  const bmp = await createImageBitmap(file);
  for (const side of [512, 384, 256, 192, 128, 96]) {
    const c = canvasFor(bmp, bmp.width, bmp.height, side);
    for (const q of [0.85, 0.7, 0.55, 0.4]) {
      const b = await encode(c, q);
      if (b.size <= max) {
        const ext = b.type === "image/webp" ? "webp" : b.type === "image/png" ? "png" : "jpg";
        return { data: new Uint8Array(await b.arrayBuffer()), ext, url: URL.createObjectURL(b) };
      }
    }
  }
  throw new Error(S.photoTooBig);
}
