import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import pkg from "./package.json" with { type: "json" };

/** What each recent version brought, in each language, from the site's changelog (one place to write it): for the
 *  "updated" note the app shows after an update. */
function news() {
  const html = fs.readFileSync(new URL("../site/docs/changelog.html", import.meta.url), "utf8");
  const text = (s: string) => s.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  const out: Record<string, Record<string, { title: string; text: string }[]>> = {};
  for (const [, lang, v, body] of html.matchAll(/<details class="rel" id="(en|tr)-(\d+\.\d+\.\d+)"[^>]*>([\s\S]*?)<\/details>/g)) {
    if (Object.keys(out[lang] ?? {}).length >= 5) continue; // newest first: the last five cover an update
    (out[lang] ??= {})[v] = [...body.matchAll(/<li>([\s\S]*?)<\/li>/g)].map(([, li]) => {
      const b = li.match(/^\s*<b>([\s\S]*?)<\/b>/);
      return { title: b ? text(b[1]) : "", text: text(b ? li.slice(b[0].length) : li) };
    });
  }
  return out;
}

/** What pdf.js fetches by name while it reads a PDF: decoders for scanned pages, and fonts for a PDF that names
 *  Helvetica or Times without carrying them (a phone has neither). */
function pdfFiles() {
  const from = path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
  return { name: "pdf-files", generateBundle(this: { emitFile: (f: { type: "asset"; fileName: string; source: Uint8Array }) => void }) {
    for (const [dir, files] of [["wasm", /^(openjpeg|jbig2|qcms_bg)\.wasm$/], ["standard_fonts", /\.(ttf|pfb)$/]] as const)
      for (const f of fs.readdirSync(path.join(from, dir))) if (files.test(f)) this.emitFile({ type: "asset", fileName: `pdfjs/${f}`, source: fs.readFileSync(path.join(from, dir, f)) });
  } };
}

export default defineConfig({
  plugins: [react(), pdfFiles()],
  define: { __APP_VERSION__: JSON.stringify(pkg.version), __NEWS__: JSON.stringify(news()) },
  base: "./",
  build: { outDir: "dist", emptyOutDir: true, target: "es2022" },
  server: { fs: { allow: [".."] } },
});
