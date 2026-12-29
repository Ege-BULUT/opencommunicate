/* What a file looks like inside, for the preview and for its thumbnail. Loaded only when a chat shows a file; the
   readers for PDF, Office files and drawings load on their first use.
   A received file is not trusted. Documents become HTML that is shown in a frame without scripts and without network
   (DocFrame in files.tsx); a web page someone sent runs in a frame of an origin of its own, so it can't reach the chat,
   its keys or the phone (PageFrame). Thumbnails are drawn through an SVG image, where nothing runs or loads. */
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { S } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { extOf, previewKind } from "./media.ts";
import { TABLE_CSS, csvHtml, docxHtml, esc, pptxHtml, xlsxHtml, zipHtml } from "./office.ts";
import type { FileRef } from "../../core/src/index.ts";

export type Look =
  | { as: "picture"; url: string } // a drawing: zoomed and moved like a photo
  | { as: "doc"; html: string; width?: number } // a document made into HTML; width: as wide as it was made for
  | { as: "page"; html: string } // a web page, as it was sent
  | { as: "pdf"; pdf: PDFDocumentProxy };
export type Open = Look & { done?: () => void };

function textOf(data: Uint8Array): string {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder("utf-16le").decode(data);
  try { return new TextDecoder("utf-8", { fatal: true }).decode(data); }
  catch {
    if (data.subarray(0, 8000).includes(0)) throw new Error(S.noPreview); // not text at all
    const said = new TextDecoder("latin1").decode(data.subarray(0, 2048)).match(/charset=["']?([\w-]+)/i)?.[1];
    try { return new TextDecoder(said ?? "windows-1254").decode(data); } catch { return new TextDecoder("windows-1254").decode(data); }
  }
}
const kb = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

// ---------- documents as HTML ----------
const NOTHING_LOADS = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data: blob:">`;
const LIGHT = "--paper:#fff;--ink:#16202b;--soft:#6a7280;--head:#f1f3f5;--line:#dfe3e8;color-scheme:light";
const DARK = "--paper:#0f1720;--ink:#e8edf2;--soft:#8b98a7;--head:#1d2a37;--line:#273645;color-scheme:dark";
const doc = (css: string, body: string, dark = false) => `<!doctype html><html><head><meta charset="utf-8">${NOTHING_LOADS}<style>:root{${dark ? DARK : LIGHT}}html{background:var(--paper)}${css}</style></head><body>${body}</body></html>`;
const PROSE = `body{margin:0 auto;max-width:760px;padding:20px 18px 40px;font:16px/1.6 system-ui,sans-serif;background:var(--paper);color:var(--ink);overflow-wrap:break-word}
h3{font-size:1.55em;margin:1em 0 .4em}h4{font-size:1.3em;margin:1em 0 .4em}h5{font-size:1.12em;margin:1em 0 .4em}h6{font-size:1em;margin:1em 0 .4em}h3:first-child{margin-top:0}
a{color:inherit}pre,code{font:13px/1.5 ui-monospace,Menlo,Consolas,monospace;background:var(--head);border-radius:6px}code{padding:1px 5px}pre{padding:10px 12px;overflow-x:auto}pre code{padding:0}
blockquote{margin:0;padding-left:14px;border-left:3px solid var(--line);color:var(--soft)}table{border-collapse:collapse}th,td{border:1px solid var(--line);padding:5px 9px}.scroll-x{overflow-x:auto}.tasks{list-style:none;padding-left:4px}hr{border:0;border-top:1px solid var(--line)}`;
const PLAIN = `body{margin:0;padding:14px 16px;background:var(--paper);color:var(--ink)}pre{margin:0;font:13px/1.55 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;tab-size:4}.more{font:13px system-ui;color:var(--soft)}`;
const LIST = `body{margin:0;padding:14px 16px;font:14px/1.4 system-ui,sans-serif;background:var(--paper);color:var(--ink)}p{margin:0 0 8px;color:var(--soft)}ul{list-style:none;margin:0;padding:0}li{display:flex;gap:12px;justify-content:space-between;padding:7px 0;border-top:1px solid var(--line)}span{overflow-wrap:anywhere}small{color:var(--soft);white-space:nowrap}`;
const TEXT_MAX = 400_000; // characters shown of a long log

function plain(raw: string, name: string, dark: boolean): Look {
  let t = raw;
  if (extOf(name) === "json" && raw.length < 2e6 && !raw.trim().includes("\n")) try { t = JSON.stringify(JSON.parse(raw), null, 2); } catch { /* as it is */ }
  return { as: "doc", html: doc(PLAIN, `<pre>${esc(t.slice(0, TEXT_MAX))}</pre>${t.length > TEXT_MAX ? `<p class="more">${esc(S.textCut)}</p>` : ""}`, dark) };
}
function markdown(src: string, dark: boolean): Look {
  const at = document.createElement("div"), root = createRoot(at);
  flushSync(() => root.render(createElement(Markdown, { src: src.replace(/^---\n[\s\S]*?\n---\n/, "") })));
  const html = at.innerHTML;
  root.unmount();
  return { as: "doc", html: doc(PROSE, html, dark) };
}

let pdfs: Promise<typeof import("pdfjs-dist")> | null = null;
/** pdf.js with its worker. The files beside it (vite.config.ts copies them) read scanned pages and stand in for fonts a PDF leaves out. */
const pdfjs = () => (pdfs ??= Promise.all([import("pdfjs-dist/legacy/build/pdf.min.mjs"), import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?worker")]).then(([lib, w]) => { lib.GlobalWorkerOptions.workerPort = new w.default(); return lib as typeof import("pdfjs-dist"); }).catch((e) => { pdfs = null; throw e; }));

/** The file, ready to be shown. `first`: only what a thumbnail needs (the first page, slide or sheet, in light colours). */
export async function look(f: Pick<FileRef, "name">, data: Uint8Array, first = false): Promise<Open> {
  const dark = !first && document.documentElement.dataset.theme === "dark";
  const kind = previewKind(f);
  switch (kind) {
    case "page": return { as: "page", html: textOf(data) };
    case "pdf": {
      const lib = await pdfjs(), at = new URL("pdfjs/", document.baseURI).href;
      const task = lib.getDocument({ data: data.slice(), wasmUrl: at, standardFontDataUrl: at, iccUrl: at });
      const pdf = await task.promise;
      return { as: "pdf", pdf, done: () => { task.destroy(); } };
    }
    case "docx": {
      const html = await docxHtml(data);
      const width = Math.round((Number(html.match(/width:\s*([\d.]+)pt/)?.[1]) || 595) * 4 / 3);
      return { as: "doc", width: width + 24, html: doc(`body{margin:0}html,.docx-wrapper{background:${first ? "#fff" : "#d5d9de"}!important}.docx-wrapper{padding:12px!important}.docx-wrapper>section.docx{box-shadow:0 1px 4px rgb(0 0 0/.25)!important;margin-bottom:12px!important;max-width:none}`, html) };
    }
    case "xlsx": return { as: "doc", html: doc(TABLE_CSS, await xlsxHtml(data, first), dark) };
    case "csv": return { as: "doc", html: doc(TABLE_CSS, csvHtml(textOf(data)), dark) };
    case "pptx": { const p = await pptxHtml(data, first); return { as: "doc", width: 960, done: p.done, html: doc("html,body{margin:0;background:#2b2f36}section{position:relative;overflow:hidden;background:#fff;margin:0 0 10px}", p.html) }; }
    case "zip": return { as: "doc", html: doc(LIST, await zipHtml(data, kb), dark) };
    case "drawing": case "markdown": {
      const raw = textOf(data);
      // Obsidian's drawings are notes: "plan.excalidraw.md", or any note its Excalidraw plugin marked
      if (kind === "drawing" || /\.excalidraw\.md$/i.test(f.name) || /^---\n[\s\S]*?excalidraw-plugin:/.test(raw)) {
        const d = await import("./excalidraw.ts"), scene = d.sceneOf(raw);
        if (scene) { const url = URL.createObjectURL(new Blob([await d.drawingSvg(scene)], { type: "image/svg+xml" })); return { as: "picture", url, done: () => URL.revokeObjectURL(url) }; }
      }
      return kind === "markdown" ? markdown(raw.replace(/\r\n/g, "\n"), dark) : plain(raw, f.name, dark);
    }
    case "text": return plain(textOf(data), f.name, dark);
    default: throw new Error(S.noPreview);
  }
}

/** What goes ahead of a web page in its frame. Its origin is a one-off, where a browser refuses localStorage and most
 *  pages that use it stop: it gets a stand-in, kept with the file by the app. Copying falls back to the older way where
 *  such a frame may not write to the clipboard. Links to the web open outside. */
export function pageHtml(html: string, kept: string): string {
  const saved = (/^\{/.test(kept) ? kept : "{}").replace(/</g, "\\u003c");
  const run = `(()=>{const tell=(m)=>parent.postMessage({ocPage:m},"*");for(const area of ["localStorage","sessionStorage"]){const own=area==="localStorage"?${saved}:{},has=(k)=>Object.hasOwn(own,k),keep=()=>{if(area==="localStorage")tell({keep:JSON.stringify(own)})};const api={getItem:(k)=>has(k)?own[k]:null,setItem(k,v){own[k]=String(v);keep()},removeItem(k){delete own[k];keep()},clear(){for(const k of Object.keys(own))delete own[k];keep()},key:(i)=>Object.keys(own)[i]??null};try{Object.defineProperty(window,area,{configurable:true,value:new Proxy(own,{get:(t,k)=>k==="length"?Object.keys(t).length:Object.hasOwn(api,k)?api[k]:has(k)?t[k]:undefined,set:(t,k,v)=>(api.setItem(k,v),true),deleteProperty:(t,k)=>(api.removeItem(k),true)})})}catch{}}
const clip=navigator.clipboard,first=clip?.writeText.bind(clip),second=async(t)=>{const x=document.createElement("textarea");x.value=t;x.style.cssText="position:fixed;top:0;opacity:0";document.body.append(x);x.select();const ok=document.execCommand("copy");x.remove();if(!ok)throw new DOMException("Copying was refused","NotAllowedError")},writeText=(t)=>first?first(t).catch(()=>second(t)):second(t);
try{if(clip)clip.writeText=writeText;else Object.defineProperty(navigator,"clipboard",{value:{writeText}})}catch{}
addEventListener("click",(e)=>{const a=e.target.closest?.("a[href]");if(a&&!e.defaultPrevented&&/^https?:/.test(a.href)){e.preventDefault();tell({open:a.href})}});addEventListener("keydown",(e)=>{if(e.key==="Escape"&&!e.defaultPrevented)tell({close:true})})})()`;
  return `${/^\s*(<!--[\s\S]*?-->\s*)*<!doctype/i.test(html) ? "<!doctype html>" : ""}<script>${run}</script>${html}`;
}

// ---------- thumbnails ----------
const WIDE = 560, TALL = 300;
const canvas = (w: number, h: number) => { const c = Object.assign(document.createElement("canvas"), { width: w, height: h }), g = c.getContext("2d", { willReadFrequently: true })!; g.fillStyle = "#fff"; g.fillRect(0, 0, w, h); return { c, g }; };
const loaded = async (url: string) => { const img = new Image(); img.src = url; await img.decode(); return img; };

/** The top of an HTML page, laid out `width` wide, as a picture: inside an SVG image no script runs and nothing is fetched. */
async function shot(html: string, width: number, own = false, tall = TALL): Promise<HTMLCanvasElement> {
  const d = new DOMParser().parseFromString(html, "text/html");
  d.querySelectorAll("script,iframe,frame,object,embed,video,audio,link,base,template,noscript,meta[http-equiv]").forEach((e) => e.remove());
  for (const e of d.querySelectorAll("*")) for (const a of [...e.attributes]) if (!/^[a-z_][\w-]*(:[a-z_][\w-]*)?$/i.test(a.name) || /^on/i.test(a.name)) e.removeAttribute(a.name); // names XML has no place for
  // an app's own object URLs don't reach inside an SVG image
  if (own) for (const img of d.querySelectorAll<HTMLImageElement>("img[src^='blob:']")) img.src = await fetch(img.src).then((r) => r.blob()).then((b) => new Promise<string>((ok) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.readAsDataURL(b); })).catch(() => "");
  const height = Math.round((width * tall) / WIDE);
  d.head.append(Object.assign(d.createElement("style"), { textContent: `html,body{min-height:${height}px}html{display:block;overflow:hidden}*{animation:none!important;transition:none!important}` }));
  const x = new XMLSerializer().serializeToString(d.documentElement).replace(/[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, "");
  if (x.length > 12e6) throw new Error("too big to draw");
  const img = await loaded(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><foreignObject x="0" y="0" width="${width}" height="${height}">${x}</foreignObject></svg>`)}`);
  const { c, g } = canvas(WIDE, tall);
  g.drawImage(img, 0, 0, WIDE, tall);
  return c;
}

/** A page of paper from where its words start: the empty margin above them would fill the whole thumbnail. */
function fromText(page: HTMLCanvasElement): HTMLCanvasElement {
  const w = page.width - 120, p = page.getContext("2d")!.getImageData(60, 0, w, page.height).data; // the sides hold the sheet's own edge
  let top = 0;
  for (let i = 0; i < p.length; i += 4) if (p[i] + p[i + 1] + p[i + 2] < 700) { top = Math.floor(i / 4 / w); break; }
  const cut = canvas(WIDE, TALL);
  cut.g.drawImage(page, 0, -Math.max(0, Math.min(top - 24, page.height - TALL)));
  return cut.c;
}

/** A sound's loudness along its length. */
async function wave(data: Uint8Array): Promise<HTMLCanvasElement> {
  const pcm = (await new OfflineAudioContext(1, 1, 8000).decodeAudioData(data.slice().buffer)).getChannelData(0); // 8 kHz is plenty for bars
  const bars = 56, step = Math.max(1, Math.floor(pcm.length / bars)), peaks = Array.from({ length: bars }, (_, i) => { let m = 0; for (let j = i * step; j < (i + 1) * step; j += 4) m = Math.max(m, Math.abs(pcm[j] ?? 0)); return m; });
  const top = Math.max(0.01, ...peaks), { c, g } = canvas(WIDE, TALL);
  g.fillStyle = "#12a26b";
  peaks.forEach((p, i) => { const h = Math.max(4, (p / top) * (TALL - 90)); g.beginPath(); g.roundRect(i * 10 + 2, (TALL - h) / 2, 6, h, 3); g.fill(); });
  return c;
}

/** One colour all over: a page that draws itself with scripts, an empty document. Not worth showing. */
function blank(c: HTMLCanvasElement): boolean {
  const p = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
  let other = 0;
  for (let i = 0; i < p.length; i += 16) if (Math.abs(p[i] - p[0]) + Math.abs(p[i + 1] - p[1]) + Math.abs(p[i + 2] - p[2]) > 24) other++;
  return other < p.length / 16 / 1000;
}

/** The file's thumbnail (its first page, sheet or slide, a drawing, a sound's wave), or null when there is nothing to show. */
export async function thumbnail(f: Pick<FileRef, "name">, data: Uint8Array, sound = false): Promise<HTMLCanvasElement | null> {
  if (sound) return data.length > 8 * 1024 * 1024 ? null : wave(data);
  const l = await look(f, data, true);
  try {
    let c: HTMLCanvasElement;
    if (l.as === "pdf") {
      const page = await l.pdf.getPage(1), at = page.getViewport({ scale: 1 }), v = page.getViewport({ scale: WIDE / at.width });
      const { c: full } = canvas(WIDE, Math.min(2000, Math.round(v.height)));
      await page.render({ canvas: full, viewport: v }).promise;
      c = fromText(full);
    } else if (l.as === "picture") {
      const img = await loaded(l.url);
      await new Promise((r) => setTimeout(r, 150)); // the drawing's own font comes a moment after the picture
      const k = Math.min(WIDE / img.naturalWidth, TALL / img.naturalHeight, 2), cut = canvas(WIDE, TALL);
      cut.g.drawImage(img, (WIDE - img.naturalWidth * k) / 2, (TALL - img.naturalHeight * k) / 2, img.naturalWidth * k, img.naturalHeight * k);
      c = cut.c;
    } else c = l.as === "page" ? await shot(l.html, 900) : previewKind(f) === "docx" ? fromText(await shot(l.html, l.width ?? 800, true, 900)) : await shot(l.html, l.width ?? 560, true);
    return blank(c) ? null : c;
  } finally { l.done?.(); }
}
