/* OpenCommunicate core: a chat bus on top of one private GitHub repository.
 *
 * Every message is its own file, so two devices writing at once never touch the same path; only the
 * branch pointer can race, and a write simply retries on the new head. Devices poll the branch head
 * with an ETag (a "304 Not Modified" does not count against GitHub's rate limit) and, when it moves,
 * ask GitHub which files changed. Files are read many to a GraphQL query and written one GraphQL call to a
 * commit, which spares the REST quota every device of an account shares. Works in Node (CLI) and in a
 * browser/WebView (app).
 *
 * Repository layout (protocol 1, see docs/PROTOCOL.md). A message file changes after it is written only when its
 * author edits or deletes it (Bus.amend), with a notice in the same channel.
 *
 *   opencommunicate.json                 { protocol, name, createdAt }
 *   devices/<id>.json                    { id, nick, kind, login, joinedAt, notify?, quiet?, picture? }
 *   auth/<id>.json                       { alg, iter, salt, hash } — the device's password, see hashPassword
 *   pictures/<id>-<rand>.<ext>           profile photos, 50 KB at most
 *   channels/all/<message>.json          everyone; also system notices (join, group created)
 *   channels/dm-<a>-<b>/<message>.json   two devices, ids sorted
 *   channels/g-<slug>-<rand>/meta.json   { name, members, admins, createdBy, createdAt } + messages
 *   channels/<ch>/files/<message id>-<name>   attachments
 *   branch "presence": presence/<id>.json   { id, lastSeen, status? } — rewritten, never grows main's history
 *   branch "receipts": receipts/<id>.json   { id, channels: { <ch>: { delivered?, read? } } } — see Receipt
 *   branch "pins": pins/<id>.json           { id, pins: [{ channel, id, at }] }, see Pin
 *   branch "reactions": reactions/<id>.json { id, reactions: { "<channel>/<message id>": emoji } }, see Reaction
 *   branch "drafts": drafts/<id>.json       { id, drafts: { <channel>: { text, at } } } — orphan commits, see Draft
 */

import { paletteFor as defaultPalette } from "./art.ts";
import type { Keyring, Sealed } from "./e2e.ts";

export const PROTOCOL = 1;

export type Kind = "person" | "phone" | "desktop" | "agent";
/** Per-channel notification setting: only mentions, or nothing; `until` (ISO time) ends it, none means for good. */
export type Quiet = { mode: "mentions" | "off"; until?: string };
/** A profile picture: generated art ({ seed, palette }, see art.ts) or a photo file in the repo (≤ 50 KB). */
export type Picture = { seed: string; palette: string } | { photo: string };
export type Device = { id: string; nick: string; kind: Kind; login?: string; joinedAt: string; notify?: string; quiet?: Record<string, Quiet>; picture?: Picture };
export type Group = { channel: string; name: string; members: string[]; admins?: string[]; createdBy: string; createdAt: string };
export type GroupChange =
  | { type: "add"; ids: string[] }
  | { type: "remove"; id: string }
  | { type: "admin"; id: string; on: boolean }
  | { type: "rename"; name: string }
  | { type: "leave" };
/** An attachment. Images and videos sent from the apps also carry their size and a tiny preview (a data URL of
 *  about 1 KB), so a chat shows what it is before anyone downloads it. */
/** An attachment. `voice`: a voice message (recorded in the app; the message's text is what it says, written out
 *  and checked by the sender), `dur` its length in seconds. */
export type FileRef = { name: string; path: string; size: number; type?: string; w?: number; h?: number; thumb?: string; voice?: boolean; dur?: number; k?: string; iv?: string }; // k, iv: an encrypted file's epoch and nonce (see e2e.ts)
export type Upload = { name: string; data: Uint8Array } & Pick<FileRef, "type" | "w" | "h" | "thumb" | "voice" | "dur">;
export const PHOTO_MAX = 50 * 1024;
/**
 * How far a device has got in one channel, as message ids (which sort by time): `delivered` is the newest message
 * its client has fetched, `read` the newest one it has shown. Both only move forward. Each device writes only its
 * own file, receipts/<id>.json on the "receipts" branch, so two devices never edit the same path, and main keeps
 * no history of them. A device that turns read receipts off writes no `read`.
 */
export type Receipt = { delivered?: string; read?: string };
export type Receipts = Record<string, Record<string, Receipt>>; // device id -> channel -> receipt
/**
 * A pinned message (WhatsApp's starred messages): `id` in `channel`, pinned at `at`. Pins belong to the account
 * (nick#id), so every app signed in as it shares them, and no one else sees them; kept in pins/<id>.json on the
 * "pins" branch like receipts, newest first.
 */
export type Pin = { channel: string; id: string; at: string };
/**
 * A reaction to a message: one of four, so a person and an agent read them the same way. An account (nick#id) has
 * at most one per message; reacting again replaces it. Kept in reactions/<id>.json on the "reactions" branch, like
 * receipts and pins, so main gets no history of them and two accounts never write the same file.
 */
export const REACTIONS = ["👍", "👎", "🙂", "❤️"] as const;
export type Reaction = (typeof REACTIONS)[number];
/** Plain words for the reactions, for the command line: `opencom react <chat> <id> up`. */
export const REACTION_NAMES: Record<string, Reaction> = { up: "👍", down: "👎", smile: "🙂", heart: "❤️" };
export type Reactions = Record<string, Record<string, Reaction>>; // device id -> "<channel>/<message id>" -> reaction
export const reactionKey = (m: Pick<Message, "channel" | "id">) => `${m.channel}/${m.id}`;

/** The reactions on one message, in REACTIONS order, each with who gave it. */
export function reactionsOn(m: Pick<Message, "channel" | "id">, all: Reactions): { emoji: Reaction; ids: string[] }[] {
  const key = reactionKey(m);
  return REACTIONS.map((emoji) => ({ emoji, ids: Object.keys(all).filter((id) => all[id][key] === emoji).sort() })).filter((r) => r.ids.length);
}

/**
 * What an account has typed in a chat and not sent yet, so it is there again after the app closes and on every
 * device signed in as it. Kept in drafts/<id>.json on the "drafts" branch with orphan commits, like presence: a
 * draft changes often, and its old versions are worth nothing.
 */
export type Draft = { text: string; at: string };
export type Drafts = Record<string, Draft>; // channel -> draft

/** When a device was last seen, and what it says it is doing (an agent's "deploying 0.8.5"), if anything. */
export type Presence = { lastSeen: string; status?: string };
export const STATUS_MAX = 100;

/** WhatsApp's ticks for one of my messages: sent (one), delivered to everyone (two), read by everyone (two blue). */
export type Ticks = "sent" | "delivered" | "read";
export type Message = {
  v: 1;
  id: string;
  channel: string;
  from: string;
  fromNick: string;
  ts: string;
  text: string;
  files?: FileRef[];
  replyTo?: string;              // the id of a message in the same channel this one quotes
  quotes?: string[];             // more messages of the channel it quotes, after replyTo (older apps show only replyTo)
  forwarded?: boolean;          // this text/files came from someone else's message (author hidden, shown "forwarded")
  edited?: string;              // when the text was last changed; `edits` keeps what it said before, oldest first
  edits?: { text: string; at: string }[];
  deleted?: string;             // when its author deleted it: text, files and edits are gone, the rest stays
  ask?: string[];               // choices to pick from (an agent's question): the apps show a button for each, and one to write something else
  answer?: { choice: number | null }; // this message answers `replyTo`, an ask: the index of the choice picked (the text is that choice word
                                // for word), or null when the answer was written
  closed?: { at: string; note: string }; // an ask its author closed: it takes no more answers (note: why, e.g. "answered in the terminal")
  enc?: Sealed;                 // end-to-end encrypted (0.9.0): text, files, ask and edits are sealed in here (e2e.ts); `text` is a placeholder
  locked?: boolean;             // read, not stored: encrypted, and this device has no key for it (yet)
  /** A notice: someone joined, made or changed a group, or edited or deleted message `target` of this channel. */
  system?: { type: "join" | "group" | "change" | "edit" | "delete" | "close"; device?: Device; group?: Group; change?: GroupChange; target?: string };
};
/** An edit, delete or close notice: a line at the end of the chat saying a message changed, so everyone (and every
 *  agent watching) learns of it; the apps read the message again and count no unread for it. */
export const isEditNotice = (m: Pick<Message, "system">) => m.system?.type === "edit" || m.system?.type === "delete" || m.system?.type === "close";

export const handle = (d: Pick<Device, "nick" | "id">) => `${d.nick}#${d.id}`;

const HIDDEN = "••••";
const SECRET_NAME = String.raw`[\w.-]*(?:pass(?:word|wd|phrase)?|pwd|secret|token|key|credentials?|auth(?:orization)?|cookie)`;
const SECRET_VALUE = String.raw`("(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'&;|<>]+)`;
/** `s` (a command a permission prompt sends to the phone, kept in the chat's history for good) with what looks like
 *  a secret hidden: private key blocks, tokens by their prefix (ghp_, sk-, xoxb-, AKIA…), JWTs, Authorization and
 *  Cookie headers, the password in a URL or after curl -u, and the value of anything named like a secret
 *  (GITHUB_TOKEN=…, --password …, "api_key": "…").
 *  ponytail: patterns only; a secret with no telltale name or prefix (mysql -pX, sshpass -p X) still shows. */
export function hideSecrets(s: string): string {
  const quoted = (v: string) => (v[0] === '"' || v[0] === "'" ? v[0] + HIDDEN + v[0] : HIDDEN);
  return s
    .replace(/-----BEGIN ([A-Z ]*)PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, `-----BEGIN $1PRIVATE KEY----- ${HIDDEN}`)
    .replace(/\b(gh[pousr]_|github_pat_|glpat-|xox[abprs]-|sk-|npm_|AIza|hf_)[\w-]{20,}/g, `$1${HIDDEN}`)
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, `AKIA${HIDDEN}`)
    .replace(/\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]*/g, HIDDEN)
    .replace(/\b((?:proxy-)?authorization|cookie)\s*:\s*[^"'\\\n]+/gi, `$1: ${HIDDEN}`)
    .replace(/(\/\/[^\s/:@]+:)[^\s/@]+@/g, `$1${HIDDEN}@`)
    .replace(/((?:^|\s)(?:-u|--user)(?:\s+|=)[^\s:"']+:)[^\s"']+/g, `$1${HIDDEN}`)
    .replace(new RegExp(String.raw`((?<![\w.-])--?${SECRET_NAME}\s+|\b${SECRET_NAME}\s*[=:]\s*|"${SECRET_NAME}"\s*:\s*)${SECRET_VALUE}`, "gi"), (all, k, v) => (v.startsWith(HIDDEN) ? all : k + quoted(v)));
}
/** A new chat repository's name: what the person typed, made a valid GitHub name, always ending in "-chat". */
export const chatRepoName = (typed: string) => {
  const base = typed.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|-+$/g, "").replace(/-?chat$/i, "");
  return base ? `${base}-chat` : "chat";
};
/** Repositories to offer for a chat: names with "opencommunicate" or "chat" in them first, otherwise in the given order. */
export const looksLikeChat = (repo: string) => /opencommunicate|chat/i.test(repo.split("/")[1] ?? repo);
export const chatReposFirst = (names: string[]) => [...names.filter(looksLikeChat), ...names.filter((n) => !looksLikeChat(n))];
export const dmChannel = (a: string, b: string) => `dm-${[a, b].sort().join("-")}`;
export const isDm = (ch: string) => /^dm-\d{4}-\d{4}$/.test(ch);
export const dmPeer = (ch: string, me: string) => ch.slice(3).split("-").find((x) => x !== me) ?? me;
/** Group admins. Groups made before admins existed are run by their creator; a group with members always has one. */
export function groupAdmins(g: Group): string[] {
  const admins = (g.admins ?? [g.createdBy]).filter((id) => g.members.includes(id));
  return admins.length ? admins : g.members.slice(0, 1);
}

/**
 * A group after `by` makes `change`; throws when `by` may not make it. Admins add, remove, promote and rename;
 * any member may leave, and when the last admin leaves the longest-standing member takes over. These rights are
 * kept by the clients: whoever can write to the repository could still edit meta.json by hand.
 */
export function applyGroupChange(g: Group, change: GroupChange, by: string): Group {
  if (!g.members.includes(by)) throw new Error("Only members can change the group.");
  const admins = groupAdmins(g);
  const need = () => { if (!admins.includes(by)) throw new Error("Only group admins can do that."); };
  const member = (id: string) => { if (!g.members.includes(id)) throw new Error(`${id} is not in the group.`); };
  switch (change.type) {
    case "add":
      need();
      return { ...g, admins, members: [...new Set([...g.members, ...change.ids])] };
    case "remove":
      need(); member(change.id);
      if (change.id === by) throw new Error("To leave the group, leave it.");
      return { ...g, members: g.members.filter((x) => x !== change.id), admins: admins.filter((x) => x !== change.id) };
    case "admin": {
      need(); member(change.id);
      const next = change.on ? [...new Set([...admins, change.id])] : admins.filter((x) => x !== change.id);
      if (!next.length) throw new Error("A group needs at least one admin.");
      return { ...g, admins: next };
    }
    case "rename": {
      need();
      const name = change.name.trim().slice(0, 40);
      if (!name) throw new Error("A group needs a name.");
      return { ...g, admins, name };
    }
    case "leave": {
      const members = g.members.filter((x) => x !== by);
      const next = admins.filter((x) => x !== by);
      return { ...g, members, admins: next.length ? next : members.slice(0, 1) };
    }
  }
}

/** The device that wrote message `id` (ids are <time>-<device id>-<random>). */
export const authorOf = (id: string) => id.split("-")[1];
/** Every message a message quotes: `replyTo`, then `quotes`. */
export const quotedIds = (m: Pick<Message, "replyTo" | "quotes">): string[] => (m.replyTo ? [m.replyTo, ...(m.quotes ?? [])] : []);
export const QUOTES_MAX = 10;

/** True when a message is meant for this device: a DM, a reply to one of its messages, a mention of @nick /
 *  nick#id, or @all / @herkes. */
export function addressedTo(m: Message, me: Pick<Device, "nick" | "id">): boolean {
  if (isDm(m.channel) || quotedIds(m).some((id) => authorOf(id) === me.id)) return true;
  const nick = me.nick.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w])(@(${nick}(#${me.id})?|all|herkes|everyone)(?![\\w])|${nick}#${me.id}(?!\\d))`, "i").test(m.text ?? "");
}

/** The channel's setting for a device, or null when it gets every notification (none set, or it ran out). */
export function quietFor(d: Pick<Device, "quiet">, channel: string, now = Date.now()): Quiet | null {
  const q = d.quiet?.[channel];
  return q && (!q.until || Date.parse(q.until) > now) ? q : null;
}

/** Whether a device wants to be notified about a message, going by its setting for that channel. */
export function wantsNotice(d: Pick<Device, "nick" | "id" | "quiet">, m: Message, now = Date.now()): boolean {
  const q = quietFor(d, m.channel, now);
  return !q || (q.mode === "mentions" && addressedTo(m, d));
}

export const ASK_MAX = 10;
/** Choices for an ask, as given: 1 to ASK_MAX of them, each a different, non-empty line of 80 characters at most.
 *  They are not trimmed or reordered, so an answer's index always means what the asker wrote. */
export function checkChoices(choices: string[]): string[] {
  if (!choices.length || choices.length > ASK_MAX) throw new Error(`An ask has 1 to ${ASK_MAX} choices.`);
  for (const c of choices) if (!c.trim() || c.length > 80 || /\n/.test(c)) throw new Error(`A choice is one line of 1 to 80 characters: "${c}".`);
  if (new Set(choices.map((c) => c.trim().toLowerCase())).size !== choices.length) throw new Error("Two choices are the same.");
  return choices;
}

/** The answer an `ask` message gets from `text`: the choice it is (ignoring case and spaces around), or written. */
export function answerFor(ask: Pick<Message, "ask">, text: string, locale?: string): { choice: number | null } {
  const t = text.trim().toLocaleLowerCase(locale);
  const i = (ask.ask ?? []).findIndex((c) => c.trim().toLocaleLowerCase(locale) === t);
  return { choice: i < 0 ? null : i };
}

/** Everyone's answer to `ask` among `list` (the channel's messages): device id → its newest answer, a choice index
 *  or null for a written one. A deleted answer counts as taken back. */
export function answersTo(ask: Pick<Message, "id">, list: Message[]): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const m of [...list].sort((a, b) => a.id.localeCompare(b.id))) {
    if (m.replyTo !== ask.id || !m.answer) continue;
    if (m.deleted) delete out[m.from]; else out[m.from] = m.answer.choice;
  }
  return out;
}

export const rand = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => (b % 36).toString(36)).join("");
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "grup";
let lastMade = 0; // no two messages made here share a millisecond: they sort by id, and several forwarded at once would come out shuffled
export const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, "").replace(/\.(\d{3})Z$/, "$1Z");

// ---------- base64 that works in Node and browsers ----------
const enc = new TextEncoder();
const dec = new TextDecoder();
export function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export function fromBase64(b64: string): Uint8Array {
  const clean = b64.replace(/\s/g, "");
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(clean, "base64"));
  const s = atob(clean);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

// ---------- passwords ----------
/**
 * A device's password, stored hashed in auth/<id>.json, apart from devices/<id>.json: device objects travel in join
 * notices and get rewritten from what a client holds, which would drop a field it does not carry. Everyone with
 * access to the repository can read the record, so the hash is slow (PBKDF2, 600 000 rounds) and salted.
 */
export type PasswordRecord = { alg: "PBKDF2-SHA256"; iter: number; salt: string; hash: string };
export const PASSWORD_MIN = 6;
const ITER = 600_000;

async function pbkdf2(password: string, salt: Uint8Array, iter: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations: iter }, key, 256));
}

export async function hashPassword(password: string, salt = crypto.getRandomValues(new Uint8Array(16))): Promise<PasswordRecord> {
  return { alg: "PBKDF2-SHA256", iter: ITER, salt: toBase64(salt), hash: toBase64(await pbkdf2(password, salt, ITER)) };
}

/** Whether `password` matches `record`; the derived bytes are compared in constant time. */
export async function verifyPassword(password: string, record: PasswordRecord): Promise<boolean> {
  // A record can be edited by hand in the repo; a huge round count would freeze whoever signs in.
  if (record?.alg !== "PBKDF2-SHA256" || !(record.iter > 0) || record.iter > ITER * 4) return false;
  const want = fromBase64(record.hash);
  const got = await pbkdf2(password, fromBase64(record.salt), record.iter);
  let diff = want.length ^ got.length;
  for (let i = 0; i < got.length; i++) diff |= got[i] ^ (want[i] ?? 0);
  return diff === 0;
}

/** Why a claim failed: `format` (not nick#1234), `unknown` (no such device, or another nick), `password` (wrong),
 *  `login` (the device has no password and the GitHub account is not its own). */
export class ClaimError extends Error {
  reason: "format" | "unknown" | "password" | "login";
  constructor(reason: ClaimError["reason"], message: string) { super(message); this.reason = reason; }
}

type Fetch = typeof fetch;
/**
 * Where a Bus gets its GitHub token: a fixed string, or a source that can hand out a newer one. GitHub's
 * tokens can expire (eight hours, with a refresh token); `renew` is asked once when GitHub answers 401 and
 * returns the token to retry with, or null when only signing in again can help.
 */
export type TokenSource = { current(): string | Promise<string>; renew?(rejected: string): Promise<string | null> };
/** Somewhere to keep what never changes (a commit's files) and the last answer about each branch head, between runs
 *  of a program that starts often (the CLI): its next run asks GitHub only about what moved. */
export type Store = { get(key: string): string | null; set(key: string, value: string): void };
export type BusOptions = { repo: string; token: string | TokenSource; branch?: string; fetch?: Fetch; api?: string; store?: Store };
/** Where an account stands in one of GitHub's hourly quotas ("core" for REST, "graphql"): `reset` in epoch seconds. */
export type Quota = { resource: string; used: number; limit: number; reset: number };
type Files = Record<string, Uint8Array | string | null>;
type TreeEntry = { path: string; mode: "100644"; type: "blob"; sha?: string | null; content?: string };

export class GitHubError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
export class GraphQLError extends Error {
  errors: { type?: string; message: string }[];
  constructor(errors: { type?: string; message: string }[]) { super(`GitHub GraphQL: ${errors.map((e) => e.message).join("; ")}`); this.errors = errors; }
  /** The branch moved since its head was read: read it again and retry. */
  get stale() { return this.errors.some((e) => e.type === "STALE_DATA" || /expected branch to point to/i.test(e.message)); }
}
/** Bigger commits (attachments) go the REST way, a blob at a time. */
const GRAPHQL_COMMIT_MAX = 2_000_000;
/** How often a client says it is online: under the 10 minutes "online" lasts (also in apps before 0.9.8). */
export const HEARTBEAT_MS = 9 * 60_000;
/** A commit's message lists the files it changed after this line, so a client following the branch reads them
 *  from GraphQL instead of GitHub's compare view. */
const FILES_LINE = "files:";

export class Bus {
  readonly repo: string;
  readonly branch: string;
  private auth: TokenSource;
  private f: Fetch;
  private api: string;
  private etags = new Map<string, string>();
  /** What head() last heard about each branch: asked again with its ETag, an unmoved branch costs nothing (304). */
  private known = new Map<string, { etag: string; sha: string }>();
  /** A commit's tree, from a tree() read of it: a REST commit on top of it needs no call to find it. */
  private treeOf = new Map<string, string>();
  private store?: Store;
  private blobCache = new Map<string, Promise<unknown>>();
  private trees = new Map<string, Promise<{ path: string; sha: string; size?: number; type: string }[]>>();
  private wanted = new Map<string, ((text: string | Error) => void)[]>();
  /** The quotas as of the last answer from GitHub, by resource; `onQuota` hears of each change. */
  quota: Record<string, Quota> = {};
  onQuota?: (q: Quota) => void;
  /** End-to-end encryption (e2e.ts): unset, messages go as they are (tests, older setups); set, every message is
   *  sealed, and resolving to null (the account's key locked on this device) refuses to write any. */
  keys?: Promise<Keyring | null>;
  /** A message as stored, opened: its sealed fields back, or `locked`. */
  async opened(m: Message): Promise<Message> {
    if (!m.enc || !this.keys) return m.enc ? { ...m, locked: true } : m;
    const k = await this.keys.catch(() => null);
    return k ? k.open(m) : { ...m, locked: true };
  }
  async readMessage(sha: string): Promise<Message> { return this.opened(await this.json<Message>(sha)); }
  /** The keys to write with, if this repository's chats are encrypted. */
  private async sealer(): Promise<Keyring | null> {
    if (!this.keys) return null;
    const k = await this.keys;
    if (!k) throw new Error("This device's encryption key is locked: enter your password in the app first.");
    return k;
  }
  /** Who is in a chat now (ids): a DM's two, a group's members, everyone for #all. */
  async membersOf(channel: string): Promise<string[]> {
    if (isDm(channel)) return channel.slice(3).split("-");
    const head = await this.head();
    if (channel === "all") return (await this.devices(head ?? undefined)).map((d) => d.id);
    return (await this.group(channel, head)).members;
  }

  constructor(o: BusOptions) {
    this.repo = o.repo;
    this.branch = o.branch ?? "main";
    const t = o.token;
    this.auth = typeof t === "string" ? { current: () => t } : t;
    this.f = o.fetch ?? ((...a) => fetch(...a));
    this.api = o.api ?? "https://api.github.com";
    this.store = o.store;
  }

  // ---------- raw GitHub calls ----------
  async gh<T = any>(path: string, init: RequestInit & { raw?: boolean } = {}): Promise<{ status: number; data: T; headers: Headers }> {
    let token = await this.auth.current();
    let res = await this.call(path, init, token);
    // an expired token: renewed once, then the same request again
    if (res.status === 401 && this.auth.renew) {
      const next = await this.auth.renew(token);
      if (next && next !== token) { token = next; res = await this.call(path, init, token); }
    }
    const used = Number(res.headers.get("x-ratelimit-used")), limit = Number(res.headers.get("x-ratelimit-limit"));
    if (limit) {
      const q = { resource: res.headers.get("x-ratelimit-resource") ?? "core", used, limit, reset: Number(res.headers.get("x-ratelimit-reset")) };
      const was = this.quota[q.resource];
      this.quota[q.resource] = q;
      if (was?.used !== q.used || was?.reset !== q.reset) this.onQuota?.(q);
    }
    if (res.status === 304) return { status: 304, data: undefined as T, headers: res.headers };
    const text = await res.text();
    const data = text ? JSON.parse(text) : undefined;
    if (!res.ok) throw new GitHubError(res.status, `GitHub ${res.status} ${path}: ${data?.message ?? text.slice(0, 200)}`);
    return { status: res.status, data, headers: res.headers };
  }
  private call(path: string, init: RequestInit, token: string) {
    return this.f(`${this.api}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers as Record<string, string>),
      },
    });
  }
  private r = (p: string) => `/repos/${this.repo}${p}`;

  /** A GraphQL query or mutation: its data, or a GraphQLError with GitHub's errors. */
  async graphql<T = any>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const { data } = await this.gh("/graphql", { method: "POST", body: JSON.stringify({ query, variables }) });
    if (data?.errors?.length) throw new GraphQLError(data.errors);
    return data.data;
  }

  async head(branch = this.branch): Promise<string | null> {
    // GitHub sends refs with max-age=60, so a plain read can come from the browser's cache: a commit made on a
    // head a minute old is refused as not a fast-forward, every retry alike ("the branch kept moving", seen when
    // setting the password right after joining a new chat). Asked with the last answer's ETag, GitHub itself
    // says whether it moved, and a 304 is free.
    const key = `head-${branch}`;
    let k = this.known.get(branch);
    if (!k) { try { k = JSON.parse(this.store?.get(key) ?? "null") ?? undefined; } catch { /* none */ } }
    let res;
    try { res = await this.gh(this.r(`/git/ref/heads/${branch}`), { cache: "no-store", headers: k ? { "If-None-Match": k.etag } : {} }); }
    catch (e) { if (e instanceof GitHubError && (e.status === 404 || e.status === 409)) return null; throw e; }
    if (res.status === 304 && k) { this.known.set(branch, k); return k.sha; }
    const sha: string = res.data.object.sha, etag = res.headers.get("etag");
    if (etag) { this.known.set(branch, { etag, sha }); this.store?.set(key, JSON.stringify({ etag, sha })); }
    return sha;
  }

  /** From now on headIfChanged(branch) answers for a move past `sha`, the head head() just gave: with no call to
   *  GitHub when head() kept its ETag. */
  async headFrom(sha: string, branch = this.branch): Promise<void> {
    const k = this.known.get(branch);
    if (k?.sha === sha) this.etags.set(branch, k.etag);
    else await this.headIfChanged(branch);
  }

  /** Cheap change check: 304 (free) while nothing moved. Returns the new head or null if unchanged. */
  /** The next headIfChanged(branch) answers with the head even if it did not move. */
  forgetHead(branch: string): void { this.etags.delete(branch); }

  async headIfChanged(branch = this.branch): Promise<string | null> {
    const etag = this.etags.get(branch);
    let res;
    try { res = await this.gh(this.r(`/git/ref/heads/${branch}`), { headers: etag ? { "If-None-Match": etag } : {} }); }
    catch (e) { if (branch !== this.branch && e instanceof GitHubError && e.status === 404) return null; throw e; } // not created yet
    if (res.status === 304) return null;
    this.etags.set(branch, res.headers.get("etag") ?? "");
    return res.data.object.sha;
  }

  /** The files at a commit (or tree). A commit never changes, so the last few are kept. */
  tree(sha: string): Promise<{ path: string; sha: string; size?: number; type: string }[]> {
    let t = this.trees.get(sha);
    if (!t) {
      const key = `tree-${sha}`;
      const seen = (x: { sha: string; tree: { path: string; sha: string; size?: number; type: string }[] }) => { this.treeOf.set(sha, x.sha); return x.tree; };
      let kept; try { kept = JSON.parse(this.store?.get(key) ?? "null"); } catch { /* half written by another run: read it again */ }
      t = kept?.tree ? Promise.resolve(seen(kept)) : this.gh(this.r(`/git/trees/${sha}?recursive=1`)).then(({ data }) => {
        this.store?.set(key, JSON.stringify({ sha: data.sha, tree: data.tree }));
        return seen(data);
      });
      t.catch(() => this.trees.delete(sha));
      this.trees.set(sha, t);
      if (this.trees.size > 8) this.trees.delete(this.trees.keys().next().value!);
    }
    return t;
  }

  async blob(sha: string): Promise<Uint8Array> {
    const { data } = await this.gh(this.r(`/git/blobs/${sha}`));
    return fromBase64(data.content);
  }

  /** A JSON file by its blob sha. The ones asked for together (a Promise.all over a tree) go to GitHub in one
   *  GraphQL query; a blob GraphQL won't give as text comes over REST. */
  json<T>(sha: string): Promise<T> {
    let j = this.blobCache.get(sha);
    if (!j) {
      j = new Promise<string | Error>((r) => {
        if (!this.wanted.size) queueMicrotask(() => this.fetchTexts());
        (this.wanted.get(sha) ?? this.wanted.set(sha, []).get(sha)!).push(r);
      }).then((t) => { if (t instanceof Error) throw t; return JSON.parse(t); });
      j.catch(() => this.blobCache.delete(sha));
      this.blobCache.set(sha, j);
    }
    return j as Promise<T>;
  }
  private async fetchTexts() {
    const batch = this.wanted;
    this.wanted = new Map();
    const shas = [...batch.keys()];
    const texts = new Map<string, string>();
    const [owner, name] = this.repo.split("/");
    for (let i = 0; i < shas.length; i += 100) {
      const part = shas.slice(i, i + 100);
      try {
        const data = await this.graphql(`query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${part.map((s, n) => `b${n}: object(oid: "${s}") { ... on Blob { text isBinary isTruncated } }`).join(" ")} } }`, { owner, name });
        part.forEach((s, n) => { const b = data.repository?.[`b${n}`]; if (b && typeof b.text === "string" && !b.isBinary && !b.isTruncated) texts.set(s, b.text); });
      } catch { /* over REST below */ }
    }
    await Promise.all(shas.map(async (s) => {
      let t: string | Error;
      try { t = texts.get(s) ?? dec.decode(await this.blob(s)); } catch (e) { t = e as Error; }
      for (const r of batch.get(s)!) r(t);
    }));
  }

  /** A text GraphQL gave for blob `sha`: json(sha) answers from it. */
  private keep(sha: string, b?: { text?: string | null; isTruncated?: boolean; isBinary?: boolean } | null) {
    if (typeof b?.text === "string" && !b.isTruncated && !b.isBinary && !this.blobCache.has(sha)) {
      const text = b.text, j = Promise.resolve().then(() => JSON.parse(text));
      j.catch(() => this.blobCache.delete(sha)); // not JSON: json(sha) asks GitHub, and fails as it would have
      this.blobCache.set(sha, j);
    }
  }

  /** The files at `paths` of commit `at`, as blob shas (a path not there is left out), their texts kept for json():
   *  one GraphQL query for up to 100 of them. */
  private async filesAt(at: string, paths: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const [owner, name] = this.repo.split("/");
    for (let i = 0; i < paths.length; i += 100) {
      const part = paths.slice(i, i + 100);
      const data = await this.graphql(`query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${part.map((p, n) => `f${n}: object(expression: ${JSON.stringify(`${at}:${p}`)}) { oid ... on Blob { text isBinary isTruncated } }`).join(" ")} } }`, { owner, name });
      part.forEach((p, n) => { const b = data.repository?.[`f${n}`]; if (b?.oid) { out.set(p, b.oid); this.keep(b.oid, b); } });
    }
    return out;
  }

  /** The files directly in `dir` at commit `at`, with their texts: one GraphQL query, else the tree over REST. */
  async folder(dir: string, at: string): Promise<{ path: string; sha: string }[]> {
    const [owner, name] = this.repo.split("/");
    try {
      const data = await this.graphql(`query($owner: String!, $name: String!, $e: String!) { repository(owner: $owner, name: $name) { object(expression: $e) { ... on Tree { entries { name oid type object { ... on Blob { text isBinary isTruncated } } } } } } }`, { owner, name, e: `${at}:${dir}` });
      const entries: { name: string; oid: string; type: string; object?: { text?: string } }[] = data.repository?.object?.entries ?? [];
      return entries.filter((e) => e.type === "blob").map((e) => { this.keep(e.oid, e.object); return { path: `${dir}/${e.name}`, sha: e.oid }; });
    } catch {
      return (await this.tree(at)).filter((e) => e.path.startsWith(`${dir}/`) && !e.path.slice(dir.length + 1).includes("/"));
    }
  }

  /** The files changed from commit `since` to `to`, from the lists in their messages (FILES_LINE): one GraphQL
   *  query. Null when a commit in between has no list (made by an older client, or by hand) or is too far back. */
  private async changedPaths(since: string, to: string): Promise<string[] | null> {
    const [owner, name] = this.repo.split("/");
    const data = await this.graphql(`query($owner: String!, $name: String!, $to: GitObjectID!) { repository(owner: $owner, name: $name) { object(oid: $to) { ... on Commit { history(first: 50) { nodes { oid message } } } } } }`, { owner, name, to });
    const paths = new Set<string>();
    for (const c of (data.repository?.object?.history?.nodes ?? []) as { oid: string; message: string }[]) {
      if (c.oid === since) return [...paths];
      const at = c.message.indexOf(`\n${FILES_LINE}\n`);
      if (at < 0) return null;
      for (const p of c.message.slice(at + FILES_LINE.length + 2).split("\n")) if (p) paths.add(p);
    }
    return null;
  }

  /**
   * One commit with several files (null deletes). Retries when another device moved the branch meanwhile.
   * `files` can be a function of the head the commit goes on, for changes that read before they write
   * (a group's members): it runs again on every retry, so a concurrent change is never overwritten.
   */
  async commit(files: Files | ((parent: string | null) => Promise<Files>), message: string, opts: { branch?: string; orphan?: boolean } = {}): Promise<string> {
    const branch = opts.branch ?? this.branch;
    const body = (f: Files) => `${FILES_LINE}\n${Object.keys(f).join("\n")}`;
    // text goes in the tree itself; only binary files (attachments) need a call each
    const blobs = async (f: Files) => {
      const entries: TreeEntry[] = [];
      for (const [path, content] of Object.entries(f)) {
        if (content === null) { entries.push({ path, mode: "100644", type: "blob", sha: null }); continue; }
        if (typeof content === "string") { entries.push({ path, mode: "100644", type: "blob", content }); continue; }
        const { data } = await this.gh(this.r("/git/blobs"), { method: "POST", body: JSON.stringify({ content: toBase64(content), encoding: "base64" }) });
        entries.push({ path, mode: "100644", type: "blob", sha: data.sha });
      }
      return entries;
    };
    // on a branch that exists, one GraphQL call makes the commit (the REST way takes one call per file and four
    // more); a force push, a new branch, a big upload (attachments) or a refusal other than "the branch moved"
    // goes the REST way
    if (!opts.orphan) {
      for (let attempt = 0; attempt < 6; attempt++) {
        const parent = await this.head(branch);
        if (!parent) break;
        const f = typeof files === "function" ? await files(parent) : files;
        const changes = Object.entries(f);
        const size = changes.reduce((n, [, c]) => n + (c === null ? 0 : typeof c === "string" ? c.length * 3 : c.length), 0);
        if (size > GRAPHQL_COMMIT_MAX) break;
        try {
          const data = await this.graphql(`mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }`, { input: {
            branch: { repositoryNameWithOwner: this.repo, branchName: branch },
            expectedHeadOid: parent,
            message: { headline: message, body: body(f) },
            fileChanges: {
              additions: changes.filter(([, c]) => c !== null).map(([path, c]) => ({ path, contents: toBase64(typeof c === "string" ? enc.encode(c) : c!) })),
              deletions: changes.filter(([, c]) => c === null).map(([path]) => ({ path })),
            },
          } });
          return data.createCommitOnBranch.commit.oid;
        } catch (e) {
          if (!(e instanceof GraphQLError && e.stale)) break;
          await new Promise((r) => setTimeout(r, 250 * (attempt + 1) + Math.random() * 250));
        }
      }
    }
    const fixed = typeof files === "function" ? null : await blobs(files);
    for (let attempt = 0; attempt < 6; attempt++) {
      const parent = await this.head(branch);
      const f = typeof files === "function" ? await files(parent) : files;
      const entries = fixed ?? (await blobs(f));
      const baseTree = parent ? (this.treeOf.get(parent) ?? (await this.gh(this.r(`/git/commits/${parent}`))).data.tree.sha) : undefined;
      const { data: tree } = await this.gh(this.r("/git/trees"), { method: "POST", body: JSON.stringify({ base_tree: baseTree, tree: entries }) });
      const { data: commit } = await this.gh(this.r("/git/commits"), {
        method: "POST",
        body: JSON.stringify({ message: `${message}\n\n${body(f)}`, tree: tree.sha, parents: parent && !opts.orphan ? [parent] : [] }),
      });
      try {
        if (parent) await this.gh(this.r(`/git/refs/heads/${branch}`), { method: "PATCH", body: JSON.stringify({ sha: commit.sha, force: !!opts.orphan }) });
        else await this.gh(this.r("/git/refs"), { method: "POST", body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: commit.sha }) });
        return commit.sha;
      } catch (e) {
        if (!(e instanceof GitHubError) || (e.status !== 422 && e.status !== 409)) throw e;
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1) + Math.random() * 250));
      }
    }
    throw new Error("Could not commit: the branch kept moving. Try again.");
  }

  // ---------- repository setup ----------
  /** Creates the private repository with the template if it doesn't exist; returns true when created. */
  static async ensureRepo(token: string | TokenSource, repo: string, fetchImpl?: Fetch): Promise<boolean> {
    const bus = new Bus({ repo, token, fetch: fetchImpl });
    try {
      await bus.gh(`/repos/${repo}`);
    } catch (e) {
      if (!(e instanceof GitHubError) || e.status !== 404) throw e;
      const [owner, name] = repo.split("/");
      const me = (await bus.gh("/user")).data.login;
      const path = owner.toLowerCase() === String(me).toLowerCase() ? "/user/repos" : `/orgs/${owner}/repos`;
      await bus.gh(path, { method: "POST", body: JSON.stringify({ name, private: true, auto_init: true, description: "OpenCommunicate chat bus" }) });
      // the new repository's first commit appears a moment later
      for (let i = 0; i < 20 && !(await bus.head()); i++) await new Promise((r) => setTimeout(r, 500));
    }
    const head = await bus.head();
    const files = head ? await bus.tree(head) : [];
    if (files.some((f) => f.path === "opencommunicate.json")) return false;
    await bus.commit({
      "opencommunicate.json": JSON.stringify({ protocol: PROTOCOL, name: repo.split("/")[1], createdAt: new Date().toISOString() }, null, 2) + "\n",
      "README.md": `# ${repo.split("/")[1]}\n\nChat bus for OpenCommunicate (protocol ${PROTOCOL}). Written by the apps; don't edit by hand.\n\n- \`devices/\` who is connected (nick#id)\n- \`channels/all\` everyone, \`channels/dm-*\` two people, \`channels/g-*\` groups\n- one file per message; attachments in each channel's \`files/\`\n`,
      "channels/all/.keep": "",
    }, "Set up OpenCommunicate");
    return true;
  }

  /** A JSON file as of `at` (the branch head by default), or null when there is none. */
  async readJson<T>(path: string, at?: string | null): Promise<T | null> {
    const ref = at ?? (await this.head());
    if (!ref) return null;
    let sha: string | undefined;
    try { sha = (await this.filesAt(ref, [path])).get(path); if (!sha) return null; } catch { /* over REST below */ }
    if (sha) return this.json<T>(sha);
    try {
      const { data } = await this.gh(this.r(`/contents/${path}?ref=${ref}`));
      return JSON.parse(dec.decode(fromBase64(data.content)));
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return null;
      throw e;
    }
  }

  // ---------- directory ----------
  async device(id: string): Promise<Device | null> {
    return /^\d{4}$/.test(id) ? this.readJson<Device>(`devices/${id}.json`) : null;
  }

  async devices(at?: string): Promise<Device[]> {
    const head = at ?? (await this.head());
    if (!head) return [];
    const entries = (await this.tree(head)).filter((e) => /^devices\/\d{4}\.json$/.test(e.path));
    return Promise.all(entries.map((e) => this.json<Device>(e.sha)));
  }

  async groups(at?: string): Promise<Group[]> {
    const head = at ?? (await this.head());
    if (!head) return [];
    const entries = (await this.tree(head)).filter((e) => /^channels\/g-[a-z0-9-]+\/meta\.json$/.test(e.path));
    return Promise.all(entries.map((e) => this.json<Group>(e.sha)));
  }

  /** Registers this device under a free 4-digit id (or the given one) and announces it in #all. */
  async join(d: { nick: string; kind: Kind; login?: string; id?: string }): Promise<Device> {
    const taken = new Set((await this.devices()).map((x) => x.id));
    let id = d.id;
    if (!id) do { id = String(Math.floor(Math.random() * 9000) + 1000); } while (taken.has(id));
    const device: Device = { id, nick: d.nick.trim().slice(0, 24) || "anon", kind: d.kind, login: d.login, joinedAt: new Date().toISOString() };
    const msg = this.newMessage("all", device, `${handle(device)} joined`, { system: { type: "join", device } });
    await this.commit({ [`devices/${id}.json`]: JSON.stringify(device, null, 2) + "\n", [msgPath(msg)]: JSON.stringify(msg) }, `join: ${handle(device)}`);
    return device;
  }

  async passwordRecord(id: string): Promise<PasswordRecord | null> {
    return /^\d{4}$/.test(id) ? this.readJson<PasswordRecord>(`auth/${id}.json`) : null;
  }

  /** Sets a device's password: one commit of auth/<id>.json; devices/<id>.json is left as it is. */
  async setPassword(device: Pick<Device, "id" | "nick">, password: string): Promise<PasswordRecord> {
    if (password.length < PASSWORD_MIN) throw new Error(`A password needs at least ${PASSWORD_MIN} characters.`);
    const record = await hashPassword(password);
    await this.commit({ [`auth/${device.id}.json`]: JSON.stringify(record, null, 2) + "\n" }, `password: ${handle(device)}`);
    return record;
  }

  /**
   * Signs in as an existing device: `handle` is nick#id (the nick case-insensitive). With a password on record it
   * must match; a device without one can be taken back only by its own GitHub `login`, and `needsPassword` then
   * says to set one. Records the new `login` and `kind` when they changed. These checks are kept by the clients:
   * whoever can write to the repository could still edit auth/ by hand.
   */
  async claim(o: { handle: string; password: string; login: string; kind: Kind }): Promise<{ device: Device; needsPassword: boolean }> {
    const m = o.handle.trim().replace(/^@/, "").match(/^(.+?)\s*#\s*(\d{4})$/);
    if (!m) throw new ClaimError("format", "Write the handle as nick#1234.");
    const [device, record] = await Promise.all([this.device(m[2]), this.passwordRecord(m[2])]);
    if (!device || device.nick.toLowerCase() !== m[1].trim().toLowerCase()) throw new ClaimError("unknown", `No device ${m[1].trim()}#${m[2]}.`);
    if (record) {
      if (!(await verifyPassword(o.password, record))) throw new ClaimError("password", "Wrong password.");
    } else if (!device.login || device.login.toLowerCase() !== o.login.toLowerCase()) {
      throw new ClaimError("login", `${handle(device)} has no password yet; only its own GitHub account can sign in to it.`);
    }
    let out = device;
    if (device.login !== o.login || device.kind !== o.kind) {
      out = { ...device, login: o.login, kind: o.kind };
      await this.updateDevice(out);
    }
    return { device: out, needsPassword: !record };
  }

  async updateDevice(device: Device): Promise<void> {
    await this.commit({ [`devices/${device.id}.json`]: JSON.stringify(device, null, 2) + "\n" }, `device: ${handle(device)}`);
  }

  /** Sets (or with null, clears) a device's picture. A photo is stored under a new name and the old one deleted. */
  async setPicture(device: Device, picture: { seed: string; palette: string } | { photo: Uint8Array; ext: string } | null): Promise<Device> {
    const files: Files = {};
    const old = device.picture && "photo" in device.picture ? device.picture.photo : null;
    let next: Picture | undefined;
    if (picture && "photo" in picture) {
      if (picture.photo.length > PHOTO_MAX) throw new Error(`A profile photo can be ${PHOTO_MAX / 1024} KB at most.`);
      const path = `pictures/${device.id}-${rand(6)}.${picture.ext.replace(/[^a-z0-9]/gi, "").slice(0, 5) || "jpg"}`;
      files[path] = picture.photo;
      next = { photo: path };
    } else if (picture) next = { seed: picture.seed.slice(0, 64), palette: picture.palette };
    if (old) files[old] = null;
    const updated: Device = { ...device, picture: next };
    if (!next) delete updated.picture;
    files[`devices/${device.id}.json`] = JSON.stringify(updated, null, 2) + "\n";
    await this.commit(files, `picture: ${handle(device)}`);
    return updated;
  }

  // ---------- messages ----------
  newMessage(channel: string, from: Device, text: string, extra: Partial<Message> = {}): Message {
    const at = new Date((lastMade = Math.max(Date.now(), lastMade + 1)));
    return { v: 1, id: `${stamp(at)}-${from.id}-${rand(6)}`, channel, from: from.id, fromNick: from.nick, ts: at.toISOString(), text, ...extra };
  }

  /** `ask`: choices for the reader to pick from (see checkChoices); `answer`: this answers `replyTo`, an ask. */
  async send(channel: string, from: Device, text: string, files: Upload[] = [], opts: string | { replyTo?: string; quotes?: string[]; forwarded?: boolean; ask?: string[]; answer?: { choice: number | null } } = {}): Promise<Message> {
    const o = typeof opts === "string" ? { replyTo: opts } : opts;
    const extra: Partial<Message> = {};
    if (o.replyTo) extra.replyTo = o.replyTo;
    const more = [...new Set(o.quotes ?? [])].filter((id) => id !== o.replyTo);
    if (more.length) {
      if (!o.replyTo) throw new Error("Quotes come after the message replied to (replyTo).");
      if (more.length + 1 > QUOTES_MAX) throw new Error(`A message quotes ${QUOTES_MAX} messages at most.`);
      extra.quotes = more;
    }
    if (o.forwarded) extra.forwarded = true;
    if (o.ask) extra.ask = checkChoices(o.ask);
    if (o.answer) { if (!o.replyTo) throw new Error("An answer replies to the ask it answers."); extra.answer = { choice: o.answer.choice }; }
    const msg = this.newMessage(channel, from, text, extra);
    const keys = await this.sealer();
    const out: Record<string, Uint8Array | string> = {};
    if (files.length) {
      msg.files = await Promise.all(files.map(async (f, i) => {
        // sealed files are named by number: the name is in the sealed message
        const name = keys ? String(i) : f.name.replace(/[^\w.\-]+/g, "_").slice(-80) || "file";
        const path = `channels/${channel}/files/${msg.id}-${name}`;
        const sealed = keys ? await keys.sealBytes(channel, f.data, path) : null;
        out[path] = sealed ? sealed.data : f.data;
        const extra = Object.fromEntries(Object.entries({ type: f.type, w: f.w, h: f.h, thumb: f.thumb, voice: f.voice || undefined, dur: f.dur, k: sealed?.k, iv: sealed?.iv }).filter(([, v]) => v !== undefined));
        return { name: f.name, path, size: f.data.length, ...extra };
      }));
    }
    const stored = keys ? await keys.seal(msg) : msg;
    out[msgPath(msg)] = JSON.stringify(stored);
    await this.commit(out, `msg: ${handle({ nick: from.nick, id: from.id })} → ${channel}`);
    return stored.enc ? { ...msg, enc: stored.enc } : msg;
  }

  /**
   * Forwards messages into `channel` as `from`, one commit for all of them. Each new message copies the source's
   * text and file references (the blobs already live in the repo, read by path from any channel, so nothing is
   * re-uploaded) and keeps the order given. A message that was not originally `from`'s own is marked `forwarded`,
   * so the app hides its author and shows "forwarded"; forwarding your own message looks like a normal new one.
   */
  async forward(channel: string, from: Device, sources: Message[]): Promise<Message[]> {
    if (sources.some((m) => m.locked)) throw new Error("A message this device can't open can't be forwarded.");
    if (this.keys) {
      // sealed: each goes again, its files opened and sealed with the new chat's key
      const sent: Message[] = [];
      for (const src of sources) {
        const files = await Promise.all((src.files ?? []).map(async (f) => ({ name: f.name, data: await this.fileOf(f), ...Object.fromEntries(Object.entries({ type: f.type, w: f.w, h: f.h, thumb: f.thumb, voice: f.voice, dur: f.dur }).filter(([, v]) => v !== undefined)) })));
        sent.push(await this.send(channel, from, src.text ?? "", files, src.from !== from.id ? { forwarded: true } : {}));
      }
      return sent;
    }
    const out: Message[] = sources.map((src) => this.newMessage(channel, from, src.text ?? "", {
      ...(src.files?.length ? { files: src.files } : {}),
      ...(src.from !== from.id ? { forwarded: true } : {}),
    }));
    const files: Record<string, string> = {};
    for (const m of out) files[msgPath(m)] = JSON.stringify(m);
    await this.commit(files, `forward: ${handle(from)} → ${channel} (${out.length})`);
    return out;
  }

  async createGroup(name: string, members: string[], from: Device): Promise<Group> {
    const group: Group = { channel: `g-${slug(name)}-${rand(4)}`, name: name.trim().slice(0, 40), members: [...new Set([from.id, ...members])], admins: [from.id], createdBy: from.id, createdAt: new Date().toISOString() };
    const notice = this.newMessage("all", from, `${handle(from)} created ${group.name}`, { system: { type: "group", group } });
    await this.commit({
      [`channels/${group.channel}/meta.json`]: JSON.stringify(group, null, 2) + "\n",
      [msgPath(notice)]: JSON.stringify(notice),
    }, `group: ${group.name}`);
    return group;
  }

  /** A group as of a commit (the branch head by default). */
  async group(channel: string, at?: string | null): Promise<Group> {
    const g = await this.readJson<Group>(`channels/${channel}/meta.json`, at);
    if (!g) throw new Error(`No group ${channel}.`);
    return g;
  }

  /** Adds, removes, promotes, renames or leaves, with a notice in the group; see applyGroupChange for who may. */
  async changeGroup(channel: string, change: GroupChange, by: Device, devices: Device[] = []): Promise<Group> {
    const who = (id: string) => { const d = devices.find((x) => x.id === id); return d ? handle(d) : `#${id}`; };
    const text = {
      add: () => `${handle(by)} added ${(change as { ids: string[] }).ids.map(who).join(", ")}`,
      remove: () => `${handle(by)} removed ${who((change as { id: string }).id)}`,
      admin: () => {
        const { id, on } = change as { id: string; on: boolean };
        return id === by.id ? `${handle(by)} ${on ? "is now an admin" : "stepped down as admin"}` : `${handle(by)} ${on ? "made" : "removed"} ${who(id)} ${on ? "an admin" : "as admin"}`;
      },
      rename: () => `${handle(by)} renamed the group to ${(change as { name: string }).name.trim().slice(0, 40)}`,
      leave: () => `${handle(by)} left`,
    }[change.type]();
    let result!: Group;
    await this.commit(async (parent) => {
      result = applyGroupChange(await this.group(channel, parent), change, by.id);
      const notice = this.newMessage(channel, by, text, { system: { type: "change", change, group: result } });
      return { [`channels/${channel}/meta.json`]: JSON.stringify(result, null, 2) + "\n", [msgPath(notice)]: JSON.stringify(notice) };
    }, `group: ${text}`);
    return result;
  }

  /** Channels a device follows: #all, every DM with it, and the groups it belongs to. */
  channelsFor(me: string, devices: Device[], groups: Group[]): string[] {
    return ["all", ...devices.filter((d) => d.id !== me).map((d) => dmChannel(me, d.id)), ...groups.filter((g) => g.members.includes(me)).map((g) => g.channel)];
  }

  /** The newest `limit` messages of a channel, oldest first. */
  async history(channel: string, limit = 50, at?: string): Promise<Message[]> {
    const head = at ?? (await this.head());
    if (!head) return [];
    const entries = (await this.tree(head)).filter((e) => e.path.startsWith(`channels/${channel}/`) && isMessagePath(e.path)).sort((a, b) => a.path.localeCompare(b.path));
    return Promise.all(entries.slice(-limit).map((e) => this.readMessage(e.sha)));
  }

  /**
   * Up to `limit` messages of `channels` that are not in `have` (message paths), newest first, from one tree
   * listing at `at`: the next older page for a search. `left` says how many more there are.
   */
  async older(channels: string[], have: Set<string>, limit = 300, at?: string | null): Promise<{ messages: Message[]; left: number }> {
    const head = at ?? (await this.head());
    if (!head) return { messages: [], left: 0 };
    const mine = new Set(channels);
    const rest = (await this.tree(head)).filter((e) => isMessagePath(e.path) && mine.has(e.path.split("/")[1]) && !have.has(e.path)).sort((a, b) => b.path.split("/")[2].localeCompare(a.path.split("/")[2]));
    const page = rest.slice(0, limit);
    return { messages: await Promise.all(page.map((e) => this.readMessage(e.sha))), left: rest.length - page.length };
  }

  /** Newest `limit` messages of several channels from one tree listing (app start-up). */
  async histories(channels: string[], limit = 50, at?: string): Promise<Record<string, Message[]>> {
    const head = at ?? (await this.head());
    const out: Record<string, Message[]> = Object.fromEntries(channels.map((c) => [c, []]));
    if (!head) return out;
    const byChannel = new Map<string, { path: string; sha: string }[]>();
    for (const e of await this.tree(head)) {
      if (!isMessagePath(e.path)) continue;
      const ch = e.path.split("/")[1];
      if (ch in out) (byChannel.get(ch) ?? byChannel.set(ch, []).get(ch)!).push(e);
    }
    await Promise.all([...byChannel].map(async ([ch, list]) => {
      list.sort((a, b) => a.path.localeCompare(b.path));
      out[ch] = await Promise.all(list.slice(-limit).map((e) => this.readMessage(e.sha)));
    }));
    return out;
  }

  /**
   * New messages since `since` (a commit sha) in the given channels: from the file lists in the new commits'
   * messages, over GraphQL. Commits without one (older clients) go to GitHub's compare view, which lists changed
   * files; when that is truncated (300 files) it falls back to a full tree scan against `seen`.
   */
  async changes(since: string, to: string, channels: Set<string>, seen?: Set<string>): Promise<{ messages: Message[]; metaChanged: boolean; devicesChanged: boolean }> {
    const listed = await this.changedPaths(since, to).catch(() => null);
    if (listed) {
      const wanted = listed.filter((p) => isMessagePath(p) && channels.has(p.split("/")[1]) && !seen?.has(p));
      const shas = await this.filesAt(to, wanted);
      const messages = await Promise.all([...shas].map(([, sha]) => this.readMessage(sha)));
      shas.forEach((_, p) => seen?.add(p));
      return { messages: messages.sort((a, b) => a.id.localeCompare(b.id)), metaChanged: listed.some((p) => p.endsWith("/meta.json")), devicesChanged: listed.some((p) => p.startsWith("devices/")) };
    }
    let paths: { path: string; sha: string }[];
    let metaChanged = false, devicesChanged = false;
    const { data } = await this.gh(this.r(`/compare/${since}...${to}`));
    const files: { filename: string; sha: string; status: string }[] = data.files ?? [];
    if (files.length >= 300) {
      paths = (await this.tree(to)).filter((e) => isMessagePath(e.path) && !(seen instanceof Seen ? seen.known(e.path) : seen?.has(e.path)));
      metaChanged = devicesChanged = true;
    } else {
      paths = files.filter((f) => f.status !== "removed").map((f) => ({ path: f.filename, sha: f.sha }));
      metaChanged = paths.some((p) => p.path.endsWith("/meta.json"));
      devicesChanged = paths.some((p) => p.path.startsWith("devices/"));
    }
    const wanted = paths.filter((p) => isMessagePath(p.path) && channels.has(p.path.split("/")[1]) && !seen?.has(p.path));
    const messages = await Promise.all(wanted.map((p) => this.readMessage(p.sha)));
    wanted.forEach((p) => seen?.add(p.path));
    return { messages: messages.sort((a, b) => a.id.localeCompare(b.id)), metaChanged, devicesChanged };
  }

  /** An attachment's bytes, opened when it is sealed. */
  async fileOf(f: Pick<FileRef, "path" | "k" | "iv">): Promise<Uint8Array> {
    const data = await this.file(f.path);
    if (!f.iv || !f.k) return data;
    const keys = this.keys && (await this.keys.catch(() => null));
    if (!keys) throw new Error("This device's encryption key is locked.");
    return keys.openBytes(f.path.split("/")[1], f.k, f.iv, data, f.path);
  }

  /** A file by path: its sha from the contents API (one small call), then the blob (up to 100 MB). */
  async file(path: string): Promise<Uint8Array> {
    try {
      const { data } = await this.gh(this.r(`/contents/${path.split("/").map(encodeURIComponent).join("/")}`));
      return this.blob(data.sha);
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) throw new Error(`No such file: ${path}`);
      throw e;
    }
  }

  // ---------- presence (own branch, rewritten; never adds history to main) ----------
  /** Marks this device seen now. `status` sets what it says it is doing (one line, STATUS_MAX characters at most;
   *  "" clears it); without one the status it has stays. */
  async heartbeat(me: Pick<Device, "id" | "nick">, status?: string): Promise<void> {
    const path = `presence/${me.id}.json`;
    // ponytail: orphan commits are force-pushed, so a heartbeat landing at the same moment can undo a status;
    // the CLI writes its status again with every heartbeat, which repairs it within minutes
    await this.commit(async (parent) => {
      const keys = this.keys ? await this.keys.catch(() => null) : null;
      const set = this.keys && !keys ? undefined : status?.replace(/\s+/g, " ").trim().slice(0, STATUS_MAX); // locked: seen, status kept
      let keep: { status?: string; statusEnc?: Sealed } = set ? (keys ? { statusEnc: await keys.sealFor("all", set, path) } : { status: set }) : {};
      if (set === undefined && parent) {
        const was = (await this.readJson<{ status?: string; statusEnc?: Sealed }>(path, parent)) ?? {};
        keep = was.statusEnc ? { statusEnc: was.statusEnc } : was.status ? { status: was.status } : {};
      }
      return { [path]: JSON.stringify({ id: me.id, lastSeen: new Date().toISOString(), ...keep }) };
    }, `presence: ${handle(me)}`, { branch: "presence", orphan: true });
  }

  /** Every device's receipts, as of the "receipts" branch head (or `at`). */
  async receipts(at?: string | null): Promise<Receipts> {
    const head = at ?? (await this.head("receipts"));
    if (!head) return {};
    const entries = (await this.folder("receipts", head)).filter((e) => /^receipts\/\d{4}\.json$/.test(e.path));
    const all = await Promise.all(entries.map((e) => this.json<{ id: string; channels: Record<string, Receipt> }>(e.sha)));
    return Object.fromEntries(all.map((r) => [r.id, r.channels ?? {}]));
  }

  /**
   * Moves this device's receipts forward. Read from the head each try is built on and merged keeping the newer id
   * of each field, so a retry after a race, or an older value from a slow tab, never moves a receipt back.
   * Returns false when nothing would change (no commit).
   */
  async markReceipts(me: Pick<Device, "id" | "nick">, update: Record<string, Receipt>): Promise<boolean> {
    const path = `receipts/${me.id}.json`;
    let changed = false;
    const later = (a?: string, b?: string) => (!a ? b : !b ? a : a > b ? a : b);
    try {
      await this.commit(async (parent) => {
        const cur: Record<string, Receipt> = (parent && (await this.readJson<{ channels?: Record<string, Receipt> }>(path, parent))?.channels) || {};
        const next: Record<string, Receipt> = { ...cur };
        for (const [ch, r] of Object.entries(update)) {
          const merged: Receipt = { ...cur[ch] };
          const d = later(merged.delivered, later(r.delivered, r.read)); // read implies delivered
          const rd = later(merged.read, r.read);
          if (d) merged.delivered = d;
          if (rd) merged.read = rd;
          if (merged.delivered !== cur[ch]?.delivered || merged.read !== cur[ch]?.read) next[ch] = merged;
        }
        changed = JSON.stringify(next) !== JSON.stringify(cur);
        if (!changed) throw new Unchanged();
        return { [path]: JSON.stringify({ id: me.id, channels: next }) };
      }, `receipts: ${handle(me)}`, { branch: "receipts" });
    } catch (e) { if (!(e instanceof Unchanged)) throw e; }
    return changed;
  }

  /** A device's pins, newest first, as of the "pins" branch head (or `at`). */
  async pins(me: string, at?: string | null): Promise<Pin[]> {
    const head = at ?? (await this.head("pins"));
    if (!head) return [];
    return (await this.readJson<{ pins?: Pin[] }>(`pins/${me}.json`, head))?.pins ?? [];
  }

  /**
   * Pins (`on`) or unpins messages for this account, one commit; read from the head each try is built on, so a pin
   * made meanwhile on another device signed in as it survives. Returns the pins after the change, and makes no commit when nothing
   * would change (pinning a pinned message, unpinning one that is not).
   */
  async setPins(me: Pick<Device, "id" | "nick">, messages: Pick<Message, "channel" | "id">[], on: boolean): Promise<Pin[]> {
    let result: Pin[] = [];
    try {
      await this.commit(async (parent) => {
        const cur = parent ? await this.pins(me.id, parent) : [];
        const key = (p: Pick<Pin, "channel" | "id">) => `${p.channel}/${p.id}`;
        const want = new Set(messages.map(key));
        const at = new Date().toISOString();
        result = on
          ? [...messages.filter((m, i) => !cur.some((p) => key(p) === key(m)) && messages.findIndex((x) => key(x) === key(m)) === i).map((m) => ({ channel: m.channel, id: m.id, at })), ...cur]
          : cur.filter((p) => !want.has(key(p)));
        if (result.length === cur.length) throw new Unchanged();
        return { [`pins/${me.id}.json`]: JSON.stringify({ id: me.id, pins: result }) };
      }, `pins: ${handle(me)}`, { branch: "pins" });
    } catch (e) { if (!(e instanceof Unchanged)) throw e; }
    return result;
  }

  /** Every account's reactions, as of the "reactions" branch head (or `at`). */
  async reactions(at?: string | null): Promise<Reactions> {
    const head = at ?? (await this.head("reactions"));
    if (!head) return {};
    const entries = (await this.folder("reactions", head)).filter((e) => /^reactions\/\d{4}\.json$/.test(e.path));
    const all = await Promise.all(entries.map((e) => this.json<{ id: string; reactions?: Record<string, Reaction> }>(e.sha)));
    return Object.fromEntries(all.map((r) => [r.id, r.reactions ?? {}]));
  }

  /**
   * Sets this account's reaction to a message, or with null takes it away; one commit, read from the head it builds
   * on, so a reaction given meanwhile on another device signed in as it survives. Returns false when nothing would
   * change (no commit).
   */
  async react(me: Pick<Device, "id" | "nick">, m: Pick<Message, "channel" | "id">, emoji: Reaction | null): Promise<boolean> {
    if (emoji && !REACTIONS.includes(emoji)) throw new Error(`A reaction is one of ${REACTIONS.join(" ")}.`);
    const key = reactionKey(m);
    let changed = false;
    try {
      await this.commit(async (parent) => {
        const cur = (parent && (await this.readJson<{ reactions?: Record<string, Reaction> }>(`reactions/${me.id}.json`, parent))?.reactions) || {};
        if ((cur[key] ?? null) === emoji) throw new Unchanged();
        const next = { ...cur };
        if (emoji) next[key] = emoji; else delete next[key];
        changed = true;
        return { [`reactions/${me.id}.json`]: JSON.stringify({ id: me.id, reactions: next }) };
      }, `reaction: ${handle(me)}`, { branch: "reactions" });
    } catch (e) { if (!(e instanceof Unchanged)) throw e; }
    return changed;
  }

  /**
   * Changes the text of one of `me`'s messages, or with null deletes it. One commit: the message file rewritten in
   * place (an edit keeps the old text in `edits`; a delete drops text, files and edits and removes the attachments)
   * plus a notice at the end of the channel naming it, so every client and agent hears of the change. Read from the
   * head the commit builds on, so an edit is never lost to one made meanwhile. Only the author may (kept by the
   * clients, like the group rules).
   */
  async amend(me: Device, m: Pick<Message, "channel" | "id">, text: string | null): Promise<{ message: Message; notice: Message }> {
    let out!: { message: Message; notice: Message };
    const keys = await this.sealer();
    await this.commit(async (parent) => {
      const stored = await this.readJson<Message>(msgPath(m), parent);
      if (!stored) throw new Error("No such message.");
      const cur = await this.opened(stored);
      if (cur.locked) throw new Error("This device has no key for that message.");
      if (cur.from !== me.id || cur.system) throw new Error("Only its author can change a message.");
      if (cur.deleted) throw new Error("That message was deleted.");
      const now = new Date().toISOString();
      const files: Files = {};
      let message: Message;
      if (text === null) {
        const { files: attached, edits: _e, edited: _d, ask: _a, enc: _s, ...rest } = cur;
        message = { ...rest, text: "", deleted: now };
        for (const f of attached ?? []) if (f.path.startsWith(`channels/${cur.channel}/files/${cur.id}-`)) files[f.path] = null; // a forwarded file stays with its original
      } else {
        if (!text.trim()) throw new Error("An edit needs some text.");
        if (text === cur.text) throw new Error("Nothing changed.");
        const { enc: _s, ...plain } = cur;
        message = { ...plain, text, edited: now, edits: [...(cur.edits ?? []), { text: cur.text, at: cur.edited ?? cur.ts }] };
        if (cur.answer) message.answer = { choice: null }; // an edited answer is a written one now
      }
      // the notice tells agents the new text, unless the chat is sealed: then they read the message again
      const notice = this.newMessage(cur.channel, me, text === null ? `${handle(me)} deleted a message` : keys ? `${handle(me)} edited a message` : `${handle(me)} edited a message: ${text}`,
        { system: { type: text === null ? "delete" : "edit", target: cur.id } });
      const sealed = keys && text !== null ? await keys.seal(message) : message;
      out = { message: sealed.enc ? { ...message, enc: sealed.enc } : message, notice };
      return { ...files, [msgPath(cur)]: JSON.stringify(sealed), [msgPath(notice)]: JSON.stringify(notice) };
    }, `${text === null ? "delete" : "edit"}: ${handle(me)} ${m.id}`);
    return out;
  }

  /** Closes one of my asks: the apps stop offering its choices and show `note` instead (an approval answered in the
   *  terminal, or one that waited too long). A notice says so, as for an edit. */
  async closeAsk(me: Device, m: Pick<Message, "channel" | "id">, note: string): Promise<Message> {
    const was = await this.readJson<Message>(msgPath(m));
    if (was?.closed) return this.opened(was);
    let out!: Message;
    const already = new Error("closed meanwhile");
    await this.commit(async (parent) => {
      const cur = await this.readJson<Message>(msgPath(m), parent);
      const open = cur && (await this.opened(cur));
      if (!cur || !open?.ask || cur.deleted) throw new Error("No such question.");
      if (cur.from !== me.id) throw new Error("Only its author can close a question.");
      if (cur.closed) { out = open; throw already; } // a retry after someone else's commit
      const closed = { at: new Date().toISOString(), note: note.replace(/\s+/g, " ").trim().slice(0, 100) };
      out = { ...open, closed };
      const keys = cur.enc ? await this.sealer() : null;
      const stored = keys ? await keys.seal(out) : { ...cur, closed }; // a sealed question stays sealed, its note too
      const notice = this.newMessage(cur.channel, me, cur.enc ? `${handle(me)} closed a question` : `${handle(me)} closed a question: ${closed.note}`, { system: { type: "close", target: cur.id } });
      return { [msgPath(cur)]: JSON.stringify(stored), [msgPath(notice)]: JSON.stringify(notice) };
    }, `close: ${handle(me)} ${m.id}`).catch((e) => { if (e !== already) throw e; });
    return out;
  }

  /** An account's drafts, as of the "drafts" branch head (or `at`). */
  async drafts(me: string, at?: string | null): Promise<Drafts> {
    const head = at ?? (await this.head("drafts"));
    if (!head) return {};
    const doc = await this.readJson<{ drafts?: Drafts; enc?: { iv: string; ct: string } }>(`drafts/${me}.json`, head);
    if (!doc) return {};
    if (!doc.enc) return doc.drafts ?? {};
    const keys = this.keys && (await this.keys.catch(() => null));
    return keys ? JSON.parse(await keys.openSelf(doc.enc, `drafts/${me}`).catch(() => "{}")) : {};
  }

  /**
   * Saves drafts for several chats at once (an empty text clears one). Read from the head it builds on, so the
   * account's drafts in other chats stay; returns them all after the change, and makes no commit when nothing
   * would change. Orphan commits: the branch keeps no history of drafts.
   */
  async setDrafts(me: Pick<Device, "id" | "nick">, update: Record<string, string>): Promise<Drafts> {
    let result: Drafts = {};
    try {
      await this.commit(async (parent) => {
        const cur = parent ? await this.drafts(me.id, parent) : {};
        const next = { ...cur };
        const at = new Date().toISOString();
        for (const [ch, text] of Object.entries(update)) { if (text.trim()) next[ch] = { text, at }; else delete next[ch]; }
        result = next;
        const same = (a: Drafts, b: Drafts) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => b[k]?.text === a[k].text);
        if (same(next, cur)) { result = cur; throw new Unchanged(); }
        const keys = await this.sealer();
        return { [`drafts/${me.id}.json`]: JSON.stringify(keys ? { id: me.id, enc: await keys.sealSelf(JSON.stringify(next), `drafts/${me.id}`) } : { id: me.id, drafts: next }) };
      }, `drafts: ${handle(me)}`, { branch: "drafts", orphan: true });
    } catch (e) { if (!(e instanceof Unchanged)) throw e; }
    return result;
  }

  /** One message by channel and id (a pinned one older than the loaded history), or null when it is gone. */
  async message(channel: string, id: string): Promise<Message | null> {
    const m = /^[a-z0-9-]+$/.test(channel) && /^[\w-]+$/.test(id) ? await this.readJson<Message>(msgPath({ channel, id })) : null;
    return m && this.opened(m);
  }

  /** Every device's presence, as of the "presence" branch head (or `at`). */
  async presence(at?: string | null): Promise<Record<string, Presence>> {
    const head = at ?? (await this.head("presence"));
    if (!head) return {};
    const entries = (await this.folder("presence", head)).filter((e) => /^presence\/\d{4}\.json$/.test(e.path));
    const all = await Promise.all(entries.map((e) => this.json<{ id: string; statusEnc?: Sealed } & Presence>(e.sha)));
    const keys = this.keys && (await this.keys.catch(() => null));
    return Object.fromEntries(await Promise.all(all.map(async ({ id, lastSeen, status, statusEnc }) => {
      const said = statusEnc ? (keys ? await keys.openFor("all", statusEnc, `presence/${id}.json`) : null) : status;
      return [id, said ? { lastSeen, status: said } : { lastSeen }];
    })));
  }
}

class Unchanged extends Error {}

/**
 * One app's draft writes for its account, one at a time. Drafts are orphan commits, pushed with force, so of two
 * writes on their way the slower one wins: a long message saved halfway, then sent (which clears its draft), came
 * back as a draft when the halfway save landed last. Writing in order fixes that; `merge` keeps what this app has
 * for the chats it is writing, and for those whose write landed after a read of the branch started (that read
 * may predate it).
 * ponytail: two apps writing at the same moment can still undo each other's file; per-account branches if that bites
 */
export class DraftQueue {
  private bus: Bus;
  private me: () => Pick<Device, "id" | "nick">;
  private unsaved: Record<string, string> = {};
  private writing: Record<string, string> | null = null;
  private busy: Promise<void> = Promise.resolve();
  private landed: Record<string, number> = {};
  constructor(bus: Bus, me: () => Pick<Device, "id" | "nick">) { this.bus = bus; this.me = me; }

  set(channel: string, text: string) { this.unsaved[channel] = text; }

  /** Writes what is waiting, after the write on its way if there is one. A failed write waits for the next flush. */
  flush(): Promise<void> {
    if (this.writing || !Object.keys(this.unsaved).length) return this.busy;
    const batch = this.unsaved;
    this.unsaved = {};
    this.writing = batch;
    this.busy = this.bus.setDrafts(this.me(), batch).then(
      () => { this.writing = null; const t = Date.now(); for (const ch in batch) this.landed[ch] = t; if (Object.keys(this.unsaved).length) return this.flush(); },
      () => { this.writing = null; this.unsaved = { ...batch, ...this.unsaved }; }, // anything typed since is newer
    );
    return this.busy;
  }

  /** The drafts to show: `remote`, read from the branch starting at `since` (Date.now()), over `local`. */
  merge(local: Drafts, remote: Drafts, since: number): Drafts {
    const ours = new Set([...Object.keys(this.unsaved), ...Object.keys(this.writing ?? {}), ...Object.keys(this.landed).filter((ch) => this.landed[ch] >= since)]);
    const n = { ...remote };
    for (const ch of ours) { if (local[ch]) n[ch] = local[ch]; else delete n[ch]; }
    return n;
  }
}

/**
 * The ticks for my message `m`. `recipients` are the device ids it went to, without me: the peer of a DM, the
 * other members of a group, everyone else for #all. Two ticks once every recipient's client has fetched it, blue
 * once every recipient has shown it. With `showRead` false (this device turned read receipts off, as in WhatsApp,
 * it sees no one's) blue never shows.
 */
export function ticksFor(m: Pick<Message, "id" | "channel">, recipients: string[], receipts: Receipts, showRead = true): Ticks {
  if (!recipients.length) return "sent";
  const got = (id: string, k: keyof Receipt) => { const v = receipts[id]?.[m.channel]?.[k]; return !!v && v >= m.id; };
  if (showRead && recipients.every((id) => got(id, "read"))) return "read";
  return recipients.every((id) => got(id, "delivered") || got(id, "read")) ? "delivered" : "sent";
}

/** Who a message in `channel` goes to, besides `me`. */
export function recipientsOf(channel: string, me: string, devices: Pick<Device, "id">[], groups: Group[]): string[] {
  if (isDm(channel)) return [dmPeer(channel, me)];
  if (channel === "all") return devices.map((d) => d.id).filter((id) => id !== me);
  return (groups.find((g) => g.channel === channel)?.members ?? []).filter((id) => id !== me);
}

/** The newest message id per channel in `list`, for a delivered or read receipt. */
export function newestByChannel(list: Pick<Message, "id" | "channel">[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of list) if (!out[m.channel] || m.id > out[m.channel]) out[m.channel] = m.id;
  return out;
}

/** A short one-line preview of a message, for a reply quote or a chat-list row. */
export function snippet(m: Pick<Message, "text" | "files" | "locked"> | undefined, max = 80): string {
  if (!m) return "";
  if (m.locked) return "🔒";
  const t = (m.text ?? "").replace(/^`{3,}.*$/gm, "").replace(/\s+/g, " ").trim(); // a fenced block's ```lang lines say nothing
  if (t) return t.length > max ? t.slice(0, max - 1) + "…" : t;
  return m.files?.length ? `📎 ${m.files[0].name}` : "";
}

/** How a search reads its text: as written (`caseSensitive`), and as a regular expression (`regex`). */
export type SearchOptions = { caseSensitive?: boolean; regex?: boolean };

/**
 * Every place `query` matches in a text, [start, end): case-insensitive in `locale` unless `caseSensitive` (so
 * Turkish İ/ı match; the places are then in the lowercased text, which a few letters make longer), as plain text
 * unless `regex`. Empty matches are left out. Throws a SyntaxError for a regex that does not parse.
 */
export function searchMatches(query: string, locale?: string, o: SearchOptions = {}): (text: string) => [number, number][] {
  if (o.regex) {
    const re = new RegExp(query, o.caseSensitive ? "gu" : "giu");
    return (text) => [...text.matchAll(re)].filter((m) => m[0]).map((m) => [m.index, m.index + m[0].length]);
  }
  const q = o.caseSensitive ? query : query.toLocaleLowerCase(locale);
  return (text) => {
    const t = o.caseSensitive ? text : text.toLocaleLowerCase(locale), out: [number, number][] = [];
    for (let i = q ? t.indexOf(q) : -1; i >= 0; i = t.indexOf(q, i + q.length)) out.push([i, i + q.length]);
    return out;
  };
}

/** Where `query` first matches in a text (see searchMatches), or null. */
export function searchMatcher(query: string, locale?: string, o: SearchOptions = {}): (text: string) => [number, number] | null {
  const all = searchMatches(query, locale, o);
  return (text) => all(text)[0] ?? null;
}

/**
 * Messages whose text or attachment names match `query` (see searchMatcher), newest first. Notices and deleted
 * messages are left out; an edited message matches by what it says now. Throws for a regex that does not parse.
 */
export function searchMessages(list: Message[], query: string, locale?: string, o: SearchOptions = {}): Message[] {
  const q = query.trim();
  if (!q) return [];
  const match = searchMatcher(q, locale, o);
  const has = (s?: string) => !!s && !!match(s);
  return list.filter((m) => !m.system && !m.deleted && (has(m.text) || m.files?.some((f) => has(f.name)))).sort((a, b) => b.id.localeCompare(a.id));
}

/** Whether version `a` ("0.7.6", "v0.8.0") is newer than `b`, part by part as numbers. */
export function newerVersion(a: string, b: string): boolean {
  const parts = (v: string) => v.replace(/^v/, "").split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

export const msgPath = (m: Pick<Message, "channel" | "id">) => `channels/${m.channel}/${m.id}.json`;
export const isMessagePath = (p: string) => /^channels\/[a-z0-9-]+\/\d{8}T\d{9}Z-\d{4}-[a-z0-9]{6}\.json$/.test(p);

/**
 * Follows a device's channels: call `tick()` on an interval. Keeps the last head and the paths it has seen,
 * refreshes devices and groups when they change, and returns the new messages for this device.
 */
/** Message paths a watcher has delivered, and per chat a floor: the oldest of its messages a device kept from an
 *  earlier run. */
class Seen extends Set<string> {
  floor = new Map<string, string>();
  /** Delivered, or older than what was kept of its chat (history the device did not keep, not news): what a scan
   *  of the whole tree leaves alone. Only a scan: a message listed as new is news even when its id sorts lower,
   *  as one sent in the same millisecond can. */
  known(path: string): boolean {
    if (this.has(path)) return true;
    const f = this.floor.get(path.split("/")[1]);
    return f !== undefined && path < f;
  }
}

/** What a device kept of a chat from an earlier run, to start from without reading the repository's tree. */
export type Kept = { devices: Device[]; groups: Group[]; paths: string[] };

export class Watcher {
  head: string | null = null;
  seen = new Seen();
  devices: Device[] = [];
  groups: Group[] = [];
  private bus: Bus;
  private me: Device;
  private reconciled = Date.now();
  constructor(bus: Bus, me: Device) { this.bus = bus; this.me = me; }

  get channels() { return new Set(this.bus.channelsFor(this.me.id, this.devices, this.groups)); }

  /** The head the first tick moves to when start() was given an older one. */
  private resume: string | null = null;
  private kept = false;

  /** `from`: a head an earlier watcher stopped at, so what arrived since is delivered on the first tick. With
   *  `kept`, what this device kept at `from` (its people, groups and newest messages), no tree is read: each
   *  chat's history older than what was kept counts as seen. */
  async start(from?: string | null, kept?: Kept): Promise<void> {
    const now = await this.bus.head();
    this.head = from || now;
    if (from && kept) {
      [this.devices, this.groups, this.kept] = [kept.devices, kept.groups, true];
      for (const p of kept.paths) {
        this.seen.add(p);
        const ch = p.split("/")[1], f = this.seen.floor.get(ch);
        if (f === undefined || p < f) this.seen.floor.set(ch, p);
      }
    } else if (this.head) {
      // everything already in this device's channels counts as seen; only new messages are delivered
      let tree;
      try { tree = await this.bus.tree(this.head); }
      catch { this.head = now; tree = now ? await this.bus.tree(now) : []; } // that head is gone: start from now
      await this.refresh();
      const mine = this.channels;
      for (const e of tree) if (isMessagePath(e.path) && mine.has(e.path.split("/")[1])) this.seen.add(e.path);
    }
    if (now) await this.bus.headFrom(now); // the ETag head() just got: the first tick is free while nothing moves
    this.resume = this.head !== now ? now : null;
  }

  /** Everyone's receipts; `tickReceipts()` brings them up to date (free while the receipts branch has not moved). */
  receipts: Receipts = {};
  async tickReceipts(): Promise<boolean> {
    const head = await this.bus.headIfChanged("receipts");
    if (!head) return false;
    this.receipts = await this.bus.receipts(head);
    return true;
  }

  /** This account's pins; `tickPins()` picks up a pin made on another device signed in as the same nick#id. */
  pins: Pin[] = [];
  async tickPins(): Promise<boolean> {
    const head = await this.bus.headIfChanged("pins");
    if (!head) return false;
    this.pins = await this.bus.pins(this.me.id, head);
    return true;
  }

  /** This account's drafts; `tickDrafts()` picks up one typed on another device signed in as it. */
  drafts: Drafts = {};
  async tickDrafts(): Promise<boolean> {
    const head = await this.bus.headIfChanged("drafts");
    if (!head) return false;
    this.drafts = await this.bus.drafts(this.me.id, head);
    return true;
  }

  /** Everyone's presence; `tickPresence()` picks up a heartbeat or a new status (free while nothing moved). */
  presence: Record<string, Presence> = {};
  async tickPresence(): Promise<boolean> {
    const head = await this.bus.headIfChanged("presence");
    if (!head) return false;
    this.presence = await this.bus.presence(head);
    return true;
  }

  /** Everyone's reactions; `tickReactions()` brings them up to date (free while the branch has not moved). */
  reactions: Reactions = {};
  async tickReactions(): Promise<boolean> {
    const head = await this.bus.headIfChanged("reactions");
    if (!head) return false;
    this.reactions = await this.bus.reactions(head);
    return true;
  }

  async refresh(): Promise<void> {
    if (!this.head) return;
    [this.devices, this.groups] = await Promise.all([this.bus.devices(this.head), this.bus.groups(this.head)]);
  }

  /** New messages since the last tick; `full` also scans the tree for anything GitHub's compare view left out
   *  (a pull to refresh). */
  async tick(full = false): Promise<Message[]> {
    // the encryption keys too (free while the branch has not moved): new members' keys get the chats' keys
    this.bus.keys?.then((k) => k?.sync()).catch(() => {});
    const out: Message[] = [];
    let empty = false; // the branch moved but compare brought nothing for this device
    const next = (await this.bus.headIfChanged()) ?? this.resume;
    this.resume = null;
    if (next && next !== this.head) {
      if (!this.head) { this.head = next; await this.refresh(); }
      else {
        const res = await this.bus.changes(this.head, next, this.channels, this.seen).catch((e) => {
          // a kept head the branch no longer has (its history rewritten): the tree at `next` (the safety net
          // below) finds what is new instead
          if (!(this.kept && e instanceof GitHubError && e.status === 404)) throw e;
          full = true;
          return { messages: [], metaChanged: true, devicesChanged: true };
        });
        const prev = this.head, got = [...res.messages];
        this.head = next;
        try {
          if (res.metaChanged || res.devicesChanged) {
            const before = this.channels;
            await this.refresh();
            // a group this device was just added to: include messages already in it
            const added = [...this.channels].filter((c) => !before.has(c));
            for (const ch of added) for (const m of await this.bus.history(ch, 50, next)) if (!this.seen.has(msgPath(m))) { this.seen.add(msgPath(m)); got.push(m); }
          }
        } catch (e) {
          // the next tick starts this move again, so what it read is not lost
          this.head = prev; this.resume = next;
          for (const m of got) this.seen.delete(msgPath(m));
          throw e;
        }
        out.push(...got);
        empty = !res.messages.length && !res.metaChanged && !res.devicesChanged;
      }
    }
    // Safety net: right after a push GitHub's compare view can come back without the new files, and a
    // message skipped that way would never be read again. The commit's own tree always has them, so it is
    // scanned when the branch moved and compare brought nothing (just when a notification for that message
    // arrives), on a pull to refresh, and every five minutes.
    // ponytail: one recursive tree read per such move; read only the changed channels' folders if repos grow large
    if (this.head && (full || empty || Date.now() - this.reconciled > 5 * 60_000)) {
      this.reconciled = Date.now();
      try { out.push(...(await this.reconcile())); } catch { /* a safety net: the next one tries again, and what this tick read still goes out */ }
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Messages in this device's channels that are in the repository but were never delivered. */
  async reconcile(): Promise<Message[]> {
    if (!this.head) return [];
    const mine = this.channels;
    const missing = (await this.bus.tree(this.head)).filter((e) => isMessagePath(e.path) && mine.has(e.path.split("/")[1]) && !this.seen.known(e.path));
    const found = await Promise.all(missing.map((e) => this.bus.readMessage(e.sha)));
    missing.forEach((e) => this.seen.add(e.path));
    return found;
  }
}

export { PALETTES, artSvg, artDataUrl, paletteFor, type Art, type Palette } from "./art.ts";

/** The picture to show for a device: its own, else generated art for agents; people without one get initials. */
export function pictureOf(d: Pick<Device, "id" | "kind" | "picture">): Picture | null {
  return d.picture ?? (d.kind === "agent" ? { seed: d.id, palette: defaultPalette(d.id) } : null);
}
