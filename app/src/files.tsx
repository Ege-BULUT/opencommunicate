/* A file in a chat: its card's picture, and the file itself full screen (App.tsx puts the buttons around it). */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import type { Bus, FileRef } from "../../core/src/index.ts";
import { S } from "./i18n.tsx";
import { extOf, kept, keepFor, thumbFor } from "./media.ts";
import { openLink } from "./platform.ts";
import { native } from "./session.ts";
import type { Look } from "./preview.ts";

const COLOURS: Record<string, string> = { pdf: "#c93b36", docx: "#2b67c0", doc: "#2b67c0", xlsx: "#1d7a49", xls: "#1d7a49", csv: "#1d7a49", pptx: "#c4532b", ppt: "#c4532b", zip: "#8a6d1f", apk: "#3b8f52", excalidraw: "#5b6bbf" };

/** What is in the file, small: its own thumbnail once this device has made one, else the one that came with the
 *  message, else a sheet with its extension. Made when the card comes into view. */
export function FileLook({ file, bus, fresh = 0 }: { file: FileRef; bus: Bus; fresh?: number }) {
  const at = useRef<HTMLSpanElement>(null);
  const [src, setSrc] = useState<string | null>(file.thumb ?? null);
  useEffect(() => {
    if (!file.path) return;
    let live = true;
    const see = new IntersectionObserver((es) => {
      if (!es.some((e) => e.isIntersecting)) return;
      see.disconnect();
      thumbFor(bus, file).then((t) => { if (live && t) setSrc(t); }, () => {});
    }, { rootMargin: "200px" });
    see.observe(at.current!);
    return () => { live = false; see.disconnect(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.path, fresh]);
  const ext = extOf(file.name);
  return <span ref={at} className="file-look" aria-hidden="true">{src ? <img src={src} alt="" /> : <span className="file-ext" style={{ background: COLOURS[ext] }}>{ext.slice(0, 5) || "?"}</span>}</span>;
}

/** The name with its extension always in sight: a long one is cut before it. */
export function FileName({ name }: { name: string }) {
  const ext = extOf(name), cut = /\.excalidraw\.md$/i.test(name) ? 14 : ext ? ext.length + 1 : 0;
  return <span className="file-name" title={name}><span>{cut ? name.slice(0, -cut) : name}</span>{cut > 0 && <span>{name.slice(-cut)}</span>}</span>;
}

const clamp = (z: number) => Math.min(6, Math.max(0.25, z));
/** Two fingers, or a trackpad's pinch, on `on` change the zoom. */
function pinch(on: Document | HTMLElement, zoom: RefObject<number>, set: (z: number) => void): () => void {
  let start: { d: number; z: number } | null = null;
  const apart = (e: TouchEvent) => Math.hypot(e.touches[0].screenX - e.touches[1].screenX, e.touches[0].screenY - e.touches[1].screenY);
  const down = (e: TouchEvent) => { start = e.touches.length === 2 ? { d: apart(e), z: zoom.current } : null; };
  const move = (e: TouchEvent) => { if (start && e.touches.length === 2) { e.preventDefault(); set(clamp((start.z * apart(e)) / start.d)); } };
  const wheel = (e: WheelEvent) => { if (e.ctrlKey) { e.preventDefault(); set(clamp(zoom.current * Math.exp(-e.deltaY * 0.01))); } };
  const t = on as HTMLElement;
  t.addEventListener("touchstart", down, { passive: true });
  t.addEventListener("touchmove", move, { passive: false });
  t.addEventListener("wheel", wheel, { passive: false });
  return () => { t.removeEventListener("touchstart", down); t.removeEventListener("touchmove", move); t.removeEventListener("wheel", wheel); };
}

/** The file, filling the screen above the viewer's buttons. */
export function FileStage({ look, file, note, onClose }: { look: Exclude<Look, { as: "picture" }>; file: FileRef; note: string; onClose: () => void }) {
  const [zoom, set] = useState(1), now = useRef(1);
  const setZoom = (z: number) => { now.current = z; set(z); };
  return (
    <div className="papers">
      <div className="papers-bar">
        <FileName name={file.name} /><span className="papers-size">{note}</span>
        <span className="zoomer">
          <button onClick={() => setZoom(clamp(zoom / 1.25))} aria-label={S.zoomOut}>−</button>
          <button onClick={() => setZoom(1)} aria-label={S.zoomReset}>{Math.round(zoom * 100)}%</button>
          <button onClick={() => setZoom(clamp(zoom * 1.25))} aria-label={S.zoomIn}>+</button>
        </span>
      </div>
      {look.as === "pdf" ? <PdfPages pdf={look.pdf} zoom={zoom} now={now} onZoom={setZoom} />
        : look.as === "doc" ? <DocFrame html={look.html} width={look.width} name={file.name} zoom={zoom} now={now} onZoom={setZoom} onClose={onClose} />
        : <PageFrame html={look.html} file={file} zoom={zoom} onClose={onClose} />}
    </div>
  );
}

const frameSize = (scale: number) => ({ width: `${100 / scale}%`, height: `${100 / scale}%`, transform: `scale(${scale})` });
function useObjectUrl(html: string | null): string | undefined {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (html === null) return;
    const u = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [html]);
  return url;
}

/** A document made into HTML (preview.ts): no script runs in the frame, so sharing the app's origin gives it nothing;
 *  the app needs that to follow its links and pinches. (Safari sends neither from such a frame: the buttons zoom there.) */
function DocFrame({ html, width, name, zoom, now, onZoom, onClose }: { html: string; width?: number; name: string; zoom: number; now: RefObject<number>; onZoom: (z: number) => void; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null), frame = useRef<HTMLIFrameElement>(null), off = useRef<() => void>(undefined);
  const [fit, setFit] = useState(1);
  const url = useObjectUrl(html);
  useLayoutEffect(() => { // a page made for paper is shrunk to a narrow screen
    if (!width) return;
    const see = new ResizeObserver(() => setFit(Math.min(1, box.current!.clientWidth / width)));
    see.observe(box.current!);
    return () => see.disconnect();
  }, [width]);
  useEffect(() => () => off.current?.(), []);
  const ready = () => {
    const d = frame.current?.contentDocument;
    if (!d) return;
    off.current?.();
    off.current = pinch(d, now, onZoom);
    d.addEventListener("click", (e) => {
      const a = (e.target as Element).closest?.("a[href]"), href = a?.getAttribute("href") ?? "";
      if (!a || href.startsWith("#")) return;
      e.preventDefault();
      if (/^https?:\/\//i.test(href)) openLink(href);
    });
    d.addEventListener("keydown", (e) => { if (e.key === "Escape") onClose(); });
  };
  return <div ref={box} className="papers-stage">{url && <iframe ref={frame} src={url} title={name} sandbox="allow-same-origin" onLoad={ready} style={frameSize(fit * zoom)} />}</div>;
}

// An old Android WebView gives every frame the way to the app's plugins (the files, the clipboard): no scripts there.
const MUTE = native() && Number(navigator.userAgent.match(/Chrome\/(\d+)/)?.[1] ?? 0) < 90;
/** A web page someone sent, running as in a browser but on an origin of its own (no allow-same-origin): it can't read
 *  the chat, the keys or what the app stores, nor open windows or take the app's place. */
function PageFrame({ html, file, zoom, onClose }: { html: string; file: FileRef; zoom: number; onClose: () => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [page, setPage] = useState<string | null>(null);
  useEffect(() => {
    let live = true, asked = false;
    const since = Date.now();
    Promise.all([import("./preview.ts"), kept(file.path)]).then(([p, was]) => { if (live) setPage(p.pageHtml(html, was)); });
    const hear = (e: MessageEvent) => {
      if (!e.source || e.source !== frame.current?.contentWindow) return;
      const m = (e.data as { ocPage?: { keep?: unknown; open?: unknown; close?: unknown } } | null)?.ocPage;
      if (typeof m?.keep === "string") keepFor(file.path, m.keep);
      // only right after the person's own tap: a page can't open sites by itself. The tap that opened the file counts
      // as one for five seconds, so until then the app asks (once)
      else if (typeof m?.open === "string" && /^https?:\/\//i.test(m.open) && navigator.userActivation?.isActive !== false
        && (Date.now() - since > 5000 || (!asked && (asked = true) && window.confirm(S.openAsk(m.open.slice(0, 200)))))) openLink(m.open);
      else if (m?.close) onClose();
    };
    window.addEventListener("message", hear);
    return () => { live = false; window.removeEventListener("message", hear); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, file.path]);
  const url = useObjectUrl(page);
  return <div className="papers-stage">{url && <iframe ref={frame} src={url} title={file.name} sandbox={MUTE ? "" : "allow-scripts allow-forms"} allow="clipboard-write; autoplay" style={frameSize(zoom)} />}</div>;
}

function PdfPages({ pdf, zoom, now, onZoom }: { pdf: PDFDocumentProxy; zoom: number; now: RefObject<number>; onZoom: (z: number) => void }) {
  const box = useRef<HTMLDivElement>(null), was = useRef(zoom);
  const [wide, setWide] = useState(0);
  const [ratio, setRatio] = useState(0); // height to width, from the first page until each one is read
  useLayoutEffect(() => {
    const el = box.current!, see = new ResizeObserver(() => setWide(Math.min(1000, el.clientWidth - 16)));
    see.observe(el);
    const off = pinch(el, now, onZoom);
    return () => { see.disconnect(); off(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { pdf.getPage(1).then((p) => { const v = p.getViewport({ scale: 1 }); setRatio(v.height / v.width); }, () => setRatio(1.414)); }, [pdf]);
  useLayoutEffect(() => { // the middle of the screen stays where it was
    const el = box.current!, k = zoom / was.current;
    was.current = zoom;
    if (k !== 1) el.scrollTo((el.scrollLeft + el.clientWidth / 2) * k - el.clientWidth / 2, (el.scrollTop + el.clientHeight / 2) * k - el.clientHeight / 2);
  }, [zoom]);
  return <div ref={box} className="papers-stage pdf" tabIndex={0}>{wide > 0 && ratio > 0 && Array.from({ length: pdf.numPages }, (_, i) => <PdfPage key={i} pdf={pdf} n={i + 1} width={wide * zoom} ratio={ratio} root={box} />)}</div>;
}

/** One page, drawn while it is near the screen. */
function PdfPage({ pdf, n, width, ratio, root }: { pdf: PDFDocumentProxy; n: number; width: number; ratio: number; root: RefObject<HTMLDivElement | null> }) {
  const at = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [own, setOwn] = useState(ratio);
  useEffect(() => {
    const see = new IntersectionObserver((es) => setNear(es.at(-1)!.isIntersecting), { root: root.current, rootMargin: "800px 0px" });
    see.observe(at.current!);
    return () => see.disconnect();
  }, [root]);
  useEffect(() => {
    const el = at.current!;
    if (!near) { el.replaceChildren(); return; } // a long PDF's pages would fill the memory
    let task: RenderTask | null = null, live = true;
    const wait = setTimeout(async () => {
      try {
        const page = await pdf.getPage(n), one = page.getViewport({ scale: 1 });
        if (!live) return;
        setOwn(one.height / one.width);
        // sharp on the screen, within what a phone's canvas can hold
        const scale = Math.min((width / one.width) * Math.min(3, devicePixelRatio || 1), Math.sqrt(16e6 / (one.width * one.height))), viewport = page.getViewport({ scale });
        const c = Object.assign(document.createElement("canvas"), { width: Math.round(viewport.width), height: Math.round(viewport.height) });
        task = page.render({ canvas: c, viewport });
        await task.promise;
        if (live) el.replaceChildren(c);
      } catch { /* cancelled, or a page that can't be drawn: it stays white */ }
    }, el.childElementCount ? 150 : 0); // while a pinch goes on, the page drawn before is stretched
    return () => { live = false; clearTimeout(wait); task?.cancel(); };
  }, [near, width, pdf, n]);
  return <div ref={at} className="pdf-page" style={{ width, height: width * own }} role="img" aria-label={`${n} / ${pdf.numPages}`} />;
}
