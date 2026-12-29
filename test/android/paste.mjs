// Pasting a copied image and zooming into one on an emulator, in a chat against the in-memory GitHub (chat.mjs).
// The image is copied in Chrome, from a page this test serves, as a person would copy one in another app (an image
// copied in the app's own WebView never reaches Android's clipboard). Install the debug APK, open Chrome once past
// its first-run screens, then:
//   node test/android/paste.mjs
import http from "node:http";
import { PKG, adb, agent, bus, check, dm, done, ege, outside, results, run, send, shown, sleep } from "./chat.mjs";
const PORT = Number(process.env.PORT ?? 8765);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
const server = http.createServer((req, res) => { res.writeHead(200, { "Content-Type": req.url === "/red.png" ? "image/png" : "text/html" }); res.end(req.url === "/red.png" ? PNG : "<img src=red.png>"); }).listen(PORT, "127.0.0.1");

let chromeTab; // closed at the end, or the next run would find it, in the background
try {
  // the image full screen: two fingers spread apart zoom it in, a tap on Close closes it
  await bus.send(dm, agent, "a photo", [{ name: "photo.png", type: "image/png", data: PNG }]);
  for (let i = 0; i < 60 && !(await run(`!!document.querySelector(".media-preview, .attach-img")`)); i++) await sleep(500);
  await run(`document.querySelector(".media-preview")?.click(); 1`); // downloaded with a tap
  for (let i = 0; i < 40 && !(await run(`!!document.querySelector(".attach-img")`)); i++) await sleep(250);
  await run(`document.querySelector(".attach-img").click(); 1`);
  await sleep(500);
  const [cx, cy] = await run(`(() => { const r = document.querySelector(".lightbox-stage").getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  const touch = (type, points) => send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
  await touch("touchStart", [[cx - 40, cy], [cx + 40, cy]]);
  for (let d = 40; d <= 80; d += 8) await touch("touchMove", [[cx - d, cy], [cx + d, cy]]);
  await touch("touchEnd", []);
  await sleep(300);
  const scale = await run(`new DOMMatrix(getComputedStyle(document.querySelector(".lightbox img")).transform).a`);
  check("a pinch zooms the image in", Math.abs(scale - 2) < 0.05, String(scale));
  const [x, y] = await run(`(() => { const r = document.querySelector(".lightbox .actions button:last-child").getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  await touch("touchStart", [[x, y]]);
  await touch("touchEnd", []);
  await sleep(800);
  check("a tap on Close closes it", !(await run(`!!document.querySelector(".lightbox")`)));

  // Chrome in front copies the image (with a user gesture, through its own DevTools), then the app comes back
  const copyInChrome = async () => {
    adb("reverse", `tcp:${PORT}`, `tcp:${PORT}`);
    const at = `http://localhost:${PORT}/?${Date.now()}`; // not a tab Chrome kept from before
    adb("shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", at, "com.android.chrome");
    adb("forward", "tcp:9334", "localabstract:chrome_devtools_remote");
    let tab; // Chrome's DevTools come up with it, a while after a cold start
    for (let i = 0; i < 80 && !tab?.title; i++) { await sleep(250); try { tab = (await (await fetch("http://127.0.0.1:9334/json")).json()).find((p) => p.type === "page" && p.url === at); } catch { /* not yet */ } }
    const cws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((r) => cws.addEventListener("open", r, { once: true }));
    const done = new Promise((r) => cws.addEventListener("message", (e) => { const m = JSON.parse(e.data).result; r(m?.exceptionDetails?.exception?.description ?? m?.result?.value); }));
    cws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { awaitPromise: true, returnByValue: true, userGesture: true, expression: `fetch("red.png").then((r) => r.blob()).then((b) => navigator.clipboard.write([new ClipboardItem({ "image/png": b })])).then(() => "copied")` } }));
    const said = await done;
    cws.close();
    chromeTab = tab.id;
    adb("forward", "--remove", "tcp:9334");
    adb("shell", "monkey", "-p", PKG, "-c", "android.intent.category.LAUNCHER", "1"); // as its icon would
    await sleep(1500);
    return said;
  };
  const chips = () => run(`[...document.querySelectorAll(".composer .chip")].map((c) => c.textContent)`);
  check("the plugin sees no image while the clipboard holds text", await run(`navigator.clipboard.writeText("hello").then(() => Capacitor.Plugins.ClipboardImage.has()).then((r) => r.image === false)`));
  const copied = await copyInChrome();
  check("Chrome copies the image", copied === "copied", copied);
  check("back in the app, the chat is still open", await run(shown));
  let seen = [];
  for (let i = 0; i < 10 && !seen.at(-1); i++) { seen.push(await run(`Capacitor.Plugins.ClipboardImage.has().then((r) => r.image)`)); await sleep(500); }
  check("…and the plugin sees it", seen.at(-1) === true, JSON.stringify(seen));
  await run(`document.querySelector(".attach-btn").click(); 1`);
  await sleep(500);
  const bar = await run(`[...document.querySelectorAll(".composer .reply-bar")].map((b) => b.textContent).join("|")`);
  check("📎 offers to paste the copied image", /You copied an image.*Paste it.*Choose a file/.test(bar), bar);
  await run(`[...document.querySelectorAll(".composer .reply-bar button")].find((b) => b.textContent === "Paste it").click(); 1`);
  for (let i = 0; i < 40 && !(await chips()).length; i++) await sleep(250);
  check("Paste it adds the image, with a name of its own", /^📎 image-\d{14}\.png/.test((await chips())[0] ?? ""), JSON.stringify(await chips()));
  check("and the offer is gone", !(await run(`[...document.querySelectorAll(".composer .reply-bar")].some((b) => b.textContent.includes("copied"))`)));

  // a keyboard's paste (Ctrl+V) in the box goes through the page's own paste handling (the box is focused from the
  // page: Android's preview of what was copied sits over the bottom of the screen for a while)
  await run(`document.querySelector(".composer textarea").focus(); 1`);
  await sleep(500);
  adb("shell", "input", "keycombination", "113", "50");
  for (let i = 0; i < 40 && (await chips()).length < 2; i++) await sleep(250);
  check("Ctrl+V in the box adds it too", (await chips()).length === 2 && /^📎 image-\d{14}(-\d)?\.png/.test((await chips())[1] ?? ""), JSON.stringify(await chips()));

  await run(`document.querySelector(".composer .send").click(); 1`);
  let sent;
  for (let i = 0; i < 60 && !sent; i++) { await sleep(500); sent = (await bus.history(dm)).find((m) => m.from === ege.id && m.files?.length); }
  check("both are sent", sent?.files?.length === 2 && sent.files.every((f) => /^image-\d{14}(-\d)?\.png$/.test(f.name)), JSON.stringify(sent?.files?.map((f) => f.name)));
  const bytes = sent && (await bus.fileOf(sent.files[0]).catch((e) => e));
  // Chrome copies the image decoded and written again as a PNG of its own: the same 1×1 image, not the same bytes
  const png = bytes instanceof Uint8Array && Buffer.from(bytes);
  check("the image arrives whole", png && png.subarray(0, 8).equals(PNG.subarray(0, 8)) && png.readUInt32BE(16) === 1 && png.readUInt32BE(20) === 1, String(bytes?.length ?? bytes));
  check("nothing went past the fake", outside.length === 0, outside.join(" "));
} finally {
  server.close();
  adb("reverse", "--remove", `tcp:${PORT}`);
  if (chromeTab) { adb("forward", "tcp:9334", "localabstract:chrome_devtools_remote"); await fetch(`http://127.0.0.1:9334/json/close/${chromeTab}`, { signal: AbortSignal.timeout(3000) }).catch(() => {}); adb("forward", "--remove", "tcp:9334"); }
  done();
}
process.exit(results.every(Boolean) ? 0 : 1);
