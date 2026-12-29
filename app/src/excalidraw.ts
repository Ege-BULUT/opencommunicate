/* An Excalidraw drawing as an SVG picture: .excalidraw files and Obsidian's .excalidraw.md (the plugin keeps the
   scene in a block of the note, as JSON or packed with LZ-string). Excalidraw's own package is 46 MB with its
   editor; the drawing rules here are the ones of its export (0.18: scene/Shape.ts, renderer/staticSvgScene.ts), on
   the same two libraries: roughjs for the sketched lines (seeded, so they fall exactly as in the editor) and
   perfect-freehand for the pen. The picture is self-contained and only ever shown through <img>, where an SVG runs
   no script and loads nothing. */
import LZString from "lz-string";
import { getStroke } from "perfect-freehand";
import rough from "roughjs";
import type { Drawable, Options } from "roughjs/bin/core";
import type { Point } from "roughjs/bin/geometry";
import latin from "./fonts/Excalifont-latin.woff2?url";
import latinExt from "./fonts/Excalifont-latin-ext.woff2?url";

type El = {
  id: string; type: string; x: number; y: number; width: number; height: number; angle?: number; isDeleted?: boolean; seed?: number;
  strokeColor?: string; backgroundColor?: string; fillStyle?: string; strokeWidth?: number; strokeStyle?: string; roughness?: number; opacity?: number;
  roundness?: { type: number; value?: number } | null; strokeSharpness?: string; frameId?: string | null; name?: string | null; link?: string | null;
  points?: Point[]; pressures?: number[]; simulatePressure?: boolean; startArrowhead?: string | null; endArrowhead?: string | null; elbowed?: boolean;
  text?: string; fontSize?: number; fontFamily?: number; textAlign?: string; lineHeight?: number; containerId?: string | null;
  fileId?: string | null; scale?: [number, number]; crop?: { x: number; y: number; width: number; height: number; naturalWidth: number; naturalHeight: number } | null;
};
export type Scene = { elements: El[]; appState?: { viewBackgroundColor?: string }; files?: Record<string, { dataURL?: string }>; names: Record<string, string> };

/** The drawing in a file's text, or null when it holds none. */
export function sceneOf(text: string): Scene | null {
  let json: string | null = text.trimStart().startsWith("{") ? text : null;
  if (!json) {
    const packed = text.match(/```compressed-json\s*\n([\s\S]*?)```/);
    json = packed ? LZString.decompressFromBase64(packed[1].replace(/\s+/g, "")) : text.match(/# Drawing\s*\n(?:```json\s*\n)?(\{[\s\S]*\})/)?.[1] ?? null;
  }
  if (!json) return null;
  let s;
  try { s = JSON.parse(json); } catch { return null; }
  if (!Array.isArray(s?.elements)) return null;
  // a note's pictures are other files of the vault, named here: "<file id>: [[picture.png]]"
  const names = Object.fromEntries([...text.matchAll(/^([\w-]{8,}):\s*!?\[\[([^\]|]+)/gm)].map((m) => [m[1], m[2]]));
  return { ...s, names, elements: s.elements.filter((e: El) => e && !e.isDeleted && e.type !== "selection" && isFinite(e.x + e.y)).map((e: El) => ({ ...e, width: e.width || 0, height: e.height || 0 })) };
}

const esc = (s: unknown) => String(s).replace(/[\0-\x08\x0b\x0c\x0e-\x1f]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const clear = (c?: string) => !c || c === "transparent" || /^#(...0|......00)$/i.test(c);
const n = (v: number) => String(Math.round(v * 100) / 100);
const linear = (e: El) => e.type === "line" || e.type === "arrow";
const turn = ([x, y]: Point, [cx, cy]: Point, a: number): Point => [(x - cx) * Math.cos(a) - (y - cy) * Math.sin(a) + cx, (x - cx) * Math.sin(a) + (y - cy) * Math.cos(a) + cy];

const round = (e: El) => (e.roundness !== undefined ? e.roundness : e.strokeSharpness === "round" ? { type: linear(e) ? 2 : 1 } : null);
function corner(x: number, e: El): number {
  const r = round(e);
  if (r?.type !== 3) return r ? x * 0.25 : 0;
  const fixed = r.value ?? 32;
  return x <= fixed / 0.25 ? x * 0.25 : fixed;
}
const loop = (p: Point[]) => p.length >= 3 && Math.hypot(p[0][0] - p.at(-1)![0], p[0][1] - p.at(-1)![1]) <= 8;

function options(e: El, whole = false): Options {
  const w = e.strokeWidth ?? 1, r = e.roughness ?? 1, dash = e.strokeStyle === "dashed" ? [8, 8 + w] : e.strokeStyle === "dotted" ? [1.5, 6 + w] : undefined;
  const max = Math.max(e.width, e.height), min = Math.min(e.width, e.height);
  const big = (min >= 20 && max >= 50) || (min >= 15 && !!round(e) && ["rectangle", "iframe", "embeddable", "line", "diamond", "image"].includes(e.type)) || (linear(e) && max >= 50);
  const o: Options = {
    seed: e.seed || 1, strokeLineDash: dash, disableMultiStroke: !!dash, strokeWidth: dash ? w + 0.5 : w, fillWeight: w / 2, hachureGap: w * 4,
    roughness: big ? r : Math.min(r / (max < 10 ? 3 : 2), 2.5), stroke: e.strokeColor ?? "#1e1e1e", preserveVertices: whole || r < 2,
  };
  if (e.type === "arrow" || ((e.type === "line" || e.type === "freedraw") && !loop(e.points ?? []))) return o;
  if (!clear(e.backgroundColor)) o.fill = e.backgroundColor;
  o.fillStyle = e.fillStyle ?? "hachure";
  if (e.type === "ellipse") o.curveFitting = 1;
  return o;
}

const gen = rough.generator();
function paths(d: Drawable): string {
  const o = d.options, rule = d.shape === "curve" || d.shape === "polygon" ? ` fill-rule="evenodd"` : "";
  return d.sets.map((set) => {
    const p = `<path d="${gen.opsToPath(set, 2)}"`;
    if (set.type === "path") return `${p} fill="none" stroke="${esc(o.stroke)}" stroke-width="${n(o.strokeWidth)}"${o.strokeLineDash ? ` stroke-dasharray="${o.strokeLineDash.join(" ")}"` : ""}/>`;
    if (set.type === "fillPath") return `${p} fill="${esc(o.fill)}" stroke="none"${rule}/>`;
    return `${p} fill="none" stroke="${esc(o.fill)}" stroke-width="${n(o.fillWeight < 0 ? o.strokeWidth / 2 : o.fillWeight)}"/>`;
  }).join("");
}

/** The points of an arrowhead: the tip first (a circle: its centre and diameter). */
function headPoints(e: El, line: Drawable, end: boolean, head: string): number[] | null {
  const ops = (line.sets.find((s) => s.type === "path") ?? line.sets[0])?.ops ?? [], i = end ? ops.length - 1 : 1, data = ops[i]?.data;
  if (data?.length !== 6) return null;
  const p3 = data.slice(4), p2 = data.slice(2, 4), p1 = data.slice(0, 2), before = ops[i - 1], p0 = before.op === "move" ? before.data : before.data.slice(4);
  const at = (t: number, k: number) => (1 - t) ** 3 * p3[k] + 3 * t * (1 - t) ** 2 * p2[k] + 3 * t ** 2 * (1 - t) * p1[k] + p0[k] * t ** 3;
  const [x2, y2] = end ? p3 : p0, x1 = at(0.3, 0), y1 = at(0.3, 1), dist = Math.hypot(x2 - x1, y2 - y1) || 1;
  const pts = e.points!, tip = end ? pts.at(-1)! : pts[0], next = pts.length > 1 ? (end ? pts.at(-2)! : pts[1]) : [0, 0];
  const size = head === "arrow" ? 25 : head.startsWith("diamond") ? 12 : head.startsWith("crowfoot") ? 20 : 15;
  const len = Math.min(size, Math.hypot(tip[0] - next[0], tip[1] - next[1]) * (head.startsWith("diamond") ? 0.25 : 0.5));
  const xs = x2 - ((x2 - x1) / dist) * len, ys = y2 - ((y2 - y1) / dist) * len;
  if (/^(dot|circle)/.test(head)) return [x2, y2, Math.hypot(ys - y2, xs - x2) + (e.strokeWidth ?? 1) - 2];
  const a = ((head === "bar" ? 90 : head === "arrow" ? 20 : 25) * Math.PI) / 180;
  if (head === "crowfoot_many" || head === "crowfoot_one_or_many") return [xs, ys, ...turn([x2, y2], [xs, ys], -a), ...turn([x2, y2], [xs, ys], a)];
  const left = turn([xs, ys], [x2, y2], -a), right = turn([xs, ys], [x2, y2], a);
  if (!head.startsWith("diamond")) return [x2, y2, ...left, ...right];
  const far = end ? turn([x2 - len * 2, y2], [x2, y2], Math.atan2(y2 - next[1], x2 - next[0])) : turn([x2 + len * 2, y2], [x2, y2], Math.atan2(next[1] - y2, next[0] - x2));
  return [x2, y2, ...left, ...far, ...right];
}
function arrowhead(e: El, line: Drawable, end: boolean, head: string, ground: string): Drawable[] {
  const p = headPoints(e, line, end, head);
  if (!p) return [];
  const o = { ...options(e), strokeLineDash: undefined as number[] | undefined }, rough1 = Math.min(1, o.roughness || 0);
  const filled = { ...o, fill: head.endsWith("_outline") ? ground : e.strokeColor, fillStyle: "solid", roughness: rough1 };
  if (/^(dot|circle)/.test(head)) return [gen.circle(p[0], p[1], p[2], { ...filled, roughness: Math.min(0.5, o.roughness || 0) })];
  if (/^(triangle|diamond)/.test(head)) { const c: Point[] = []; for (let i = 0; i < p.length; i += 2) c.push([p[i], p[i + 1]]); return [gen.polygon([...c, c[0]], filled)]; }
  const [x2, y2, x3, y3, x4, y4] = p;
  if (head === "crowfoot_one") return [gen.line(x3, y3, x4, y4, o)];
  if (e.strokeStyle === "dotted") o.strokeLineDash = [1.5, 4 + (e.strokeWidth ?? 1)];
  o.roughness = rough1;
  const out = [gen.line(x3, y3, x2, y2, o), gen.line(x4, y4, x2, y2, o)];
  if (head === "crowfoot_one_or_many") { const one = headPoints(e, line, end, "crowfoot_one"); if (one) out.push(gen.line(one[2], one[3], one[4], one[5], o)); }
  return out;
}

/** An elbow arrow: straight runs with their corners rounded. */
function elbow(p: Point[]): string {
  const toward = (a: Point, b: Point, d: number) => { const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return `${a[0] + ((b[0] - a[0]) / l) * d} ${a[1] + ((b[1] - a[1]) / l) * d}`; };
  let d = `M ${p[0][0]} ${p[0][1]}`;
  for (let i = 1; i < p.length - 1; i++) {
    const r = Math.min(16, Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]) / 2, Math.hypot(p[i][0] - p[i + 1][0], p[i][1] - p[i + 1][1]) / 2);
    d += ` L ${toward(p[i], p[i - 1], r)} Q ${p[i][0]} ${p[i][1]}, ${toward(p[i], p[i + 1], r)}`;
  }
  return `${d} L ${p.at(-1)![0]} ${p.at(-1)![1]}`;
}

function shape(e: El, ground: string): string {
  const { width: w, height: h } = e;
  switch (e.type) {
    case "rectangle": case "iframe": case "embeddable": {
      const r = corner(Math.min(w, h), e);
      return paths(round(e) ? gen.path(`M ${r} 0 L ${w - r} 0 Q ${w} 0, ${w} ${r} L ${w} ${h - r} Q ${w} ${h}, ${w - r} ${h} L ${r} ${h} Q 0 ${h}, 0 ${h - r} L 0 ${r} Q 0 0, ${r} 0`, options(e, true)) : gen.rectangle(0, 0, w, h, options(e)));
    }
    case "diamond": {
      const tx = Math.floor(w / 2) + 1, ry = Math.floor(h / 2) + 1; // Excalidraw's own rounding
      if (!round(e)) return paths(gen.polygon([[tx, 0], [w, ry], [tx, h], [0, ry]], options(e)));
      const v = corner(tx, e), z = corner(ry, e);
      return paths(gen.path(`M ${tx + v} ${z} L ${w - v} ${ry - z} C ${w} ${ry}, ${w} ${ry}, ${w - v} ${ry + z} L ${tx + v} ${h - z} C ${tx} ${h}, ${tx} ${h}, ${tx - v} ${h - z} L ${v} ${ry + z} C 0 ${ry}, 0 ${ry}, ${v} ${ry - z} L ${tx - v} ${z} C ${tx} 0, ${tx} 0, ${tx + v} ${z}`, options(e, true)));
    }
    case "ellipse": return paths(gen.ellipse(w / 2, h / 2, w, h, options(e)));
    case "line": case "arrow": {
      const p = e.points?.length ? e.points : [[0, 0] as Point], o = options(e);
      const line = e.elbowed && p.length > 1 ? gen.path(elbow(p), options(e, true)) : round(e) ? gen.curve(p, o) : o.fill ? gen.polygon(p, o) : gen.linearPath(p, o);
      const head = e.endArrowhead === undefined ? "arrow" : e.endArrowhead;
      return [line, ...(e.type === "arrow" ? [...(e.startArrowhead ? arrowhead(e, line, false, e.startArrowhead, ground) : []), ...(head ? arrowhead(e, line, true, head, ground) : [])] : [])].map(paths).join("");
    }
    case "freedraw": {
      const p = e.points ?? [], o = options(e);
      const s = getStroke(e.simulatePressure || !e.pressures?.length ? p : p.map(([x, y], i) => [x, y, e.pressures![i] ?? 0.5]), { simulatePressure: !!e.simulatePressure || !e.pressures?.length, size: (e.strokeWidth ?? 1) * 4.25, thinning: 0.6, smoothing: 0.5, streamline: 0.5, easing: (t) => Math.sin((t * Math.PI) / 2), last: true });
      if (!s.length) return "";
      const mid = (a: number[], b: number[]) => `${n((a[0] + b[0]) / 2)} ${n((a[1] + b[1]) / 2)}`;
      const pen = `M ${n(s[0][0])} ${n(s[0][1])} Q ${s.map((q, i) => `${n(q[0])} ${n(q[1])} ${mid(q, s[(i + 1) % s.length])}`).join(" ")} Z`;
      return `${o.fill ? paths(gen.curve(p, { ...o, stroke: "none" })) : ""}<path d="${pen}" fill="${esc(e.strokeColor)}" stroke="none"/>`;
    }
    default: return "";
  }
}

// font numbers of Excalidraw: [family, ascender and descender of its em]
const FONTS: Record<number, [string, number, number]> = {
  1: ["Excalifont, cursive", 0.886, -0.374], 5: ["Excalifont, cursive", 0.886, -0.374], 3: ["Cascadia Code, Menlo, Consolas, monospace", 0.928, -0.234], 8: ["Menlo, Consolas, monospace", 0.75, -0.25],
  6: ["Nunito, system-ui, sans-serif", 1.011, -0.353], 7: ["Lilita One, Arial Black, sans-serif", 0.923, -0.22],
};
function words(e: El): string {
  const size = e.fontSize ?? 20, [family, up, down] = FONTS[e.fontFamily ?? 5] ?? ["Helvetica, Arial, sans-serif", 0.77, -0.23], step = size * (e.lineHeight ?? 1.25);
  const base = size * up + (step - size * up + size * down) / 2;
  const [x, anchor] = e.textAlign === "center" ? [e.width / 2, "middle"] : e.textAlign === "right" ? [e.width, "end"] : [0, "start"];
  return (e.text ?? "").replace(/\r\n?/g, "\n").split("\n").map((l, i) => `<text x="${n(x)}" y="${n(i * step + base)}" font-family="${family}" font-size="${n(size)}" fill="${esc(e.strokeColor ?? "#1e1e1e")}" text-anchor="${anchor}" style="white-space:pre">${esc(l)}</text>`).join("");
}

function picture(e: El, scene: Scene, id: number): string {
  const { width: w, height: h } = e, src = scene.files?.[e.fileId ?? ""]?.dataURL, r = corner(Math.min(w, h), e);
  if (!src || !/^data:image\//.test(src)) return `<rect width="${n(w)}" height="${n(h)}" fill="#f1f3f5" stroke="#adb5bd" stroke-dasharray="8 6"/><text x="${n(w / 2)}" y="${n(h / 2)}" font-family="system-ui, sans-serif" font-size="${n(Math.max(10, Math.min(18, w / 12)))}" fill="#868e96" text-anchor="middle">${esc((scene.names[e.fileId ?? ""] ?? "").split("/").pop())}</text>`;
  const c = e.crop, [fx, fy] = e.scale ?? [1, 1];
  const img = c ? `<svg width="${n(w)}" height="${n(h)}" viewBox="${n(c.x)} ${n(c.y)} ${n(c.width)} ${n(c.height)}" preserveAspectRatio="none"><image href="${esc(src)}" width="${n(c.naturalWidth)}" height="${n(c.naturalHeight)}" preserveAspectRatio="none"/></svg>`
    : `<image href="${esc(src)}" width="${n(w)}" height="${n(h)}" preserveAspectRatio="none"/>`;
  return `<clipPath id="r${id}"><rect width="${n(w)}" height="${n(h)}" rx="${n(r)}"/></clipPath><g clip-path="url(#r${id})"><g transform="translate(${fx < 0 ? n(w) : 0} ${fy < 0 ? n(h) : 0}) scale(${fx < 0 ? -1 : 1} ${fy < 0 ? -1 : 1})">${img}</g></g>`;
}

const dataUrl = async (url: string) => { const b = await (await fetch(url)).blob(); return new Promise<string>((ok) => { const f = new FileReader(); f.onload = () => ok(String(f.result)); f.readAsDataURL(b); }); };

export async function drawingSvg(scene: Scene): Promise<string> {
  const ground = clear(scene.appState?.viewBackgroundColor) ? "#ffffff" : scene.appState!.viewBackgroundColor!;
  // where each element lies on the page, turned as it is
  const box = (e: El): [number, number, number, number] => {
    const p = (linear(e) || e.type === "freedraw") && e.points?.length ? e.points : [[0, 0], [e.width, e.height]] as Point[];
    const x1 = Math.min(...p.map((q) => q[0])), x2 = Math.max(...p.map((q) => q[0])), y1 = Math.min(...p.map((q) => q[1])), y2 = Math.max(...p.map((q) => q[1]));
    return [x1, y1, x2, y2];
  };
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  const body: string[] = [], frames = scene.elements.filter((e) => e.type === "frame" || e.type === "magicframe");
  const order = [...scene.elements.filter((e) => !frames.includes(e)), ...frames];
  for (const [i, e] of order.entries()) {
    const b = box(e), mid: Point = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2], a = e.angle ?? 0;
    for (const c of [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]] as Point[]) {
      const [x, y] = turn(c, mid, a);
      x1 = Math.min(x1, e.x + x); y1 = Math.min(y1, e.y + y); x2 = Math.max(x2, e.x + x); y2 = Math.max(y2, e.y + y);
    }
    let inner = e.type === "text" ? words(e) : e.type === "image" ? picture(e, scene, i)
      : frames.includes(e) ? `<rect width="${n(e.width)}" height="${n(e.height)}" rx="8" fill="none" stroke="#bbb" stroke-width="2"/><text y="-8" font-family="system-ui, sans-serif" font-size="14" fill="#999">${esc(e.name || "Frame")}</text>`
      : shape(e, ground);
    if (frames.includes(e)) y1 = Math.min(y1, e.y - 24);
    if ((e.type === "embeddable" || e.type === "iframe") && e.link) inner += `<text x="${n(e.width / 2)}" y="${n(e.height / 2)}" font-family="system-ui, sans-serif" font-size="14" fill="#1e1e1e" text-anchor="middle">${esc(e.link)}</text>`;
    // the line of an arrow stops around the words on it
    const label = e.type === "arrow" && order.find((t) => t.type === "text" && t.containerId === e.id);
    const at = `translate(${n(e.x)} ${n(e.y)})${a ? ` rotate(${n((a * 180) / Math.PI)} ${n(mid[0])} ${n(mid[1])})` : ""}`;
    let g = `<g transform="${at}" stroke-linecap="round"${(e.opacity ?? 100) < 100 ? ` opacity="${n((e.opacity ?? 100) / 100)}"` : ""}>${inner}</g>`;
    if (label) g = `<mask id="m${i}" maskUnits="userSpaceOnUse" x="${n(e.x + b[0] - 100)}" y="${n(e.y + b[1] - 100)}" width="${n(b[2] - b[0] + 200)}" height="${n(b[3] - b[1] + 200)}"><rect x="${n(e.x + b[0] - 100)}" y="${n(e.y + b[1] - 100)}" width="${n(b[2] - b[0] + 200)}" height="${n(b[3] - b[1] + 200)}" fill="#fff"/><rect x="${n(label.x - 5)}" y="${n(label.y - 5)}" width="${n(label.width + 10)}" height="${n(label.height + 10)}" fill="#000"/></mask><g mask="url(#m${i})">${g}</g>`;
    const frame = e.frameId ? frames.findIndex((f) => f.id === e.frameId) : -1;
    body.push(frame >= 0 ? `<g clip-path="url(#f${frame})">${g}</g>` : g);
  }
  if (!isFinite(x1)) [x1, y1, x2, y2] = [0, 0, 320, 200]; // an empty drawing
  const pad = 20, w = x2 - x1 + 2 * pad, h = y2 - y1 + 2 * pad;
  const sketch = scene.elements.some((e) => e.type === "text" && [1, 5, undefined].includes(e.fontFamily));
  const face = (url: string, range: string) => `@font-face{font-family:Excalifont;src:url(${url});unicode-range:${range}}`;
  const fonts = sketch ? `<style>${face(await dataUrl(latin), "U+20-7e,U+a0-ff,U+131,U+152-153,U+2013-2014,U+2018-201e,U+2022,U+2026,U+20ac,U+2122,U+2212")}${face(await dataUrl(latinExt), "U+100-130,U+132-17e,U+218-21b")}</style>` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${n(w)}" height="${n(h)}" viewBox="${n(x1 - pad)} ${n(y1 - pad)} ${n(w)} ${n(h)}">${fonts}<defs>${frames.map((f, i) => `<clipPath id="f${i}"><rect x="${n(f.x)}" y="${n(f.y)}" width="${n(f.width)}" height="${n(f.height)}" rx="8"/></clipPath>`).join("")}</defs><rect x="${n(x1 - pad)}" y="${n(y1 - pad)}" width="${n(w)}" height="${n(h)}" fill="${esc(ground)}"/>${body.join("")}</svg>`;
}
