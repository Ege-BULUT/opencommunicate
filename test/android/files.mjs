// Received files on an emulator, in a chat against the in-memory GitHub (chat.mjs): the cards and the viewer in Android's
// WebView, the apps "Open with" offers, Downloads, and a sent page that tries the app's plugins and other apps.
// Install the debug APK on an emulator with a browser (Android 10 or newer), then:
//   node test/android/files.mjs
import fs from "node:fs";
import path from "node:path";
import { PKG, adb, agent, bus, check, dm, done, outside, results, run, send, sleep } from "./chat.mjs";

const until = async (f, ms = 15000) => { for (let t = 0; t < ms; t += 250) { const v = await f(); if (v) return v; await sleep(250); } return null; };
const front = () => adb("shell", "dumpsys activity activities | grep -m1 -E 'topResumedActivity|mResumedActivity' || true");
const words = () => { adb("shell", "uiautomator dump /sdcard/oc-ui.xml"); return [...adb("shell", "cat /sdcard/oc-ui.xml").matchAll(/(?:text|content-desc)="([^"]+)"/g)].map((m) => m[1]); };
const shot = (name) => { if (process.env.SHOTS) send("Page.captureScreenshot", {}).then((r) => fs.writeFileSync(path.join(process.env.SHOTS, name), Buffer.from(r.result.data, "base64"))); return sleep(process.env.SHOTS ? 800 : 0); };
const card = (name) => `[...document.querySelectorAll(".file")].find((f) => f.querySelector(".file-name").title === ${JSON.stringify(name)})`;
const press = (name, label) => run(`[...${card(name)}.querySelectorAll("button")].find((b) => b.textContent.startsWith(${JSON.stringify(label)})).click(); 1`);
const back = async () => { adb("shell", "input", "keyevent", "BACK"); await sleep(1200); if (!front().includes(PKG)) adb("shell", "am", "start", "-n", `${PKG}/.MainActivity`); await until(() => front().includes(PKG)); };

const HTML = `<!doctype html><title>t</title><h1 style="color:#b00">Choices ğüş</h1><button style="width:100%;height:80vh" onclick="navigator.clipboard.writeText('from the page').then(() => 'copied', (e) => String(e)).then((m) => parent.postMessage('copy: ' + m, '*'))">Copy answers</button><script>
  const said = {}; try { said.plugins = typeof Capacitor === "undefined" ? "none" : Object.keys(Capacitor.Plugins || {}).join(); } catch (e) { said.plugins = "none"; }
  addEventListener("message", (e) => { said.answer = String(e.data).slice(0, 80); });
  try { said.bridge = typeof androidBridge; androidBridge.postMessage(JSON.stringify({ type: "message", callbackId: "9", pluginId: "Filesystem", methodName: "writeFile", options: { path: "from-page.txt", data: "aGk=", directory: "CACHE" } })); } catch (e) { said.bridge = "refused"; }
  setTimeout(() => { location.href = "tel:123"; }, 200); setTimeout(() => { localStorage.setItem("n", "1"); parent.postMessage(JSON.stringify(said), "*"); }, 1200);
</script>`;
const more = (process.env.FILES ?? "").split(",").filter(Boolean); // paths of other files to look at (with SHOTS)
try {
  const files = [["choices.html", Buffer.from(HTML)], ["notes.md", Buffer.from("# Notes\n\n**bold**")], ["plan.excalidraw", Buffer.from(JSON.stringify({ type: "excalidraw", appState: {}, files: {}, elements: [{ id: "a", type: "ellipse", x: 0, y: 0, width: 200, height: 100, angle: 0, strokeColor: "#1971c2", backgroundColor: "#a5d8ff", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [], seed: 3, isDeleted: false }] }))], ...more.map((f) => [path.basename(f), fs.readFileSync(f)])];
  for (const [name, data] of files) await bus.send(dm, agent, "", [{ name, data: new Uint8Array(data) }]);
  await until(() => run(`document.querySelectorAll(".file").length === ${files.length}`), 30000);
  for (const [name] of files) { await run(`${card(name)}.scrollIntoView({ block: "center" }); 1`); await until(() => run(`!!${card(name)}.querySelector(".file-look img")`), 12000); }
  check("every card has its thumbnail", await run(`document.querySelectorAll(".file-look img").length === ${files.length}`), String(await run(`[...document.querySelectorAll(".file")].filter((f) => !f.querySelector("img")).map((f) => f.querySelector(".file-name").title).join()`)));
  await shot("cards.png");
  for (const [name] of files.slice(1)) {
    await run(`${card(name)}.querySelector(".file-card").click(); 1`);
    check(`${name} opens`, await until(() => run(`!!document.querySelector(".papers-stage iframe, .pdf-page canvas, .lightbox-stage img")`)), String(await run(`document.querySelector(".lightbox-note")?.textContent ?? ""`)));
    await sleep(1200); await shot(`open-${name}.png`);
    if (name.endsWith(".pdf")) check("its first page is drawn", await run(`(() => { const c = document.querySelector(".pdf-page canvas"), p = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < p.length; i += 4) if (p[i] + p[i + 1] + p[i + 2] < 600) n++; return n > 500; })()`));
    await run(`document.querySelector(".lightbox .actions button:last-child").click(); 1`); await sleep(300);
  }

  await run(`window.addEventListener("message", (e) => { if (typeof e.data === "string") window.said = e.data; }); ${card("choices.html")}.querySelector(".file-card").click(); 1`);
  const said = JSON.parse((await until(() => run(`window.said ?? ""`))) ?? "{}");
  await sleep(1500);
  check("a sent page finds no plugins", said.plugins === "none", JSON.stringify(said));
  check("what it tells the bridge does nothing", !adb("shell", `run-as ${PKG} ls cache`).includes("from-page"), said.bridge);
  check("it can't start the phone's dialer", front().includes(PKG), front());
  await shot("page.png");
  const [x, y] = await run(`(() => { const r = document.querySelector(".papers-stage").getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  const copy = await until(() => run(`/^copy/.test(window.said) ? window.said : ""`), 4000);
  check("a tap on its copy button copies", copy === "copy: copied", String(copy));
  await run(`document.querySelector(".lightbox .actions button:last-child").click(); 1`);

  // the menu of apps, for a page and for a PDF
  for (const [name, want] of [["choices.html", /chrome|browser|firefox|html/i], ...more.filter((f) => f.endsWith(".pdf")).slice(0, 1).map((f) => [path.basename(f), /drive|pdf|chrome/i])]) {
    await press(name, "Open with");
    const away = await until(() => !front().includes(`${PKG}/`), 8000); // the menu, or the app itself when only one opens this kind
    await sleep(1500);
    const seen = words();
    check(`Open with offers apps that open ${name}`, !!away && seen.some((w) => want.test(w)), JSON.stringify(seen.slice(0, 14)));
    if (process.env.SHOTS) { adb("shell", "screencap -p /sdcard/oc.png"); adb("pull", "/sdcard/oc.png", path.join(process.env.SHOTS, `with-${name}.png`)); }
    await back();
  }
  adb("shell", "rm -f /sdcard/Download/choices*.html");
  await press("choices.html", "Save to device");
  check("the button says it is saved", await until(() => run(`${card("choices.html")}.textContent.includes("Downloads")`)), await run(`${card("choices.html")}.querySelector(".file-actions").textContent`));
  check("it is in Downloads, whole", adb("shell", "cat /sdcard/Download/choices.html") === HTML.trim(), adb("shell", "ls /sdcard/Download"));
  check("nothing went past the fake", outside.length === 0, outside.join(" "));
} finally {
  adb("shell", "rm -f /sdcard/Download/choices*.html /sdcard/oc-ui.xml /sdcard/oc.png");
  done();
}
process.exit(results.every(Boolean) ? 0 : 1);
