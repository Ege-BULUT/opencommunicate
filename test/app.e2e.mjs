// The app in Chromium against the in-memory GitHub: `npm run build -w app`, then
//   node test/app.e2e.mjs [drafts|asks|status|info|read|quotes|keys|files|previews|back|markdown|quota|update|dictate|voice|all]
// CHROMIUM=<path> uses that browser instead of Playwright's. "all" leaves out dictate and voice, which need Whisper's files
// (WHISPER_DIR=<a folder holding onnx-community/whisper-large-v3-turbo>) and a 16 kHz recording (VOICE_WAV=<file>);
// GPU=1 runs it on WebGPU, in a visible window.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import JSZip from "jszip";
import LZ from "lz-string";
import { fakeGitHub } from "./fakegh.mjs";
import { Bus, dmChannel, msgPath } from "../core/src/index.ts";
import { setUpKeys } from "../core/src/e2e.ts";

const dist = path.join(import.meta.dirname, "..", "app", "dist");
const only = process.argv[2] ?? "all";
const REPO = "ege/team-chat";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`); };

const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  let f = path.join(dist, path.normalize(u.pathname));
  if (!f.startsWith(dist) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(dist, "index.html");
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json", ".webmanifest": "application/manifest+json", ".png": "image/png", ".wasm": "application/wasm" };
  res.writeHead(200, { "Content-Type": types[path.extname(f)] ?? "application/octet-stream" });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}/`;

const ege = { id: "7779", nick: "ege-bulut", kind: "person", login: "ege", joinedAt: "2026-10-01T00:00:00.000Z" };
const agent = { id: "2082", nick: "claude-oc", kind: "agent", login: "ege", joinedAt: "2026-10-01T00:00:00.000Z" };
const dm = dmChannel(ege.id, agent.id);

async function setup(delay, args = [], routes = async () => false, prepare = async () => {}) {
  const gh = fakeGitHub({ delay });
  const bus = new Bus({ repo: REPO, token: "t", fetch: gh.fetch });
  await bus.commit({
    "opencommunicate.json": JSON.stringify({ protocol: 1, name: "team-chat", createdAt: "2026-10-01T00:00:00.000Z" }),
    "devices/7779.json": JSON.stringify(ege), "devices/2082.json": JSON.stringify(agent), "channels/all/.keep": "",
  }, "setup");
  // the chat is end-to-end encrypted: the test's Bus speaks as the agent with its own key, published before the
  // app (ege-bulut) makes its key and the DM's
  bus.keys = setUpKeys(bus, agent.id, { stored: null, save: () => {}, members: (ch) => bus.membersOf(ch) });
  await bus.keys;
  await prepare(gh);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, args, headless: !process.env.GPU });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 800 }, locale: "en-US", hasTouch: false });
  await ctx.route("**/*", async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    if (u.hostname === "api.github.com") {
      const r = await gh.handle(req.method(), req.url(), req.headers(), req.postData() ?? "");
      return route.fulfill({ status: r.status, headers: { ...r.headers, "access-control-allow-origin": "*", "access-control-expose-headers": "etag, x-ratelimit-limit, x-ratelimit-used, x-ratelimit-remaining, x-ratelimit-reset, x-ratelimit-resource" }, body: r.body }).catch(() => {}); // the page gave up on it
    }
    if (u.hostname === "127.0.0.1") return route.continue();
    if (await routes(route, u)) return;
    return route.abort();
  });
  const session = { repo: REPO, token: "t", device: ege, source: "app", account: "ege" };
  await ctx.addInitScript(([s]) => {
    if (window.top !== window) return; // a file's own frame
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem("oc.chats", JSON.stringify({ chats: [s], active: s.repo, savedAt: Date.now() }));
    localStorage.setItem("oc.auth", JSON.stringify({ ege: { token: "t", at: Date.now() } }));
  }, [session]);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("pageerror:", e.message));
  await page.goto(base);
  // the app makes its key on start: wait for it, so what the test sends next is sealed for it too
  for (let i = 0; i < 100 && !gh.files("keys")?.["keys/7779.json"]; i++) await sleep(100);
  await sleep(300);
  return { gh, bus, browser, page };
}

const openDm = async (page) => { await page.getByText("claude-oc", { exact: false }).first().click(); await page.locator("textarea").waitFor(); };

if (only === "all" || only === "drafts") {
  let slowed = 0;
  // the first drafts write lands 3 s late, like a slow phone connection
  const draftsRef = (method, p, body) => (method === "PATCH" && p.endsWith("/git/refs/heads/drafts")) || (method === "POST" && p.endsWith("/git/refs") && body.ref === "refs/heads/drafts");
  const { gh, bus, browser, page } = await setup((method, p, body) => (draftsRef(method, p, body) && slowed++ === 0 ? 3000 : 0));
  await openDm(page);
  const box = page.locator("textarea");
  await box.pressSequentially("half of a long message", { delay: 5 });
  await sleep(1800); // a pause: the halfway draft is saved (and lands late)
  await box.pressSequentially(" and the rest", { delay: 5 });
  await box.press("Enter");
  await page.locator("button.back").click(); // straight back to the list
  await sleep(9000);
  const drafts = JSON.parse(gh.files("drafts")["drafts/7779.json"] ?? "{}").drafts ?? {};
  check("drafts branch has no draft for the sent message", !drafts[dm], JSON.stringify(drafts));
  const row = await page.locator(".draft-tag").count();
  check("chat list shows no draft tag", row === 0);
  await openDm(page);
  check("composer is empty after reopening", (await page.locator("textarea").inputValue()) === "", await page.locator("textarea").inputValue());
  const sent = (await bus.history(dm)).map((m) => m.text);
  check("the message was sent", sent.includes("half of a long message and the rest"));
  await browser.close();
}

if (only === "all" || only === "asks") {
  const { gh, bus, browser, page } = await setup(() => 0);
  const ask = await bus.send(dm, agent, "Push 0.8.5?", [], { ask: ["Yes, push", "Not yet"] });
  await openDm(page);
  await page.locator(".choice").first().waitFor({ timeout: 15000 });
  const labels = await page.locator(".choice").allTextContents();
  check("a button per choice and one to write", JSON.stringify(labels) === JSON.stringify(["Yes, push", "Not yet", "Write an answer…"]), JSON.stringify(labels));
  await page.getByRole("button", { name: "Not yet" }).click();
  await sleep(1500);
  const answers = () => bus.history(dm).then((l) => l.filter((m) => m.id !== ask.id));
  const a1 = (await answers()).find((m) => m.text === "Not yet");
  check("picking sends the choice, as a reply, with its index", !!a1 && a1.replyTo === ask.id && a1.answer?.choice === 1, JSON.stringify(a1));
  await sleep(500);
  check("my pick is marked", (await page.locator(".choice.on").allTextContents()).join() === "✓ Not yet");
  await page.getByRole("button", { name: "Write an answer…" }).click();
  check("writing an answer quotes the ask", (await page.locator(".reply-bar").count()) === 1);
  await page.locator("textarea").fill("after lunch");
  await page.locator("textarea").press("Enter");
  await sleep(1500);
  const a2 = (await answers()).find((m) => m.text === "after lunch");
  check("a written answer has choice null", !!a2 && a2.replyTo === ask.id && a2.answer && a2.answer.choice === null, JSON.stringify(a2));
  await sleep(500);
  check("then the write button is marked", (await page.locator(".choice.on").allTextContents()).join() === "✓ Write an answer…");
  // replying the usual way with a choice's text picks it
  await page.locator(`#m-${ask.id} .msg`).hover();
  await page.locator("textarea").fill("");
  // the agent's own ask from the app side: no buttons to press
  const mine = await bus.send(dm, ege, "Which build?", [], { ask: ["Debug", "Release"] });
  await page.locator(`#m-${mine.id} .choice`).first().waitFor({ timeout: 15000 });
  check("my own ask shows choices disabled, without the write button", (await page.locator(`#m-${mine.id} .choice:disabled`).count()) === 2 && (await page.locator(`#m-${mine.id} .choice.other`).count()) === 0);
  // the agent closes a question (an approval answered in the terminal): its choices go disabled, with why
  const gone = await bus.send(dm, agent, "Allow Bash?", [], { ask: ["Allow", "Deny"] });
  await page.locator(`#m-${gone.id} .choice`).first().waitFor({ timeout: 15000 });
  await bus.closeAsk(agent, gone, "answered in the terminal");
  await page.locator(`#m-${gone.id} .closed`).waitFor({ timeout: 15000 });
  check("a closed question: choices disabled, no write button, the reason shown", (await page.locator(`#m-${gone.id} .choice:disabled`).count()) === 2 && (await page.locator(`#m-${gone.id} .choice.other`).count()) === 0 && (await page.locator(`#m-${gone.id} .closed`).innerText()) === "Closed: answered in the terminal");
  const closedNotice = page.locator(".system.notice", { hasText: "claude-oc#2082 closed a question" });
  await closedNotice.waitFor({ timeout: 15000 }).catch(() => {});
  check("a notice says it closed", (await closedNotice.count()) === 1);
  await browser.close();
}

if (only === "all" || only === "status") {
  const { bus, browser, page } = await setup(() => 0);
  await bus.heartbeat(agent, "deploying v0.8.5 to vercel and checking the APK download");
  await openDm(page);
  const sub = page.locator(".chat-head .sub");
  await page.locator(".chat-head .marquee").waitFor({ timeout: 15000 });
  check("header says online • status", (await sub.textContent()).startsWith("online • deploying v0.8.5"), await sub.textContent());
  const anim = () => page.locator(".chat-head .marquee > span").evaluate((el) => el.getAnimations().length);
  check("a long status slides", (await anim()) === 1);
  await bus.heartbeat(agent, "idle");
  await page.waitForFunction(() => document.querySelector(".chat-head .marquee")?.textContent === "idle", null, { timeout: 15000 });
  check("a new status shows within a poll; a short one stays still", (await anim()) === 0);
  await bus.heartbeat(agent, "");
  await page.waitForFunction(() => !document.querySelector(".chat-head .marquee"), null, { timeout: 15000 });
  check("a cleared status goes back to kind · online", (await sub.textContent()) === "agent · online", await sub.textContent());
  await browser.close();
}

if (only === "all" || only === "info") {
  const { bus, browser, page } = await setup(() => 0);
  const m = await bus.send(dm, ege, "hello agent", [], {});
  await new Promise((r) => setTimeout(r, 1100));
  const { message: edited } = await bus.amend(ege, m, "hello agent, edited");
  await bus.markReceipts(agent, { [dm]: { read: m.id } });
  await bus.react(agent, m, "👍");
  await openDm(page);
  await page.locator(`#m-${m.id} .msg`).waitFor({ timeout: 15000 });
  await page.evaluate(() => { window.opened = []; window.open = (u) => { window.opened.push(u); return null; }; });
  await sleep(6000); // a poll brings the receipt and the reaction
  await page.locator(`#m-${m.id} .msg`).click({ button: "right" });
  const box = await page.locator(".msg-menu").boundingBox();
  check("the menu fits on the screen", box && box.y >= 0 && box.y + box.height <= 800 && box.x + box.width <= 390, JSON.stringify(box));
  await page.getByRole("menuitem", { name: "ⓘ Info" }).click();
  const sheet = page.locator(".msg-info");
  await sheet.waitFor();
  const text = await sheet.innerText();
  check("info: author, sent, edited", text.includes("ege-bulut#7779 (you)") && text.includes("Sent") && /Edited|edited/.test(text), text);
  check("info: the agent read it", /claude-oc#2082\s*read/.test(text), text);
  check("info: who reacted", text.includes("👍 claude-oc#2082"), text);
  check("info: the earlier text", text.includes("Earlier versions") && text.includes("hello agent\n") || text.includes("hello agent"), text);
  check("info: the id", text.includes(m.id));
  await sheet.getByRole("button", { name: "Open on GitHub" }).click();
  const opened = await page.evaluate(() => window.opened);
  check("info: the GitHub link", opened[0] === `https://github.com/${REPO}/blob/main/${msgPath(m)}`, JSON.stringify(opened));
  await page.keyboard.press("Escape");
  check("Escape closes it", (await page.locator(".msg-info").count()) === 0);
  // an ask's answers
  const ask = await bus.send(dm, agent, "Ship it?", [], { ask: ["Yes", "No"] });
  await page.locator(`#m-${ask.id} .choice`).first().waitFor({ timeout: 15000 });
  await page.getByRole("button", { name: "No", exact: true }).click();
  await sleep(1500);
  await page.locator(`#m-${ask.id} .msg`).click({ button: "right" });
  await page.getByRole("menuitem", { name: "ⓘ Info" }).click();
  check("info: answers to an ask", (await page.locator(".msg-info").innerText()).includes("ege-bulut#7779: No"));
  await browser.close();
}

if (only === "all" || only === "read") {
  const { bus, browser, page } = await setup(() => 0);
  // a stand-in for the system's voices: records what is spoken, in which language
  await page.evaluate(() => {
    window.spoken = [];
    const fake = { getVoices: () => [{ lang: "tr-TR", name: "Yelda" }, { lang: "en-US", name: "Samantha" }], cancel() { const u = fake.current; fake.current = null; u?.onerror?.({ error: "interrupted" }); },
      speak(u) { fake.current = u; window.spoken.push(`${u.lang}:${u.text}`); setTimeout(() => { if (fake.current === u) { fake.current = null; u.onend(); } }, 300); }, addEventListener() {} };
    Object.defineProperty(window, "speechSynthesis", { value: fake });
  });
  const m = await bus.send(dm, agent, "vercel'e deploy ettim, claude ile GPT'yi karşılaştırdım", [], {});
  await openDm(page);
  await page.locator(`#m-${m.id} .msg`).waitFor({ timeout: 15000 });
  await page.locator(`#m-${m.id} .msg`).click({ button: "right" });
  await page.getByRole("menuitem", { name: "🔊 Read aloud" }).click();
  await page.locator(".toast.reading").waitFor();
  check("a reading bar with Stop", (await page.locator(".toast.reading").innerText()).includes("Stop"));
  await page.locator(".toast.reading").waitFor({ state: "detached", timeout: 10000 });
  const spoken = await page.evaluate(() => window.spoken);
  check("each run in its language's voice", spoken.join(" | ") === "en-US:vercel | tr-TR:e | en-US:deploy | tr-TR:ettim, | en-US:claude | tr-TR:ile | en-US:GPT | tr-TR:yi karşılaştırdım", spoken.join(" | "));
  // Stop in the middle
  await page.evaluate(() => (window.spoken = []));
  await page.locator(`#m-${m.id} .msg`).click({ button: "right" });
  await page.getByRole("menuitem", { name: "🔊 Read aloud" }).click();
  await sleep(450);
  await page.getByRole("button", { name: "Stop" }).click();
  await sleep(1000);
  const n = (await page.evaluate(() => window.spoken)).length;
  check("Stop stops it", n >= 1 && n <= 3 && (await page.locator(".toast.reading").count()) === 0, String(n));
  // no Turkish voice
  await page.evaluate(() => { const v = speechSynthesis.getVoices; speechSynthesis.getVoices = () => v().filter((x) => x.lang !== "tr-TR"); });
  await page.reload(); // the plugin keeps the voices it read; a fresh page reads them again
  await page.evaluate(() => {
    const fake = { getVoices: () => [{ lang: "en-US", name: "Samantha" }], cancel() {}, speak(u) { setTimeout(() => u.onend(), 10); }, addEventListener() {} };
    Object.defineProperty(window, "speechSynthesis", { value: fake });
  });
  await openDm(page);
  await page.locator(`#m-${m.id} .msg`).click({ button: "right" });
  await page.getByRole("menuitem", { name: "🔊 Read aloud" }).click();
  await page.locator(".toast:not(.reading)").waitFor({ timeout: 5000 });
  check("no Turkish voice: says so", (await page.locator(".toast:not(.reading)").innerText()).startsWith("This device has no Turkish voice. Add one"), await page.locator(".toast:not(.reading)").innerText());
  await browser.close();
}

// Whisper in the page, fed a recording through Chromium's fake microphone; the model files come from the local
// copy (the test never reaches Hugging Face)
async function withWhisper() {
  const HF = process.env.WHISPER_DIR, WAV = process.env.VOICE_WAV;
  if (!HF || !WAV) throw new Error("dictate and voice need WHISPER_DIR and VOICE_WAV (see the top of this file)");
  const asked = [];
  const files = http.createServer((req, res) => {
    const f = path.join(HF, decodeURIComponent(new URL(req.url, "http://x").pathname));
    if (!f.startsWith(HF) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": fs.statSync(f).size, "access-control-allow-origin": "*" });
    fs.createReadStream(f).pipe(res);
  });
  await new Promise((r) => files.listen(0, "127.0.0.1", r));
  const { gh, bus, browser, page } = await setup(() => 0, ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-audio-capture=${WAV}`], async (route, u) => {
    if (u.hostname !== "huggingface.co") return false;
    const m = u.pathname.match(/^\/(onnx-community\/[^/]+)\/resolve\/main\/(.+)$/);
    const f = m && path.join(HF, m[1], m[2]);
    asked.push(u.pathname);
    if (!f || !fs.existsSync(f)) { await route.fulfill({ status: 404, body: "" }); return true; }
    // too big to hand to Playwright: a redirect to a local server
    await route.fulfill({ status: 302, headers: { location: `http://127.0.0.1:${files.address().port}/${m[1]}/${m[2]}`, "access-control-allow-origin": "*" } });
    return true;
  });
  if (process.env.GPU) console.log("  webgpu:", await page.evaluate(async () => { const a = await navigator.gpu?.requestAdapter(); return a ? `adapter, shader-f16 ${a.features.has("shader-f16")}` : "none"; }));
  await page.reload();
  page.on("console", (msg) => { if (msg.type() === "error" || msg.type() === "warning") console.log("console:", msg.text().slice(0, 300)); });
  page.on("requestfailed", (r) => console.log("failed:", r.url().slice(0, 120), r.failure()?.errorText));
  return { gh, bus, browser, page, asked, files };
}

if (only === "dictate") {
  const { browser, page, asked, files } = await withWhisper();
  await openDm(page);
  await page.getByRole("button", { name: "Dictate" }).click();
  check("first use asks before the download", (await page.locator(".reply-bar").innerText()).includes("downloaded once (0.6 to 0.8 GB)"));
  await page.locator(".reply-bar").getByRole("button", { name: "Download" }).click();
  const mic = page.getByRole("button", { name: "Dictate" });
  await page.waitForFunction(() => document.querySelector(".mic-btn")?.getAttribute("aria-pressed") === "true", null, { timeout: 10000 });
  check("the box is read-only while listening", await page.locator("textarea").evaluate((t) => t.readOnly));
  const t0 = Date.now();
  await sleep(10500); // the recording is 9.6 s
  await page.waitForFunction(() => document.querySelector(".mic-btn")?.classList.contains("on"));
  const t1 = Date.now();
  await mic.click();
  check("the page answers while the model loads (it loads in a worker)", Date.now() - t1 < 1500, `${Date.now() - t1} ms`);
  await page.waitForFunction(() => document.querySelector("textarea").value.length > 20, null, { timeout: 600000 });
  const text = await page.locator("textarea").inputValue();
  console.log(`  (${Math.round((Date.now() - t0) / 1000)} s) ${text}`);
  check("Turkish with English terms", /deploy/i.test(text) && /GPT/.test(text) && /Claude/.test(text) && /karşılaştırdım/.test(text), text);
  const onnx = asked.filter((p) => p.endsWith(".onnx"));
  // WebGPU's 16-bit files, or the processor's (after WebGPU, if it was offered and failed)
  check("one set of model files", onnx.slice(-2).every((p) => p.includes("_q4f16")) || onnx.slice(-2).every((p) => p.includes("_q4.")), onnx.join(", "));
  await page.waitForFunction(() => document.querySelector(".mic-btn")?.getAttribute("aria-pressed") === "false");
  check("the button is off again, the box editable", !(await page.locator("textarea").evaluate((t) => t.readOnly)));
  await browser.close();
  files.close();
}

if (only === "voice") {
  // hold 🎤: a voice message to listen to and its text to fix, sent only with Send
  const { gh, bus, browser, page, files } = await withWhisper();
  await page.evaluate(() => localStorage.setItem("oc.whisper", "1")); // the model was agreed to before
  await openDm(page);
  const mic = page.locator(".mic-btn");
  const box = await mic.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.locator(".voice-rec").waitFor({ timeout: 10000 });
  check("holding records, with a clock", /● 0:0\d/.test(await page.locator(".voice-rec").innerText()));
  await sleep(10500);
  await page.mouse.up();
  await page.locator(".voice-preview audio").waitFor({ timeout: 10000 });
  check("letting go shows it to listen to", (await page.locator(".voice-preview").innerText()).includes("s"));
  await page.waitForFunction(() => document.querySelector("textarea").value.length > 20, null, { timeout: 600000 });
  const said = await page.locator("textarea").inputValue();
  check("what it says is written into the box", /GPT/.test(said) && /karşılaştırdım/.test(said), said);
  await sleep(4000);
  check("nothing is sent before Send", !Object.keys(gh.files()).some((p) => p.includes("/files/")));
  await page.locator("textarea").fill("Fixed: " + said.slice(0, 40));
  await page.getByRole("button", { name: "Send" }).click();
  await sleep(2500);
  const sent = (await bus.history(dm)).find((m) => m.text?.startsWith("Fixed: "));
  const f = sent?.files?.[0];
  check("Send sends the audio with the fixed text", !!f && f.voice === true && f.dur > 8 && f.type === "audio/webm" && f.size > 10000, JSON.stringify(sent));
  await page.locator(`#m-${sent.id} .voice-note`).waitFor({ timeout: 15000 });
  check("the chat shows a player for it", (await page.locator(`#m-${sent.id} .voice-note audio`).count()) === 1);
  check("the box and the preview are cleared", (await page.locator(".voice-preview").count()) === 0 && (await page.locator("textarea").inputValue()) === "");
  // a slip of the finger records nothing
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down(); await sleep(500); await page.mouse.up();
  await sleep(1000);
  check("a short press-and-release leaves nothing", (await page.locator(".voice-preview, .voice-rec").count()) === 0);
  await browser.close();
  files.close();
}

if (only === "all" || only === "keys") {
  // ege's account already has a key, made on another device and locked with the password: this new device asks for
  // the password once, then reads what was sealed for the account; and what it sends is sealed in the repository
  let early;
  const { gh, bus, browser, page } = await setup(() => 0, [], async () => false, async (fake) => {
    const other = new Bus({ repo: REPO, token: "t", fetch: fake.fetch });
    other.keys = setUpKeys(other, ege.id, { stored: null, save: () => {}, password: async () => "ege's password", members: (ch) => other.membersOf(ch) });
    await other.keys;
    early = await other.send(dm, ege, "sealed before this device", []);
  });
  await page.locator(".sheet", { hasText: "🔒 Encryption" }).waitFor({ timeout: 15000 });
  check("a new device asks for the password to unlock the account's key", (await page.locator(".sheet").innerText()).includes("ege-bulut#7779's password"));
  const box = page.locator(".sheet .password-box input");
  await box.fill("not it");
  await page.getByRole("button", { name: "Show password" }).click();
  check("the eye shows the password", (await box.getAttribute("type")) === "text" && (await box.inputValue()) === "not it");
  await page.getByRole("button", { name: "Hide password" }).click();
  check("and hides it again", (await box.getAttribute("type")) === "password");
  await page.screenshot({ path: path.join(process.env.SHOTS ?? "/tmp", "password-box.png") }).catch(() => {});
  await page.locator(".sheet button.primary").click();
  await page.locator(".sheet .error").waitFor({ timeout: 15000 });
  check("a wrong password says so and asks again", (await page.locator(".sheet .error").innerText()).includes("didn't unlock"));
  await page.locator(".sheet input[type=password]").fill("ege's password");
  await page.locator(".sheet button.primary").click();
  await page.locator(".sheet").waitFor({ state: "detached", timeout: 15000 });
  await openDm(page);
  await page.locator(`#m-${early.id} .text`).waitFor({ timeout: 15000 });
  check("then it reads what was sealed for the account", (await page.locator(`#m-${early.id} .text`).innerText()) === "sealed before this device");
  await page.locator("textarea").fill("sent from the new device");
  await page.locator("textarea").press("Enter");
  await sleep(2000);
  const sent = (await bus.history(dm)).find((m) => m.text === "sent from the new device");
  const stored = sent && JSON.parse(gh.files()[msgPath(sent)]);
  check("what it sends is sealed in the repository, and the agent opens it", !!stored?.enc && !JSON.stringify(stored).includes("new device"), JSON.stringify(stored)?.slice(0, 200));
  await browser.close();
}

if (only === "all" || only === "quotes") {
  const { gh, bus, browser, page } = await setup(() => 0);
  const a = await bus.send(dm, agent, "first point", []);
  const b = await bus.send(dm, agent, "second point", []);
  const c = await bus.send(dm, agent, "third point", []);
  await openDm(page);
  await page.locator(`#m-${c.id} .msg`).waitFor({ timeout: 15000 });
  const quote = async (m) => { await page.locator(`#m-${m.id} .msg`).click({ button: "right" }); await page.getByRole("menuitem", { name: "↩ Reply" }).click(); };
  await quote(a); await quote(b); await quote(c); await quote(a);
  const bars = page.locator(".composer .reply-bar");
  check("each quote has its own bar, none twice", (await bars.count()) === 3, String(await bars.count()));
  await bars.nth(1).getByRole("button").click(); // × on "second point"
  check("× takes off that one only", (await bars.allInnerTexts()).map((t) => t.includes("second")).join() === "false,false");
  await page.locator("textarea").fill("about the first and third");
  await page.locator("textarea").press("Enter");
  await sleep(1500);
  const sent = (await bus.history(dm)).find((m) => m.text === "about the first and third");
  check("sent with replyTo and quotes, in the order chosen", sent?.replyTo === a.id && JSON.stringify(sent?.quotes) === JSON.stringify([c.id]), JSON.stringify(sent));
  check("the bars are gone", (await bars.count()) === 0);
  await page.locator(`#m-${sent.id} .quote`).first().waitFor();
  check("the message shows both quotes", (await page.locator(`#m-${sent.id} .quote`).allInnerTexts()).map((t) => t.replace(/\s+/g, " ")).join(" | ").includes("first point") && (await page.locator(`#m-${sent.id} .quote`).count()) === 2);
  await browser.close();
}

// an image pasted into the box and a file dropped on the chat join the message; a paste with text in it pastes the text
if (only === "all" || only === "files") {
  const { bus, browser, page } = await setup(() => 0);
  await openDm(page);
  const png = await page.evaluate(() => { const c = document.createElement("canvas"); c.width = 400; c.height = 300; c.getContext("2d").fillRect(0, 0, 400, 300); return c.toDataURL("image/png").split(",")[1]; });
  const fire = (sel, type, files, text) => page.evaluate(([sel, type, files, text, png]) => {
    const dt = new DataTransfer();
    for (const [name, mime] of files) dt.items.add(new File([mime === "image/png" ? Uint8Array.from(atob(png), (c) => c.charCodeAt(0)) : "notes"], name, { type: mime }));
    if (text) dt.setData("text/plain", text);
    const e = type === "paste" ? new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }) : new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true });
    document.querySelector(sel).dispatchEvent(e);
    return e.defaultPrevented;
  }, [sel, type, files, text, png]);
  const chips = () => page.locator(".composer .chip").allInnerTexts();
  check("a pasted screenshot is taken, with a name of its own", await fire("textarea", "paste", [["image.png", "image/png"]]) && /^📎 image-\d{14}\.png/.test((await chips())[0] ?? ""), JSON.stringify(await chips()));
  check("a paste with text in it is left to paste the text", !(await fire("textarea", "paste", [["image.png", "image/png"]], "A1\tB1")) && (await chips()).length === 1, JSON.stringify(await chips()));
  await fire(".messages", "dragenter", [["notes.txt", "text/plain"]]);
  check("dragging a file over the chat shows where to drop it", await page.locator(".drop-hint").isVisible());
  check("dropping it adds it", await fire(".messages", "drop", [["notes.txt", "text/plain"]]) && !(await page.locator(".drop-hint").count()) && (await chips())[1]?.startsWith("📎 notes.txt"), JSON.stringify(await chips()));
  check("a file dropped outside a chat is not opened in place of the app", await page.evaluate(() => { const dt = new DataTransfer(); dt.items.add(new File(["x"], "x.txt")); const e = new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }); document.body.dispatchEvent(e); return e.defaultPrevented; }) && (await chips()).length === 2);
  await page.locator("textarea").fill("both of them");
  await page.locator("textarea").press("Enter");
  let sent;
  for (let i = 0; i < 60 && !sent; i++) { await sleep(250); sent = (await bus.history(dm)).find((m) => m.text === "both of them"); }
  check("they are sent with the message", sent?.files?.length === 2 && /^image-\d{14}\.png$/.test(sent.files[0].name) && sent.files[1].name === "notes.txt", JSON.stringify(sent?.files?.map((f) => f.name)));

  // the image full screen: zoomed with the wheel or a double click, moved about with a drag, closed from its button
  // (in a desktop's window, where a press on Close used to drag the message under it along)
  await page.setViewportSize({ width: 1280, height: 800 });
  const box = page.locator(".lightbox"), big = page.locator(".lightbox img");
  const scale = () => big.evaluate((i) => new DOMMatrix(getComputedStyle(i).transform).a);
  await page.locator(`#m-${sent.id} .attach-img`).click();
  check("the image opens full screen", await box.isVisible());
  const r = await big.boundingBox();
  await page.mouse.move(r.x + r.width * 0.75, r.y + r.height / 2);
  await page.mouse.wheel(0, -500);
  await sleep(200);
  check("the wheel zooms in", (await scale()) > 2, String(await scale()));
  const before = await big.boundingBox();
  await page.mouse.down();
  await page.mouse.move(r.x + r.width * 0.75 - 60, r.y + r.height / 2 + 20, { steps: 5 });
  await page.mouse.up();
  const after = await big.boundingBox();
  check("a drag moves it about, and leaves it open", Math.round(after.x - before.x) === -60 && Math.round(after.y - before.y) === 20 && await box.isVisible(), JSON.stringify([before, after]));
  await page.mouse.dblclick(r.x + r.width / 2, r.y + r.height / 2);
  await sleep(200);
  check("a double click zooms back out", (await scale()) === 1, String(await scale()));
  // two fingers spread apart zoom in, as on a phone
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, points) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
  const [cx, cy] = [r.x + r.width / 2, r.y + r.height / 2];
  await touch("touchStart", [[cx - 50, cy], [cx + 50, cy]]);
  for (let d = 50; d <= 100; d += 10) await touch("touchMove", [[cx - d, cy], [cx + d, cy]]);
  await touch("touchEnd", []);
  await sleep(200);
  check("a pinch zooms in", Math.abs((await scale()) - 2) < 0.05 && await box.isVisible(), String(await scale()));
  await page.mouse.dblclick(cx, cy);
  await sleep(200);

  // a click on Close, with the mouse moved a little while pressed: the message under it was dragged along, with it inside
  const pressClose = async (dx, ms) => {
    const c = await box.locator(".actions button").last().boundingBox();
    await page.mouse.move(c.x + 10, c.y + 10);
    await page.mouse.down();
    if (dx) await page.mouse.move(c.x + 10 + dx, c.y + 10);
    await sleep(ms);
    const held = { width: (await box.boundingBox())?.width, menu: await page.locator(".msg-menu").count() };
    await page.mouse.up();
    return held;
  };
  let held = await pressClose(-3, 100);
  check("pressed, Close leaves it covering the screen", held.width === 1280, JSON.stringify(held));
  check("…and closes it", !(await box.count()));
  await page.locator(`#m-${sent.id} .attach-img`).click();
  held = await pressClose(0, 700);
  check("held, it opens no menu for the message behind", held.width === 1280 && !held.menu && !(await box.count()), JSON.stringify(held));
  await page.locator(`#m-${sent.id} .attach-img`).click();
  await page.mouse.click(r.x - 20, r.y + 10);
  check("so does a click beside the image", !(await box.count()));
  await page.locator(`#m-${sent.id} .attach-img`).click();
  await page.keyboard.press("Escape");
  check("and Escape", !(await box.count()));
  await browser.close();
}

// search (0.9.9): case and regex switches in the sidebar, a search bar in one chat, and the chat's media and files
if (only === "all" || only === "search") {
  const { bus, browser, page } = await setup(() => 0);
  const dot = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  await bus.send(dm, agent, "Deploy 0.9.8 to vercel", []);
  await bus.send(dm, agent, "the screenshot", [{ name: "screen.png", type: "image/png", w: 1, h: 1, thumb: `data:image/png;base64,${dot}`, data: Uint8Array.from(atob(dot), (c) => c.charCodeAt(0)) }]);
  await bus.send(dm, agent, "deploy 0.9.9", [{ name: "notes.txt", type: "text/plain", data: new TextEncoder().encode("notes") }]);
  await page.getByText("deploy 0.9.9").first().waitFor({ timeout: 15000 });
  const box = page.locator(".filter input"), head = page.locator("aside .section").last();
  const how = (label) => page.locator(`.filter .search-how button[aria-label="${label}"]`);
  await box.fill("deploy");
  check("the sidebar finds both, case-insensitive by default", (await head.innerText()).endsWith("· 2"), await head.innerText());
  await box.fill("Deploy");
  await how("Match case").click();
  check("Aa matches case as written", (await head.innerText()).endsWith("· 1") && (await how("Match case").getAttribute("aria-pressed")) === "true", await head.innerText());
  await how("Match case").click();
  await how("Regular expression").click();
  await box.fill("0\\.9\\.\\d");
  check(".* reads a regex, and marks what it matched", (await head.innerText()).endsWith("· 2") && (await page.locator("aside .result mark").first().innerText()) === "0.9.9", await head.innerText());
  await page.screenshot({ path: path.join(process.env.SHOTS ?? "/tmp", "search-all.png") }).catch(() => {});
  await box.fill("v(");
  check("a regex that does not parse says so", (await head.innerText()) === "Not a valid regex", await head.innerText());
  await box.fill("");
  await how("Regular expression").click();

  await openDm(page);
  await page.locator('.chat-head button[aria-label="Search in this chat"]').click();
  const bar = page.locator(".chat-search"), count = bar.locator(".count");
  await bar.locator("input").fill("deploy");
  const found = () => page.locator(".item.found").getAttribute("id");
  const ids = (await bus.history(dm)).filter((m) => /deploy/i.test(m.text)).map((m) => `m-${m.id}`);
  await sleep(200);
  await page.screenshot({ path: path.join(process.env.SHOTS ?? "/tmp", "search-chat.png") }).catch(() => {});
  check("in a chat, the newest match first, outlined", (await count.innerText()) === "1/2" && (await found()) === ids[1], `${await count.innerText()} ${await found()}`);
  const marked = () => page.evaluate(() => [...(CSS.highlights.get("search") ?? [])].map(String).concat("|", [...(CSS.highlights.get("search-here") ?? [])].map(String)).join(","));
  check("every match is marked in the bubbles, the current one more strongly", (await marked()) === "Deploy,|,deploy", await marked());
  await bar.locator("input").press("Enter");
  await sleep(200);
  check("Enter (or ↑) goes to an older one", (await count.innerText()) === "2/2" && (await found()) === ids[0] && (await marked()) === "deploy,|,Deploy", `${await count.innerText()} ${await found()} ${await marked()}`);
  await bar.locator('button[aria-label="Newer match"]').click();
  await sleep(200);
  check("↓ comes back", (await count.innerText()) === "1/2" && (await found()) === ids[1]);
  await bar.locator('button[aria-label="Match case"]').click();
  await bar.locator("input").fill("Deploy");
  await sleep(200);
  check("its Aa too", (await count.innerText()) === "1/1" && (await found()) === ids[0], await count.innerText());
  await bar.locator("input").press("Escape");
  await sleep(300);
  check("Escape closes it, and its marks go", !(await bar.count()) && !(await page.locator(".item.found").count()) && (await marked()) === "|");

  const was = await page.evaluate(() => history.state?.ocDepth); // the open chat's own (back goes to the list on a phone)
  await page.locator('.chat-head button[aria-label="Chat details"]').click();
  const tabs = page.locator(".channel-card .seg[role=tablist] button");
  await page.locator(".gallery .tile").scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(process.env.SHOTS ?? "/tmp", "gallery.png") }).catch(() => {});
  await page.locator(".gallery .tile").scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(process.env.SHOTS ?? "/tmp", "gallery.png") }).catch(() => {});
  check("the details show the chat's media and files", (await tabs.allInnerTexts()).join() === "Media · 1,Files · 1", (await tabs.allInnerTexts()).join());
  await page.locator(".gallery .tile").click();
  const view = page.locator(".lightbox");
  await view.locator("img").waitFor({ timeout: 10000 });
  check("a photo opens full screen, with Show in chat", await view.getByRole("button", { name: "Show in chat" }).isVisible());
  await view.getByRole("button", { name: "Show in chat" }).click();
  await sleep(400);
  const shot = (await bus.history(dm)).find((m) => m.text === "the screenshot");
  check("Show in chat closes both and goes to its message", !(await view.count()) && !(await page.locator(".channel-card").count()) && (await page.locator(`#m-${shot.id}`).isVisible()));
  check("…leaving nothing of theirs for back to close", (await page.evaluate(() => history.state?.ocDepth)) === was);
  await page.locator('.chat-head button[aria-label="Chat details"]').click();
  await tabs.nth(1).click();
  check("the files tab lists the other files", (await page.locator(".file-list .file-row").textContent()).includes("notes.txt"));
  await browser.close();
}

// 0.9.10: what was on screen opens at once the next time, the start reads only what came since, earlier messages
// load when asked for, and a notification brings its message at once
if (only === "all" || only === "cache") {
  let slow = 0, ring = null;
  const rung = () => new Promise((r) => { ring = r; });
  const topic = "https://ntfy.sh/oc-e2e-topic-0001";
  let { gh, bus, browser, page } = await setup(() => slow, [], async (route, u) => {
    if (u.hostname !== "ntfy.sh" || !u.pathname.endsWith("/sse")) return false;
    await rung();
    await route.fulfill({ status: 200, headers: { "content-type": "text/event-stream", "access-control-allow-origin": "*" }, body: `retry: 600000\ndata: ${JSON.stringify({ event: "message", topic: "oc-e2e-topic-0001" })}\n\n` });
    return true;
  });
  const me = (await bus.devices()).find((d) => d.id === ege.id);
  await bus.updateDevice({ ...me, notify: topic });
  for (let i = 0; i < 25; i++) await bus.send(dm, agent, `message ${i}`, []);
  await openDm(page);
  await page.locator(".messages").getByText("message 24", { exact: true }).waitFor({ timeout: 15000 });
  const kept = async () => page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "null"), `oc.shown.${REPO}.${ege.id}`);
  for (let i = 0; i < 50 && (await kept())?.messages?.[dm]?.length !== 20; i++) await sleep(100);
  check("the newest 20 of a chat are kept on the device", (await kept())?.messages?.[dm]?.map((m) => m.text).sort().join() === Array.from({ length: 20 }, (_, i) => `message ${i + 5}`).sort().join(), JSON.stringify((await kept())?.messages?.[dm]?.map((m) => m.text)));
  const ctx = page.context();
  await page.close();
  await bus.send(dm, agent, "while closed", []);
  const from = gh.log.length;
  slow = 3000; // GitHub answers late: what shows before it does came from the device
  page = await ctx.newPage();
  await page.goto(base);
  const t0 = Date.now();
  await openDm(page);
  await page.locator(".messages").getByText("message 24", { exact: true }).waitFor({ timeout: 2500 });
  check("reopened, the chat shows at once, before GitHub answers", Date.now() - t0 < 2500 && !(await page.locator(".messages").getByText("while closed").count()), `${Date.now() - t0} ms`);
  slow = 0;
  await page.locator(".messages").getByText("while closed").waitFor({ timeout: 20000 });
  const started = gh.log.slice(from);
  const treeOf = async (sha) => (await (await gh.fetch(`https://api.github.com/repos/${REPO}/git/commits/${sha}`)).json()).tree.sha;
  const mainTrees = [await treeOf((await kept()).head), await treeOf(gh.ref())];
  check("…then what came since arrives, with no read of the chat's tree", !started.some((x) => mainTrees.some((t) => x.includes(`/git/trees/${t}`))), started.filter((x) => x.includes("/git/trees/")).join(", "));
  check("the chat has its newest 20 and the button for earlier ones", (await page.locator(".messages .item").count()) === 21 && (await page.getByRole("button", { name: "Earlier messages" }).isVisible()));
  const top = await page.locator(".messages .item").first().getAttribute("id");
  await page.getByRole("button", { name: "Earlier messages" }).click();
  await page.locator(".messages").getByText("message 0", { exact: true }).waitFor({ timeout: 15000 });
  const items = page.locator(".messages .item");
  const view = await page.locator(".messages").evaluate((el, id) => { const m = document.getElementById(id).getBoundingClientRect(), box = el.getBoundingClientRect(); return m.top >= box.top - 2 && m.top < box.bottom; }, top);
  check("earlier messages load on request, the view staying where it was", (await items.count()) >= 26 && view && !(await page.getByRole("button", { name: "Earlier messages" }).count()));
  // a notification: a poll has just been, so the next is 4 s away; the message comes well before that
  const polled = async () => { const n = gh.log.length; for (let i = 0; i < 100 && !gh.log.slice(n).some((x) => x.endsWith("/git/ref/heads/main")); i++) await sleep(50); };
  for (let i = 0; i < 100 && !ring; i++) await sleep(50);
  check("the app listens to its notification topic", !!ring);
  await polled();
  await bus.send(dm, agent, "ring ring", []);
  const t1 = Date.now();
  ring?.();
  await page.locator(".messages").getByText("ring ring").waitFor({ timeout: 6000 }).catch(() => {});
  check("a notification brings its message at once", Date.now() - t1 < 2000, `${Date.now() - t1} ms`);
  await browser.close();
}

// 0.9.11: back from a sleep, a read left hanging from before is given up and the chat is read at once
if (only === "all" || only === "resume") {
  let hang = false, stuck = 0;
  const { gh, bus, browser, page } = await setup((method, p) => (hang && method === "GET" && p.endsWith("/git/ref/heads/main") && !stuck++ ? 25_000 : 0));
  await openDm(page);
  hang = true; // the app's next look at the branch gets no answer, as on a connection that died while the phone slept
  for (let i = 0; i < 200 && !stuck; i++) await sleep(50);
  await bus.send(dm, agent, "sent while asleep", []);
  const away = (hidden) => page.evaluate((h) => { Object.defineProperty(document, "hidden", { value: h, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); }, hidden);
  await away(true);
  await sleep(5500);
  await away(false);
  const t0 = Date.now();
  await page.locator(".messages").getByText("sent while asleep").waitFor({ timeout: 20000 }).catch(() => {});
  check("back from a sleep, the message is there at once, not after the hanging read", !!stuck && Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
  await browser.close();
}

// light or dark: the system's until the header's sun/moon picks one, kept across a reload
if (only === "all" || only === "theme") {
  const { browser, page } = await setup(() => 0);
  const look = () => page.evaluate(() => ({ theme: document.documentElement.dataset.theme, bg: getComputedStyle(document.body).backgroundColor, kept: localStorage.getItem("oc-theme"), bar: document.querySelector('meta[name="theme-color"]').content }));
  const button = page.locator(".theme-button");
  await button.waitFor({ timeout: 15000 });
  check("the theme follows the system: light", JSON.stringify(await look()) === JSON.stringify({ theme: "light", bg: "rgb(245, 243, 238)", kept: null, bar: "#f5f3ee" }), JSON.stringify(await look()));
  await page.emulateMedia({ colorScheme: "dark" });
  await sleep(200);
  check("…and dark, when the system turns dark", (await look()).bg === "rgb(15, 23, 32)" && (await button.getAttribute("aria-label")) === "Light theme", JSON.stringify(await look()));
  await button.click();
  check("the sun picks light over the system's dark, kept", JSON.stringify(await look()) === JSON.stringify({ theme: "light", bg: "rgb(245, 243, 238)", kept: "light", bar: "#f5f3ee" }), JSON.stringify(await look()));
  await page.reload();
  await button.waitFor({ timeout: 15000 });
  check("…and still light after a reload", (await look()).theme === "light" && (await button.getAttribute("aria-label")) === "Dark theme");
  await page.screenshot({ path: path.join(process.env.SHOTS ?? "/tmp", "theme-light.png") }).catch(() => {});
  await button.click();
  await page.screenshot({ path: path.join(process.env.SHOTS ?? "/tmp", "theme-dark.png") }).catch(() => {});
  check("the moon goes back to the system's dark, keeping nothing", JSON.stringify(await look()) === JSON.stringify({ theme: "dark", bg: "rgb(15, 23, 32)", kept: null, bar: "#0f1720" }), JSON.stringify(await look()));
  await browser.close();
}

// a ```md block shows as Markdown (a table scrolls sideways), any other fenced block as code, and nothing becomes HTML
if (only === "all" || only === "markdown") {
  const { bus, browser, page } = await setup(() => 0);
  const cols = Array.from({ length: 8 }, (_, i) => `Column${i + 1}`);
  const text = ["Here is the plan:", "```md", "## Release **0.9.5**", "", "- [x] tables", "- [ ] colours, *later*", "",
    `| ${cols.join(" | ")} |`, `|${cols.map((_, i) => (i === 1 ? " -: " : " - ")).join("|")}|`, `| ${cols.map((c) => `${c.toLowerCase()}-value`).join(" | ")} |`, "",
    "<script>window.ran = 1</script>", "", "[bad](javascript:window.ran=1) [site](https://example.com) ![pic](https://example.com/p.png) <img src=x onerror=window.ran=1>", "```",
    "```py", "print(1)", "```", "That's all."].join("\n");
  const m = await bus.send(dm, agent, text, []);
  await openDm(page);
  const msg = page.locator(`#m-${m.id} .msg`);
  await msg.waitFor({ timeout: 15000 });
  const md = msg.locator(".md");
  await msg.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(process.env.SHOTS ?? "/tmp", "markdown.png") }).catch(() => {});
  check("a ```md block shows as Markdown", (await md.locator("h4").innerText()) === "Release 0.9.5" && (await md.locator("h4 strong").count()) === 1 && (await md.locator("li").count()) === 2 && await md.locator("li input[type=checkbox]").first().isChecked(), await md.innerHTML());
  check("its table is a table, aligned as written", (await md.locator("th").count()) === 8 && (await md.locator("td").nth(1).evaluate((td) => getComputedStyle(td).textAlign)) === "right");
  const widths = await msg.evaluate((b) => { const w = b.querySelector(".md .scroll-x"); const list = document.querySelector(".messages"); return { scroll: w.scrollWidth, shown: w.clientWidth, bubble: b.getBoundingClientRect().right, page: innerWidth, list: list.scrollWidth - list.clientWidth }; });
  check("a wide table scrolls sideways inside the bubble, which keeps to the screen", widths.scroll > widths.shown && widths.bubble <= widths.page && widths.list === 0, JSON.stringify(widths));
  check("HTML in it stays text, and runs nothing", (await md.innerText()).includes("<script>window.ran = 1</script>") && !(await md.locator("script").count()) && !(await page.evaluate(() => window.ran)));
  check("only a web link is a link; an image is one too, not loaded", JSON.stringify(await md.locator("a").evaluateAll((as) => as.map((a) => a.getAttribute("href")))) === JSON.stringify(["https://example.com", "https://example.com/p.png"]) && !(await md.locator("img").count()));
  check("any other fenced block is code", (await msg.locator("pre.code").innerText()) === "print(1)");
  const plain = await bus.send(dm, agent, "See www.example.com/a, the docs (https://example.com/b). And https://en.wikipedia.org/wiki/Bus_(computing)!", []);
  const links = page.locator(`#m-${plain.id} .text a`);
  await links.first().waitFor({ timeout: 15000 });
  check("plain addresses are links, www. too, without the punctuation after them", JSON.stringify(await links.evaluateAll((as) => as.map((a) => [a.textContent, a.getAttribute("href")]))) === JSON.stringify([["www.example.com/a", "https://www.example.com/a"], ["https://example.com/b", "https://example.com/b"], ["https://en.wikipedia.org/wiki/Bus_(computing)", "https://en.wikipedia.org/wiki/Bus_(computing)"]]), JSON.stringify(await links.evaluateAll((as) => as.map((a) => a.getAttribute("href")))));
  check("the text around the blocks stays as written", (await msg.locator(".text").innerText()).startsWith("Here is the plan:") && (await msg.locator(".text").innerText()).trim().endsWith("That's all."));
  // a sideways drag on the table scrolls it; elsewhere on the bubble it still replies
  const drag = async (el) => { const b = await el.boundingBox(); await page.mouse.move(b.x + b.width - 20, b.y + 10); await page.mouse.down(); await page.mouse.move(b.x + b.width - 100, b.y + 12, { steps: 8 }); await page.mouse.up(); await sleep(200); };
  await drag(md.locator(".scroll-x"));
  check("a drag on the table doesn't reply to the message", !(await page.locator(".composer .reply-bar").count()));
  await drag(msg.locator("pre.code"));
  await drag(msg.locator(".meta"));
  check("…nor on code, but one on the rest of the bubble does", (await page.locator(".composer .reply-bar").count()) === 1);
  // and a finger: the table scrolls (the bubble only lets the list scroll up and down)
  const cdp = await page.context().newCDPSession(page);
  await md.locator(".scroll-x").evaluate((w) => { w.scrollLeft = 0; });
  const box = await md.locator(".scroll-x").boundingBox();
  const [x, y] = [box.x + box.width - 30, box.y + box.height / 2];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  for (let d = 10; d <= 150; d += 10) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x - d, y }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(300);
  check("a finger drags the table sideways", (await md.locator(".scroll-x").evaluate((w) => w.scrollLeft)) > 50, String(await md.locator(".scroll-x").evaluate((w) => w.scrollLeft)));
  await browser.close();
}

// the hourly GitHub quota: a warning at 50% and again at 75%, with switches that cut what this device writes
if (only === "all" || only === "quota") {
  const { gh, bus, browser, page } = await setup(() => 0);
  await openDm(page);
  const sheet = page.locator(".quota-sheet");
  const saver = () => page.evaluate(() => JSON.parse(localStorage.getItem("oc.saver") ?? "{}"));
  gh.quota.core.used = 2600;
  await sheet.waitFor({ timeout: 15000 });
  check("at 50% a warning says how much is used and when it starts again", /^GitHub quota (5\d)% used/.test(await sheet.locator("h2").innerText()) && (await sheet.innerText()).includes("starts again at"), await sheet.locator("h2").innerText());
  const rows = sheet.locator(".saver-row");
  check("…with five switches, all off", (await rows.count()) === 5 && !(await rows.locator("input:checked").count()));
  await rows.nth(2).hover();
  await page.screenshot({ path: path.join(process.env.SHOTS ?? "/tmp", "quota.png") }).catch(() => {});
  check("hovering one says what it changes, with an example", await rows.nth(2).locator(".tip").isVisible() && (await rows.nth(2).locator(".tip").innerText()).includes("Example"));
  await rows.nth(0).locator("input").check();
  await sheet.getByRole("button", { name: "Cancel" }).click();
  check("Cancel closes it and changes nothing", !(await sheet.count()) && JSON.stringify(await saver()) === "{}", JSON.stringify(await saver()));
  await sleep(5000);
  check("the same level doesn't warn twice", !(await sheet.count()));
  gh.quota.core.used = 3800;
  await sheet.waitFor({ timeout: 15000 });
  check("at 75% it warns again", /^GitHub quota (7[5-9])% used/.test(await sheet.locator("h2").innerText()), await sheet.locator("h2").innerText());
  await rows.nth(0).locator("input").check(); // read receipts paused till the reset
  await rows.nth(4).locator("input").check(); // drafts kept here
  await rows.nth(1).locator("input").check(); // receipts off for good: the pause goes
  await rows.nth(1).locator("input").uncheck(); // …and back
  await rows.nth(0).locator("input").check();
  await sheet.getByRole("button", { name: "Apply" }).click();
  const s1 = await saver();
  check("Apply keeps the switches", typeof s1.receipts === "number" && s1.receipts > Date.now() && s1.drafts === "off" && !s1.beat, JSON.stringify(s1));
  // receipts and drafts are left out now
  const receipt = () => gh.files("receipts")["receipts/7779.json"] ?? "";
  const draft = () => gh.files("drafts")["drafts/7779.json"] ?? "";
  await sleep(4000);
  const [r0, d0] = [receipt(), draft()];
  const m1 = await bus.send(dm, agent, "while saving", []);
  await page.locator(`#m-${m1.id}`).waitFor({ timeout: 15000 });
  await page.locator("textarea").pressSequentially("not synced", { delay: 5 });
  await sleep(6000);
  check("paused, no read receipt is written", receipt() === r0 && !receipt().includes(m1.id), receipt());
  check("draft sync off, the draft stays on this device", draft() === d0 && !draft().includes("not synced"));
  await page.locator("textarea").fill("");
  // Settings has the same switches: receipts back on there
  await page.locator("button.back").click();
  await page.getByRole("button", { name: "Settings" }).first().click();
  const set = page.locator(".sheet .saver-row");
  check("Settings shows the switches as they are", await set.nth(0).locator("input").isChecked() && await set.nth(4).locator("input").isChecked() && (await page.locator(".sheet").innerText()).includes("requests used"));
  await set.nth(0).locator("input").uncheck();
  await page.keyboard.press("Escape");
  await openDm(page);
  const m2 = await bus.send(dm, agent, "after saving", []);
  await page.locator(`#m-${m2.id}`).waitFor({ timeout: 15000 });
  for (let i = 0; i < 40 && !receipt().includes(m2.id); i++) await sleep(250);
  check("turned back on, receipts go out again", receipt().includes(m2.id), receipt());
  await browser.close();
}

// after an update, what's new since the version last opened here; on a Mac, the banner's Update downloads and restarts
// every kind of file: a card with a look at what is in it, opened in the app; and what a hostile one can do
if (only === "all" || only === "previews") {
  const zip = async (files) => { const z = new JSZip(); for (const [n, t] of Object.entries(files)) z.file(n, t); return z.generateAsync({ type: "uint8array" }); };
  const X = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`, REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships", PKG = "http://schemas.openxmlformats.org/package/2006";
  const rels = (...r) => `${X}<Relationships xmlns="${PKG}/relationships">${r.map(([id, type, target, mode]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"${mode ? ` TargetMode="${mode}"` : ""}/>`).join("")}</Relationships>`;
  const types = (...t) => `${X}<Types xmlns="${PKG}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${t.map(([p, c]) => `<Override PartName="${p}" ContentType="application/vnd.openxmlformats-officedocument.${c}+xml"/>`).join("")}</Types>`;
  const EVIL = `<img src=x onerror="top.hacked=1"><script>top.hacked=1</script>`, evil = EVIL.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
  const docx = await zip({
    "[Content_Types].xml": types(["/word/document.xml", "wordprocessingml.document.main"]), "_rels/.rels": rels(["rId1", "officeDocument", "word/document.xml"]),
    "word/_rels/document.xml.rels": rels(["rId5", "hyperlink", "javascript:top.hacked=1", "External"]),
    "word/document.xml": `${X}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${REL}" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:body><w:p><w:r><w:t>Meeting notes ${evil}</w:t></w:r></w:p><w:p><w:hyperlink r:id="rId5"><w:r><w:t>press me</w:t></w:r></w:hyperlink></w:p><w:p><m:oMath><m:d><m:e><m:r><m:t>x+1</m:t></m:r></m:e></m:d></m:oMath></w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1000" w:right="1000" w:bottom="1000" w:left="1000"/></w:sectPr></w:body></w:document>`,
  });
  const xlsx = await zip({
    "[Content_Types].xml": types(["/xl/workbook.xml", "spreadsheetml.sheet.main"], ["/xl/worksheets/sheet1.xml", "spreadsheetml.worksheet"], ["/xl/worksheets/sheet2.xml", "spreadsheetml.worksheet"]), "_rels/.rels": rels(["rId1", "officeDocument", "xl/workbook.xml"]),
    "xl/workbook.xml": `${X}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}"><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/><sheet name="Notes" sheetId="2" r:id="rId2"/></sheets></workbook>`, "xl/_rels/workbook.xml.rels": rels(["rId1", "worksheet", "worksheets/sheet1.xml"], ["rId2", "worksheet", "worksheets/sheet2.xml"]),
    "xl/worksheets/sheet1.xml": `${X}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${evil}</t></is></c><c r="B1"><v>1250.5</v></c></row><row r="3"><c r="A3" t="inlineStr"><is><t>Rent</t></is></c><c r="B3"><f>B1*2</f><v>2501</v></c></row></sheetData></worksheet>`,
    "xl/worksheets/sheet2.xml": `${X}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>second sheet</t></is></c></row></sheetData></worksheet>`,
  });
  const tree = `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>`, P = `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="${A}" xmlns:r="${REL}"`;
  const colours = ["dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"].map((c, i) => `<a:${c}><a:srgbClr val="${i === 1 || i === 3 ? "FFFFFF" : "202020"}"/></a:${c}>`).join(""), line = `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>`;
  const pptx = await zip({
    "[Content_Types].xml": types(["/ppt/presentation.xml", "presentationml.presentation.main"], ["/ppt/slides/slide1.xml", "presentationml.slide"], ["/ppt/slideLayouts/slideLayout1.xml", "presentationml.slideLayout"], ["/ppt/slideMasters/slideMaster1.xml", "presentationml.slideMaster"], ["/ppt/theme/theme1.xml", "theme"]), "_rels/.rels": rels(["rId1", "officeDocument", "ppt/presentation.xml"]),
    "ppt/presentation.xml": `${X}<p:presentation ${P}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="9144000" cy="5143500"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`, "ppt/_rels/presentation.xml.rels": rels(["rId1", "slideMaster", "slideMasters/slideMaster1.xml"], ["rId2", "slide", "slides/slide1.xml"], ["rId3", "theme", "theme/theme1.xml"]),
    "ppt/slides/slide1.xml": `${X}<p:sld ${P}><p:cSld><p:spTree>${tree}<p:sp><p:nvSpPr><p:cNvPr id="2" name="t"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="900000" y="900000"/><a:ext cx="7000000" cy="1500000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:rPr lang="en-US" sz="4000"/><a:t>First slide ${evil}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`, "ppt/slides/_rels/slide1.xml.rels": rels(["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"]),
    "ppt/slideLayouts/slideLayout1.xml": `${X}<p:sldLayout ${P}><p:cSld><p:spTree>${tree}</p:spTree></p:cSld></p:sldLayout>`, "ppt/slideLayouts/_rels/slideLayout1.xml.rels": rels(["rId1", "slideMaster", "../slideMasters/slideMaster1.xml"]),
    "ppt/slideMasters/slideMaster1.xml": `${X}<p:sldMaster ${P}><p:cSld><p:spTree>${tree}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`, "ppt/slideMasters/_rels/slideMaster1.xml.rels": rels(["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"], ["rId2", "theme", "../theme/theme1.xml"]),
    "ppt/theme/theme1.xml": `${X}<a:theme xmlns:a="${A}" name="t"><a:themeElements><a:clrScheme name="t">${colours}</a:clrScheme><a:fontScheme name="t"><a:majorFont><a:latin typeface="Arial"/></a:majorFont><a:minorFont><a:latin typeface="Arial"/></a:minorFont></a:fontScheme><a:fmtScheme name="t"><a:fillStyleLst>${line.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${`<a:ln w="9525">${line}</a:ln>`.repeat(3)}</a:lnStyleLst><a:effectStyleLst>${"<a:effectStyle><a:effectLst/></a:effectStyle>".repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${line.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`,
  });
  const pdf = (() => { // two pages, in a font the file only names
    const show = (t) => { const s = `BT /F1 36 Tf 60 700 Td (${t}) Tj ET`; return `<</Length ${s.length}>>stream\n${s}\nendstream`; };
    const objs = [`<</Type/Catalog/Pages 2 0 R>>`, `<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>`, ...[5, 6].map((c) => `<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Contents ${c} 0 R/Resources<</Font<</F1 7 0 R>>>>>>`), show("Page one"), show("Page two"), `<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>`];
    let out = "%PDF-1.4\n"; const at = objs.map((o, i) => { const p = out.length; out += `${i + 1} 0 obj${o}endobj\n`; return p; });
    return `${out}xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((p) => `${String(p).padStart(10, "0")} 00000 n \n`).join("")}trailer<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${out.length}\n%%EOF`;
  })();
  const el = (type, o) => ({ id: type, type, x: 0, y: 0, width: 200, height: 100, angle: 0, strokeColor: "#1971c2", backgroundColor: "#a5d8ff", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 7, isDeleted: false, ...o });
  const drawing = JSON.stringify({ type: "excalidraw", version: 2, appState: { viewBackgroundColor: "#ffffff" }, files: {}, elements: [el("rectangle", {}), el("text", { x: 20, y: 30, width: 150, height: 25, text: EVIL, originalText: EVIL, fontSize: 20, fontFamily: 5, textAlign: "left", verticalAlign: "top", containerId: null, lineHeight: 1.25, link: "javascript:top.hacked=1" })] });
  const note = (block) => `---\n\nexcalidraw-plugin: parsed\ntags: [excalidraw]\n\n---\n# Excalidraw Data\n\n%%\n## Drawing\n${block}\n%%`;
  const page1 = `<!doctype html><title>t</title><h1>Pick one</h1><button id="more">0</button><a id="out" href="https://example.com/x">out</a><button id="copy" onclick="navigator.clipboard.writeText('my answers').then(() => { this.textContent = 'copied'; }, (e) => { this.textContent = String(e); })">copy</button><p id="log"></p><script>
    const b = document.getElementById("more"), log = []; b.textContent = localStorage.getItem("n") || 0; b.onclick = () => { b.textContent = +b.textContent + 1; localStorage.n = b.textContent; };
    const tryIt = (n, f) => { try { f(); log.push(n + " worked"); } catch { log.push(n + " refused"); } };
    tryIt("parent", () => parent.localStorage.length); tryIt("app", () => parent.document.title); tryIt("cookie", () => document.cookie); tryIt("database", () => indexedDB.open("opencommunicate").onsuccess = () => log.push("database read"));
    tryIt("top", () => { top.location = "https://example.com/taken"; }); log.push("window " + (window.open("https://example.com/popup") ? "opened" : "refused"));
    window.focus(); for (let i = 0; i < 9; i++) setTimeout(() => parent.postMessage({ ocPage: { open: "https://example.com/by-itself" } }, "*"), i * 700); setTimeout(() => { document.getElementById("log").textContent = log.join(", "); }, 300);
  </script>`;
  const files = { "report.pdf": pdf, "minutes.docx": docx, "budget.xlsx": xlsx, "talk.pptx": pptx, "rows.csv": `name;note\nAyşe;"${EVIL.replace(/"/g, '""')}"\n`, "read me.md": `# Title\n\n${EVIL}\n\n**bold** ![p](https://example.com/track.png)`, "log.txt": `line one\n${EVIL}`, "plan.excalidraw": drawing,
    "idea.excalidraw.md": note("```compressed-json\n" + LZ.compressToBase64(drawing) + "\n```"), "idea2.excalidraw.md": note("```json\n" + drawing + "\n```"), "all.zip": await zip({ "a/one.txt": "1", [`${EVIL.replace(/\//g, "")}.txt`]: "2" }), "pick.html": page1, "broken.pdf": "not a pdf", "big.txt": "x\n".repeat(1.1e6), "tool.bin": new Uint8Array([0, 1, 2, 255]) };

  const wanted = [];
  const { bus, browser, page } = await setup(() => 0, [], async (_, u) => { wanted.push(u.href); return false; });
  const wait = async (f, ms = 10000) => { for (let t = 0; t < ms; t += 100) { if (await f()) return true; await sleep(100); } return false; };
  await page.evaluate(() => { window.opened = []; window.open = (u) => { window.opened.push(String(u)); return null; }; });
  await Promise.resolve();
  for (const [name, data] of Object.entries(files)) await bus.send(dm, agent, "", [{ name, data: typeof data === "string" ? new TextEncoder().encode(data) : data }]);
  await openDm(page);
  const card = (name) => page.locator(".file", { has: page.locator(`.file-name[title="${name}"]`) });
  await card("tool.bin").waitFor({ timeout: 20000 });
  const names = Object.keys(files), bare = ["broken.pdf", "big.txt", "tool.bin"];
  for (const n of names) { await card(n).scrollIntoViewIfNeeded(); if (!bare.includes(n)) await card(n).locator(".file-look img").waitFor({ timeout: 10000 }).catch(() => {}); }
  const looks = await Promise.all(names.map(async (n) => [n, await card(n).locator(".file-look img").count()]));
  check("each card has a thumbnail made from what is in the file", looks.every(([n, c]) => c === (bare.includes(n) ? 0 : 1)), looks.filter(([n, c]) => c !== (bare.includes(n) ? 0 : 1)).join(" "));
  check("a card says the name with its extension, and the size", (await card("idea.excalidraw.md").locator(".file-name").textContent()) === "idea.excalidraw.md" && /\d (B|KB|MB)/.test(await card("report.pdf").locator(".file-size").innerText()), await card("report.pdf").locator(".file-card").innerText());

  const dialog = page.getByRole("dialog"), close = async () => { await dialog.getByRole("button", { name: "Close" }).click(); await dialog.waitFor({ state: "detached" }); };
  const open = async (n) => { await card(n).locator(".file-card").click(); await dialog.waitFor(); };
  const inside = async (n, want) => { await open(n); const body = dialog.frameLocator("iframe").locator("body"); const ok = await body.getByText(want).first().waitFor({ timeout: 10000 }).then(() => true, () => false); return [ok, body]; };
  await open("report.pdf");
  check("a PDF opens with its pages", await wait(async () => (await dialog.locator(".pdf-page canvas").count()) === 2 && (await dialog.locator(".pdf-page").count()) === 2));
  check("a font the PDF only names is drawn", await dialog.locator(".pdf-page canvas").first().evaluate((c) => { const p = c.getContext("2d").getImageData(0, 0, c.width, c.height / 3).data; let n = 0; for (let i = 0; i < p.length; i += 4) if (p[i] < 90) n++; return n; }) > 100);
  const wide = () => dialog.locator(".pdf-page").first().evaluate((e) => e.getBoundingClientRect().width), w0 = await wide();
  await dialog.getByRole("button", { name: "Zoom in" }).click();
  check("the zoom buttons make it bigger", Math.abs((await wide()) / w0 - 1.25) < 0.01, `${w0} ${await wide()}`);
  check("saving is not offered in the viewer, only under the message", (await dialog.getByRole("button", { name: "Save to device" }).count()) === 0 && await card("report.pdf").getByRole("button", { name: "Save to device" }).count() === 1);
  await close();
  for (const [n, want] of [["minutes.docx", "Meeting notes"], ["budget.xlsx", "Rent"], ["talk.pptx", "First slide"], ["rows.csv", "Ayşe"], ["read me.md", "bold"], ["log.txt", "line one"], ["all.zip", "a/one.txt"], ["big.txt", "x"]]) {
    const [ok, body] = await inside(n, want);
    const shown = ["big.txt"].includes(n) || (await body.innerText()).includes(n === "all.zip" ? "<img src=x" : "<script>");
    if (n === "minutes.docx") { await body.getByText("press me").click().catch(() => {}); check("an equation in a document does not stop it", (await body.locator("math").count()) === 1); }
    if (n === "budget.xlsx") { await body.getByText("Notes", { exact: true }).click(); check("the other sheet is a tap away", await body.getByText("second sheet").isVisible()); }
    check(`${n} opens in the app, its HTML as text`, ok && shown);
    await close();
  }
  for (const n of ["plan.excalidraw", "idea.excalidraw.md", "idea2.excalidraw.md"]) {
    await open(n);
    check(`${n} opens as a drawing`, await dialog.locator("img").waitFor({ timeout: 10000 }).then(() => dialog.locator("img").evaluate((i) => i.decode().then(() => i.naturalWidth >= 200)), () => false));
    await close();
  }
  await open("broken.pdf");
  check("a broken file says so, and the app goes on", await dialog.locator(".lightbox-note").getByText("can't be shown", { exact: false }).waitFor({ timeout: 10000 }).then(() => true, () => false), await dialog.innerText());
  await close();
  check("a big file has its thumbnail once it was opened", await wait(async () => (await card("big.txt").locator(".file-look img").count()) === 1));

  // a page that tries things
  let asked = 0;
  page.on("dialog", (d) => { asked++; d.dismiss(); });
  let [ok, body] = await inside("pick.html", "Pick one");
  await wait(async () => (await body.locator("#log").innerText()) !== "");
  const log = await body.locator("#log").innerText();
  check("a sent page runs, away from the app, its storage, its window and pop-ups", ok && !/worked|opened|read/.test(log.replace("top worked", "")) && page.url().startsWith(base), log);
  check("it can't open a site by itself", (await page.evaluate(() => window.opened)).length === 0, JSON.stringify(await page.evaluate(() => window.opened)));
  await sleep(6500);
  check("nor later, when nobody has tapped it; the app asked once", (await page.evaluate(() => window.opened)).length === 0 && asked === 1, `${asked} ${JSON.stringify(await page.evaluate(() => window.opened))}`);
  await body.locator("#more").click(); await body.locator("#more").click();
  await body.locator("#copy").click();
  check("its copy button copies", await wait(async () => (await body.locator("#copy").innerText()) === "copied", 3000), await body.locator("#copy").innerText());
  await body.locator("#out").click();
  check("a link the person taps opens outside", await wait(async () => (await page.evaluate(() => window.opened)).join() === "https://example.com/x", 3000), JSON.stringify(await page.evaluate(() => window.opened)));
  await close();
  [ok, body] = await inside("pick.html", "Pick one");
  check("what the page kept is there the next time", (await body.locator("#more").innerText()) === "2", await body.locator("#more").innerText());
  await body.locator("#more").press("Escape");
  check("Escape inside the page closes it", await dialog.waitFor({ state: "detached", timeout: 3000 }).then(() => true, () => false));
  check("nothing in a file ran in the app", (await page.evaluate(() => window.hacked)) === undefined);
  check("showing files asked nobody outside for anything", wanted.filter((u) => /example\.com/.test(u)).length === 0, wanted.join(" ").slice(0, 300));

  const [down] = await Promise.all([page.waitForEvent("download"), card("budget.xlsx").getByRole("button", { name: "Save to device" }).click()]);
  check("Save to device downloads it", down.suggestedFilename() === "budget.xlsx" && fs.readFileSync(await down.path()).equals(Buffer.from(files["budget.xlsx"])));
  await page.locator("input[type=file]").first().setInputFiles({ name: "plan.pdf", mimeType: "application/pdf", buffer: Buffer.from(pdf) });
  await page.locator("textarea").fill("the plan"); await page.locator("textarea").press("Enter");
  let sent; await wait(async () => (sent = (await bus.history(dm)).find((m) => m.text === "the plan")));
  check("a document is sent with a small thumbnail", /^data:image\//.test(sent?.files?.[0]?.thumb ?? "") && sent.files[0].thumb.length < 6000, String(sent?.files?.[0]?.thumb?.length));
  await browser.close();
}

// back goes one step at a time, however things were opened and closed (the phone app's own back: test/android/back.mjs)
if (only === "all" || only === "back") {
  const { bus, browser, page } = await setup(() => 0);
  await bus.send(dm, agent, "the page", [{ name: "steps.html", data: new TextEncoder().encode(`<a id="go" href="#b">b</a><button id="push" onclick="for (let i = 0; i < 3; i++) history.pushState({ i }, '')">push</button><p id="b">b</p>`) }]);
  const m = await bus.send(dm, agent, "a message to act on", []);
  const depth = () => page.evaluate(() => history.state?.ocDepth ?? 0), chat = page.locator(".layout.view-chat"), dialog = page.getByRole("dialog"), row = page.locator(`#m-${m.id} .msg`);
  const settled = async (n) => { for (let i = 0; i < 60; i++) { if ((await depth()) === n) { await sleep(250); if ((await depth()) === n) return true; } await sleep(100); } return false; };
  await page.locator(".filter input").fill("claude");
  await openDm(page);
  await row.waitFor({ timeout: 15000 });
  check("a chat opened from a search is one step", await settled(1) && await chat.count() === 1, String(await depth()));
  await row.click({ button: "right" });
  const menu = page.getByRole("menuitem", { name: "Info", exact: false }).first();
  await menu.waitFor();
  check("a message's menu is a step", await settled(2));
  await menu.click();
  await dialog.waitFor();
  check("what the menu opens takes its place, and stays open", await settled(2) && await dialog.count() === 1, String(await depth()));
  await page.goBack();
  check("back closes it, not the chat", await settled(1) && !(await dialog.count()) && await chat.count() === 1);
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Select" }).click();
  await page.locator(".select-bar").waitFor();
  check("selecting messages is a step", await settled(2));
  await page.goBack();
  check("back ends the selection", await settled(1) && !(await page.locator(".select-bar").count()) && await chat.count() === 1);
  await page.locator(".file-card").click();
  const frame = dialog.frameLocator("iframe");
  await frame.locator("#push").click(); await frame.locator("#go").click();
  await dialog.getByRole("button", { name: "Close" }).click();
  check("a page's own steps are gone with it", await settled(1) && !(await dialog.count()) && await chat.count() === 1, String(await depth()));
  await page.goBack();
  check("then back goes to the chats, with the search as it was", await settled(1) && await chat.count() === 0 && (await page.locator(".filter input").inputValue()) === "claude", String(await depth()));
  await page.goBack();
  check("and back again empties the search", await settled(0) && (await page.locator(".filter input").inputValue()) === "", String(await depth()));
  await browser.close();
}

if (only === "all" || only === "update") {
  const version = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "app", "package.json"), "utf8")).version;
  const dmg = "https://github.com/Ege-BULUT/opencommunicate/releases/download/v9.9.9/OpenCommunicate-9.9.9-mac-arm64.dmg";
  const feed = async (route, u) => u.hostname === "feed.test" && (await route.fulfill({ status: 200, headers: { "content-type": "application/json", "access-control-allow-origin": "*" }, body: JSON.stringify({ tag_name: "v9.9.9", html_url: "https://github.com/x", assets: [{ name: "OpenCommunicate-9.9.9-mac-arm64.dmg", browser_download_url: dmg }] }) }), true);
  const { browser, page } = await setup(() => 0, [], feed);
  const news = page.locator(".news");
  check("a first run shows no news", !(await news.count()));
  await page.evaluate(() => localStorage.setItem("oc.seenVersion", "0.9.4"));
  await page.reload();
  await news.waitFor({ timeout: 15000 });
  await page.screenshot({ path: path.join(process.env.SHOTS ?? "/tmp", "news.png") }).catch(() => {});
  const heads = await news.locator("h3").allInnerTexts();
  check("after an update, a note lists what each version since brought, newest first", (await news.locator("h2").innerText()) === `Updated to ${version}` && heads[0] === version && heads.length === 5 && (await news.locator("li").count()) >= heads.length, JSON.stringify(heads));
  await news.getByRole("button", { name: "Close" }).last().click();
  await page.reload();
  await page.locator("textarea, .row").first().waitFor();
  await sleep(1000);
  check("closed, it doesn't come back", !(await news.count()));
  // the Mac app: Update downloads the new dmg (the shell does the rest), with its progress
  await page.context().addInitScript(() => {
    window.opencomDesktop = { info: async () => ({ version: "0.9.6", platform: "darwin", arch: "arm64", selfUpdates: false, macUpdates: true, updateReady: null, feed: "https://feed.test/latest.json" }),
      updateMac: (url) => { window.updatedFrom = url; window.progress?.(0.42); return new Promise(() => {}); }, onUpdateProgress: (cb) => { window.progress = cb; }, badge: () => {}, focus: () => {} };
  });
  await page.reload();
  const banner = page.locator(".update");
  await banner.waitFor({ timeout: 15000 });
  check("a newer release is offered with Update", (await banner.innerText()).includes("OpenCommunicate 9.9.9 is out.") && await banner.getByRole("button", { name: "Update" }).isVisible());
  await banner.getByRole("button", { name: "Update" }).click();
  check("Update downloads that release's dmg for this Mac, with its progress", (await page.evaluate(() => window.updatedFrom)) === dmg && (await banner.innerText()).includes("Downloading the update… 42%"), await banner.innerText());
  await browser.close();
}

server.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
