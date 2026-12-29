// The phone's back gesture on an emulator, in a chat against the in-memory GitHub (chat.mjs): one step at a time, from a full
// screen video to the chat, from the chat to the list, from the list out. Install the debug APK, then:
//   VIDEO=<a small .mp4> node test/android/back.mjs
import fs from "node:fs";
import { PKG, adb, agent, bus, check, dm, done, results, run, shown, sleep } from "./chat.mjs";

const until = async (f, ms = 15000) => { for (let t = 0; t < ms; t += 250) { const v = await f(); if (v) return v; await sleep(250); } return null; };
const here = () => adb("shell", "dumpsys activity activities | grep -m1 -E 'topResumedActivity|mResumedActivity' || true").includes(`${PKG}/`);
const back = async () => { adb("shell", "input", "keyevent", "BACK"); await sleep(1200); };
const is = (sel) => run(`!!document.querySelector(${JSON.stringify(sel)})`);
try {
  await bus.send(dm, agent, "", [{ name: "clip.mp4", type: "video/mp4", data: new Uint8Array(fs.readFileSync(process.env.VIDEO)) }]);
  await bus.send(dm, agent, "", [{ name: "steps.html", data: new TextEncoder().encode(`<script>for (let i = 0; i < 5; i++) history.pushState({ i }, "")</script>steps`) }]);
  await until(() => is(".file-card"));
  await run(`document.querySelector(".media-preview")?.click(); 1`);
  await until(() => is(".messages video"));
  const full = await run(`document.querySelector(".messages video").requestFullscreen().then(() => "ok", (e) => String(e))`);
  await sleep(1500);
  await back();
  check("back from a full screen video: the chat it is in", full === "ok" && here() && (await run(shown)) && !(await run(`!!document.fullscreenElement`)), full);
  await run(`document.querySelector(".file-card").click(); 1`);
  await until(() => is(".papers-stage iframe"));
  await sleep(1000);
  await back();
  check("back from an open file, whatever steps its page took: the chat", here() && (await run(shown)) && !(await is(".lightbox")));
  await run(`document.querySelector("header .icon.info:last-child").click(); 1`);
  await until(() => is(".sheet"));
  await back();
  check("back from the details: the chat", here() && (await run(shown)) && !(await is(".sheet")));
  await back();
  check("back from the chat: the chats", here() && !(await run(shown)));
  await back();
  check("back from the chats leaves the app", !here());
} finally { done(); }
process.exit(results.every(Boolean) ? 0 : 1);
