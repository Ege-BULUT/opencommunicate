/* Word, Excel, PowerPoint, CSV and ZIP files as HTML, for the preview (preview.ts shows it in a frame that runs no
   script and loads nothing, so what a document carries can't act). */
import JSZip from "jszip";
import SSF from "ssf";
import { S } from "./i18n.tsx";

export const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// a small file can unpack to gigabytes: nothing past this is read
const UNPACKED_MAX = 80 * 1024 * 1024;
const unpacked = (f: JSZip.JSZipObject) => (f as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0;
async function text(zip: JSZip, path: string): Promise<string> {
  const f = zip.file(path);
  if (!f) return "";
  if (unpacked(f) > UNPACKED_MAX) throw new Error(S.previewTooBig);
  return f.async("string");
}
const xml = (s: string) => new DOMParser().parseFromString(s, "application/xml");
const all = (el: Document | Element | undefined, tag: string) => [...(el?.getElementsByTagNameNS("*", tag) ?? [])];
const kid = (el: Element | undefined, tag: string) => el && [...el.children].find((c) => c.localName === tag);

// ---------- tables (Excel and CSV) ----------
const ROWS = 1000, COLS = 100;
type Cell = { t: string; css?: string; span?: [number, number] } | null | undefined;
const letters = (i: number): string => (i >= 26 ? letters(Math.floor(i / 26) - 1) : "") + String.fromCharCode(65 + (i % 26));
function table(rows: Cell[][], widths: number[] = []): string {
  const cols = Math.min(COLS, Math.max(1, ...rows.map((r) => r.length))), hidden = new Set<string>();
  rows.slice(0, ROWS).forEach((r, y) => r.forEach((c, x) => { if (c?.span) for (let j = 0; j < Math.min(c.span[0], ROWS); j++) for (let i = 0; i < Math.min(c.span[1], COLS); i++) if (i || j) hidden.add(`${y + j},${x + i}`); }));
  const line = (r: Cell[], y: number) => `<tr><th>${y + 1}</th>${Array.from({ length: cols }, (_, x) => {
    if (hidden.has(`${y},${x}`)) return "";
    const c = r[x], runs = c?.t && !c.span && !r[x + 1]?.t && !/right|center|pre-wrap/.test(c.css ?? ""); // words run on over empty neighbours, as in Excel
    return `<td${runs ? ` class="o"` : ""}${c?.span ? ` rowspan="${c.span[0]}" colspan="${c.span[1]}"` : ""}${c?.css ? ` style="${esc(c.css)}"` : ""}>${esc(c?.t)}</td>`;
  }).join("")}</tr>`;
  const size = widths.length ? `<colgroup><col style="width:38px">${Array.from({ length: cols }, (_, x) => `<col style="width:${Math.round((widths[x] ?? 9) * 7 + 5)}px">`).join("")}</colgroup>` : "";
  return `<table${widths.length ? ` class="set"` : ""}>${size}<thead><tr><th></th>${Array.from({ length: cols }, (_, x) => `<th>${letters(x)}</th>`).join("")}</tr></thead><tbody>${Array.from({ length: Math.min(rows.length, ROWS) }, (_, y) => line(rows[y] ?? [], y)).join("")}</tbody></table>${rows.length > ROWS ? `<p class="more">${esc(S.firstRows(ROWS, rows.length))}</p>` : ""}`;
}
export const TABLE_CSS = `body{margin:0;font:13px/1.35 Calibri,Carlito,system-ui,sans-serif;background:var(--paper);color:var(--ink)}
table{border-collapse:separate;border-spacing:0}table.set{table-layout:fixed;width:0}
th{position:sticky;top:0;z-index:1;background:var(--head);color:var(--soft);font-weight:400;font-size:12px;border:solid var(--line);border-width:0 1px 1px 0;padding:2px 6px;min-width:24px}
tbody th{left:0;top:auto}thead th:first-child{left:0;z-index:2}
td{border:solid var(--line);border-width:0 1px 1px 0;padding:2px 6px;white-space:pre;overflow:hidden;text-overflow:ellipsis;max-width:480px;vertical-align:bottom}
td.o{overflow:visible}.more{padding:8px 12px;color:var(--soft)}
.tab{position:absolute;opacity:0}.tabs{position:sticky;left:0;bottom:0;z-index:3;display:flex;gap:2px;overflow-x:auto;background:var(--head);border-top:1px solid var(--line);width:100vw;position:fixed}
.tabs label{padding:9px 14px;white-space:nowrap;cursor:pointer;color:var(--soft)}.sheet{display:none;padding-bottom:44px}`;

export function csvHtml(raw: string): string {
  const first = raw.slice(0, 5000).split("\n")[0], sep = ["\t", ";", ","].map((c) => [c, first.split(c).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const rows: Cell[][] = [[]];
  let at = 0, cell = "", quoted = false;
  const s = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/\n$/, "");
  for (; at < s.length; at++) {
    const c = s[at];
    if (quoted) { if (c !== '"') cell += c; else if (s[at + 1] === '"') { cell += c; at++; } else quoted = false; }
    else if (c === '"' && !cell) quoted = true;
    else if (c === sep || c === "\n") { rows.at(-1)!.push({ t: cell }); cell = ""; if (c === "\n") rows.push([]); }
    else cell += c;
  }
  rows.at(-1)!.push({ t: cell });
  return table(rows.map((r) => r.map((c) => (c && /^-?[\d.,\s]+%?$/.test(c.t) && /\d/.test(c.t) ? { ...c, css: "text-align:right" } : c))));
}

/** A workbook's sheets, one at a time behind tabs (radio buttons: no script needed). `first`: only the first sheet. */
export async function xlsxHtml(data: Uint8Array, first = false): Promise<string> {
  const zip = await JSZip.loadAsync(data);
  const book = xml(await text(zip, "xl/workbook.xml")), rels = xml(await text(zip, "xl/_rels/workbook.xml.rels"));
  const target = Object.fromEntries(all(rels, "Relationship").map((r) => [r.getAttribute("Id"), r.getAttribute("Target") ?? ""]));
  const strings = all(xml(await text(zip, "xl/sharedStrings.xml") || "<x/>"), "si").map((si) => all(si, "t").filter((t) => t.parentElement?.localName !== "rPh").map((t) => t.textContent).join(""));
  const styles = xml(await text(zip, "xl/styles.xml") || "<x/>"), theme = xml(await text(zip, "xl/theme/theme1.xml") || "<x/>");
  // theme colours count from light 1, dark 1, light 2, dark 2 (the file lists the dark ones first)
  const named = kidsOf(all(theme, "clrScheme")[0]).map((c) => c.firstElementChild?.getAttribute("lastClr") ?? c.firstElementChild?.getAttribute("val") ?? "000000");
  const palette = [named[1], named[0], named[3], named[2], ...named.slice(4)];
  const colour = (c?: Element | null): string | null => {
    if (!c) return null;
    let hex = c.getAttribute("rgb")?.slice(-6) ?? (c.hasAttribute("theme") ? palette[Number(c.getAttribute("theme"))] : null) ?? null;
    if (!hex || !/^[\da-f]{6}$/i.test(hex)) return null;
    const tint = Number(c.getAttribute("tint") ?? 0);
    if (tint) hex = [0, 2, 4].map((i) => { const v = parseInt(hex!.slice(i, i + 2), 16); return Math.round(tint < 0 ? v * (1 + tint) : v + (255 - v) * tint).toString(16).padStart(2, "0"); }).join("");
    return `#${hex}`;
  };
  const formats = Object.fromEntries(all(styles, "numFmt").map((f) => [f.getAttribute("numFmtId"), f.getAttribute("formatCode") ?? "General"]));
  const fonts = kidsOf(all(styles, "fonts")[0]), fills = kidsOf(all(styles, "fills")[0]);
  const looks = kidsOf(all(styles, "cellXfs")[0]).map((x) => {
    const font = fonts[Number(x.getAttribute("fontId") ?? 0)], fill = kid(fills[Number(x.getAttribute("fillId") ?? 0)], "patternFill"), align = kid(x, "alignment"), id = x.getAttribute("numFmtId") ?? "0";
    const css: string[] = [], ink = colour(kid(font, "color")), ground = fill?.getAttribute("patternType") === "solid" ? colour(kid(fill, "fgColor")) : null, h = align?.getAttribute("horizontal");
    if (kid(font, "b")) css.push("font-weight:700");
    if (kid(font, "i")) css.push("font-style:italic");
    if (ground) css.push(`background:${ground}`);
    // a colour is kept with the ground it was picked for: black on a sheet without one would vanish on the dark theme
    if (ground) css.push(`color:${ink ?? "#000"}`); else if (ink && !/^#(0{6}|f{6})$/i.test(ink)) css.push(`color:${ink}`);
    if (align?.getAttribute("wrapText") === "1") css.push("white-space:pre-wrap");
    if (h === "center" || h === "right" || h === "left") css.push(`text-align:${h}`);
    return { css, aligned: !!h, format: formats[id] ?? Number(id) };
  });
  const date1904 = all(book, "workbookPr")[0]?.getAttribute("date1904") === "1";
  const sheets = all(book, "sheet").filter((s) => !/hidden/i.test(s.getAttribute("state") ?? "")).slice(0, first ? 1 : 50);
  const pages = await Promise.all(sheets.map(async (sheet) => {
    const to = target[[...sheet.attributes].find((a) => a.localName === "id" && a.prefix)?.value ?? ""] ?? "";
    const doc = xml(await text(zip, to.startsWith("/") ? to.slice(1) : `xl/${to}`) || "<x/>"), rows: Cell[][] = [];
    for (const c of all(doc, "c")) {
      const [, col, row] = c.getAttribute("r")?.match(/^([A-Z]+)(\d+)$/) ?? [];
      if (!row || Number(row) > 1e6) continue;
      const x = [...col].reduce((v, l) => v * 26 + l.charCodeAt(0) - 64, 0) - 1, y = Number(row) - 1;
      if (x >= COLS) continue;
      const type = c.getAttribute("t"), v = kid(c, "v")?.textContent ?? "", look = looks[Number(c.getAttribute("s") ?? 0)] ?? { css: [], aligned: false, format: 0 };
      let t = v, side = "";
      if (type === "s") t = strings[Number(v)] ?? "";
      else if (type === "inlineStr") t = all(c, "t").map((e) => e.textContent).join("");
      else if (type === "b") { t = v === "1" ? "TRUE" : "FALSE"; side = "center"; }
      else if (v !== "" && type !== "str" && type !== "e") { try { t = SSF.format(look.format, Number(v), { date1904 }); } catch { /* as stored */ } side = "right"; }
      (rows[y] ??= [])[x] = { t, css: [...(side && !look.aligned ? [`text-align:${side}`] : []), ...look.css].join(";") };
    }
    for (let y = 0; y < rows.length; y++) rows[y] ??= [];
    for (const m of all(doc, "mergeCell")) {
      const [a, b] = (m.getAttribute("ref") ?? "").split(":").map((r) => { const [, c = "A", n = "1"] = r.match(/^([A-Z]+)(\d+)$/) ?? []; return [Number(n) - 1, [...c].reduce((v, l) => v * 26 + l.charCodeAt(0) - 64, 0) - 1]; });
      if (b && rows[a[0]] && a[1] < COLS) rows[a[0]][a[1]] = { ...(rows[a[0]][a[1]] ?? { t: "" }), span: [b[0] - a[0] + 1, b[1] - a[1] + 1] };
    }
    const widths: number[] = [], usual = Number(all(doc, "sheetFormatPr")[0]?.getAttribute("defaultColWidth") ?? 9);
    for (const c of all(doc, "col")) for (let i = Number(c.getAttribute("min")); i <= Math.min(COLS, Number(c.getAttribute("max"))); i++) widths[i - 1] = c.getAttribute("hidden") === "1" ? 0 : Number(c.getAttribute("width") ?? usual);
    for (let i = 0; i < COLS; i++) widths[i] ??= usual;
    return table(rows, widths);
  }));
  if (pages.length < 2) return pages[0] ?? "";
  return `<style>${pages.map((_, i) => `#t${i}:checked~#s${i}{display:block}#t${i}:checked~.tabs label[for=t${i}]{background:var(--paper);color:var(--ink);font-weight:600}`).join("")}</style>${pages.map((_, i) => `<input class="tab" type="radio" name="t" id="t${i}"${i ? "" : " checked"}>`).join("")}${pages.map((p, i) => `<div class="sheet" id="s${i}">${p}</div>`).join("")}<div class="tabs">${sheets.map((s, i) => `<label for="t${i}">${esc(s.getAttribute("name"))}</label>`).join("")}</div>`;
}
function kidsOf(el?: Element): Element[] { return el ? [...el.children] : []; }

// ---------- Word ----------
export async function docxHtml(data: Uint8Array): Promise<string> {
  const { parseAsync, renderDocument } = await import("docx-preview");
  if (Object.values((await JSZip.loadAsync(data)).files).reduce((n, f) => n + unpacked(f), 0) > 2 * UNPACKED_MAX) throw new Error(S.previewTooBig);
  // pictures inside the HTML itself; embedded HTML (altChunk) stays out
  const how = { useBase64URL: true, renderAltChunks: false, ignoreLastRenderedPageBreak: false };
  const d = await parseAsync(data, how);
  // it trips over an equation whose brackets are the plain ones: they come without properties
  const mend = (e?: { type?: string; props?: object; children?: [] }) => { if (e?.type?.startsWith("mml")) e.props ??= {}; e?.children?.forEach(mend); };
  mend(d.documentPart?.body);
  const out = document.createElement("div");
  out.append(...await renderDocument(d, how));
  return out.innerHTML;
}

// ---------- PowerPoint ----------
/** Every slide (or the first), 960 px wide. The pictures are object URLs until `done` is called. */
export async function pptxHtml(data: Uint8Array, first = false): Promise<{ html: string; done: () => void }> {
  const { PptxViewer, RECOMMENDED_ZIP_LIMITS } = await import("@aiden0z/pptx-renderer");
  // it measures text as it goes, so the slides are laid out on the page, out of sight
  const host = Object.assign(document.createElement("div"), { inert: true });
  host.style.cssText = "position:fixed;left:-10000px;top:0;width:960px;visibility:hidden";
  document.body.append(host);
  try {
    const viewer = await PptxViewer.open(data.slice().buffer, host, { width: 960, zipLimits: RECOMMENDED_ZIP_LIMITS, lazySlides: true, lazyMedia: true, externalMedia: "block", pdfjs: false, renderMode: "slide" });
    const slides = Array.from({ length: first ? 1 : Math.min(viewer.slideCount, 200) }, () => host.appendChild(document.createElement("div")));
    await Promise.all(slides.map((at, i) => viewer.renderSlideToContainer(i, at, 960 / viewer.slideWidth)?.ready));
    if (host.querySelector("canvas")) await new Promise((r) => setTimeout(r, 1200)); // a chart grows in for a second
    const height = Math.round((viewer.slideHeight / viewer.slideWidth) * 960);
    const html = slides.map((at) => {
      const drawn = [...at.querySelectorAll("canvas")].map((c) => { try { return c.toDataURL(); } catch { return ""; } });
      const copy = at.cloneNode(true) as HTMLElement;
      copy.querySelectorAll("canvas").forEach((c, j) => { const img = document.createElement("img"); img.src = drawn[j]; img.style.cssText = c.style.cssText; c.replaceWith(img); });
      return `<section style="width:960px;height:${height}px">${copy.innerHTML}</section>`;
    }).join("");
    return { html, done: () => viewer.destroy() };
  } finally { host.remove(); }
}

// ---------- ZIP ----------
export async function zipHtml(data: Uint8Array, size: (n: number) => string): Promise<string> {
  const files = Object.values((await JSZip.loadAsync(data)).files).filter((f) => !f.dir).sort((a, b) => a.name.localeCompare(b.name));
  return `<p>${esc(S.filesInside(files.length))}</p><ul>${files.slice(0, 2000).map((f) => `<li><span>${esc(f.name)}</span><small>${esc(size(unpacked(f)))}</small></li>`).join("")}</ul>`;
}
