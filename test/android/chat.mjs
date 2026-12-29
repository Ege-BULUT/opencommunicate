// What the tests on an emulator share: the installed debug APK, signed in to a chat against the in-memory GitHub, with its DM open.
// The page's requests are caught through Chrome DevTools (api.github.com goes to the fake, anything else fails), so
// nothing leaves the machine. Importing it starts the app with nothing stored.
import { execFileSync } from "node:child_process";
import { fakeGitHub } from "../fakegh.mjs";
import { Bus, dmChannel } from "../../core/src/index.ts";
import { setUpKeys } from "../../core/src/e2e.ts";
export const ADB = `${process.env.ANDROID_HOME ?? `${process.env.HOME}/Library/Android/sdk`}/platform-tools/adb`;
export const PKG = "com.egebulut.opencommunicate";
export const adb = (...a) => execFileSync(ADB, a, { encoding: "utf8", stdio: "pipe" }).trim();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const results = [];
export const check = (name, ok, extra = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`); };

const REPO = "ege/team-chat";
export const ege = { id: "7779", nick: "ege-bulut", kind: "person", login: "ege", joinedAt: "2026-10-01T00:00:00.000Z" };
export const agent = { id: "2082", nick: "claude-oc", kind: "agent", login: "ege", joinedAt: "2026-10-01T00:00:00.000Z" };
export const dm = dmChannel(ege.id, agent.id);
export const gh = fakeGitHub();
export const bus = new Bus({ repo: REPO, token: "t", fetch: gh.fetch });
await bus.commit({
  "opencommunicate.json": JSON.stringify({ protocol: 1, name: "team-chat", createdAt: "2026-10-01T00:00:00.000Z" }),
  "devices/7779.json": JSON.stringify(ege), "devices/2082.json": JSON.stringify(agent), "channels/all/.keep": "",
}, "setup");
bus.keys = setUpKeys(bus, agent.id, { stored: null, save: () => {}, members: (ch) => bus.membersOf(ch) });
await bus.keys;

// the app with nothing stored; its background check gets an address that leads nowhere
adb("shell", "pm", "clear", PKG);
adb("shell", "pm", "grant", PKG, "android.permission.POST_NOTIFICATIONS"); // or Android asks over the app, which then can't read the clipboard
execFileSync(ADB, ["shell", `run-as ${PKG} sh -c 'mkdir -p files && cat > files/oc-dev-api.txt'`], { input: "http://127.0.0.1:9" });
adb("shell", "am", "start", "-n", `${PKG}/.MainActivity`);
let pid = "";
for (let i = 0; i < 40 && !pid; i++) { await sleep(250); try { pid = adb("shell", "pidof", PKG); } catch { /* not yet */ } }
await sleep(1500);
adb("forward", "tcp:9333", `localabstract:webview_devtools_remote_${pid}`);
let page;
for (let i = 0; i < 40 && !page; i++) { try { page = (await (await fetch("http://127.0.0.1:9333/json")).json()).find((p) => p.type === "page"); } catch { await sleep(250); } } // the WebView's DevTools come up with the page
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let next = 1;
const waiting = new Map();
export const send = (method, params = {}) => new Promise((r) => { const id = next++; waiting.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
export const run = (expression) => send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true })
  .then((m) => m.result?.exceptionDetails ? { error: m.result.exceptionDetails.exception?.description ?? m.result.exceptionDetails.text } : m.result?.result?.value);
export const outside = [];
const calls = [];
ws.addEventListener("message", async (e) => {
  const m = JSON.parse(e.data);
  if (m.id) return waiting.get(m.id)?.(m);
  if (m.method !== "Fetch.requestPaused") return;
  const { requestId, request } = m.params;
  const u = new URL(request.url);
  if (u.hostname === "localhost") return send("Fetch.continueRequest", { requestId });
  if (u.hostname !== "api.github.com") { outside.push(request.url); return send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }); }
  const cors = [{ name: "access-control-allow-origin", value: "*" }, { name: "access-control-expose-headers", value: "etag" }];
  if (request.method === "OPTIONS") return send("Fetch.fulfillRequest", { requestId, responseCode: 204, responseHeaders: [...cors, { name: "access-control-allow-methods", value: "GET, POST, PATCH, PUT, DELETE" }, { name: "access-control-allow-headers", value: Object.entries(request.headers).find(([k]) => k.toLowerCase() === "access-control-request-headers")?.[1] ?? "*" }] });
  const body = request.postDataEntries ? Buffer.concat(request.postDataEntries.map((p) => Buffer.from(p.bytes ?? "", "base64"))).toString() : request.postData ?? "";
  const r = await gh.handle(request.method, request.url, Object.fromEntries(Object.entries(request.headers).map(([k, v]) => [k.toLowerCase(), v])), body);
  calls.push(`${request.method} ${u.pathname}${u.search} ${body.length} -> ${r.status}`);
  send("Fetch.fulfillRequest", { requestId, responseCode: r.status, responseHeaders: [...Object.entries(r.headers ?? {}).map(([name, value]) => ({ name, value: String(value) })), ...cors], body: Buffer.from(r.body ?? "").toString("base64") });
});
await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });

// signed in to the fake chat, then the page again
const session = { repo: REPO, token: "t", device: ege, source: "app", account: "ege" };
await run(`localStorage.setItem("oc.chats", ${JSON.stringify(JSON.stringify({ chats: [session], active: REPO, savedAt: Date.now() }))}); localStorage.setItem("oc.auth", ${JSON.stringify(JSON.stringify({ ege: { token: "t", at: Date.now() } }))}); location.reload(); 1`);
for (let i = 0; i < 100 && !gh.files("keys")?.["keys/7779.json"]; i++) await sleep(200);
await sleep(1000);
export const shown = `document.querySelector(".layout.view-chat .composer textarea")?.getBoundingClientRect().width > 0`;
for (let i = 0; i < 40 && !(await run(shown)); i++) { await run(`[...document.querySelectorAll("button.row")].find((b) => b.textContent.includes("claude-oc"))?.click(); 1`); await sleep(250); }
check("the DM is open", await run(shown));

/** Closes the test: no test chat is left behind. */
export function done() {
  ws.close();
  adb("forward", "--remove", "tcp:9333");
  adb("shell", "pm", "clear", PKG);
  console.log(`${results.filter(Boolean).length}/${results.length}`);
}
