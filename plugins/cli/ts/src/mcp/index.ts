import { closeSync, constants as fsConstants, lstatSync, openSync, writeSync } from "node:fs";
import { basename, dirname } from "node:path";
import { connectAt, peerUid } from "../libc.ts";
import { dumps, type JsonObject, object, type Value } from "../json.ts";
import { closeDir } from "../privatefs.ts";
import { uid } from "../paths.ts";
import { cachedCaller, setCallerOverride } from "../caller.ts";
import { call as callControl } from "../control.ts";
import { shareable } from "../telemetry.ts";
import { cliVersion } from "../version.ts";
import { Found } from "../browse/args.ts";
import { answerDeadline } from "../browse/deadline.ts";
import { awaitDaemon, DaemonDidNotStart, spawnDaemon } from "../browse/daemon/spawn.ts";
import { BrowseError, cancelledAfterSend, gone, mutatingCommand, PythonCrash, stalled, unreachable } from "../browse/errors.ts";
import { Absent, CONNECT_WAIT_MS, connect, exchange, Link, linkOnFd, MAX_RESPONSE, type OutgoingFrame } from "../browse/exchange.ts";
import { pluginMode } from "../browse/route.ts";
import { agentEnv, type Endpoint, endpointChoice, endpointKey, envSession, namespaceName, optionsFrom, Refused, rootOf, sessionKey, sessionName, sessionOwner, splitUrl } from "../browse/request.ts";
import { autoSessionsOn, claimAutoSession } from "../browse/serve.ts";
import { Call } from "../telemetry.ts";
import { type ManageArgs, manageMain, MCP_MANAGE_HELP, parseManage } from "./install.ts";
import { type DisplayRef, MAX_DISPLAY_IMAGES, type ProfileSummary, type TabInfo } from "./tools.ts";
import { checkSocket, deriveAutoSession, NoDaemon, openBrowseDir } from "../browse/session.ts";
import { stripLoneSurrogates } from "../browse/untrusted.ts";
import { DEFAULT_REPL_IDLE_TIMEOUT_MS, McpServer, serveStdio } from "./server.ts";
import type { Daemon, DaemonAnswer, DaemonRequest } from "./tools.ts";
import { formatG } from "../util/numbers.ts";

const VALUE_FLAGS: Readonly<Record<string, string>> = {
  "--port": "port",
  "--ws": "ws",
  "--data-dir": "data_dir",
  "--session": "session",
  "--namespace": "namespace",
  "--cdp": "cdp",
  "--timeout": "timeout",
  "--idle-timeout": "idle_timeout",
  "--agent": "agent",
  "--title": "title",
};
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const FALLBACK_DEADLINE_S = 960;
const PLUGIN_REFUSED = 77;
const USAGE_STATUS = 2;
export const ORPHAN_CHECK_INTERVAL_MS = 30_000;

export const MCP_HELP = `Usage: ardia [--port N] [--session S] mcp [--read-only] [--port N] [--session S] [--namespace NS] [--data-dir DIR] [--agent NAME] [--title TEXT] [--idle-timeout MS] [--socket PATH]

Runs a Model Context Protocol server on stdin/stdout (newline-delimited JSON-RPC or Content-Length framing)
that drives the Ardia browser through the browse daemon, with browser_profiles, browser_repl and browser_act
(or browser_profiles and browser_read with --read-only).

  ardia mcp install            (adds it to Claude Code, Codex and Cursor; see ardia mcp install --help)
  claude mcp add ardia -- ardia mcp
  codex mcp add ardia -- ardia mcp

--read-only restricts the server to read-only inspection tools (browser_profiles, browser_read).
--socket PATH talks to an already running daemon socket instead of starting one.
`;

export const MANAGE_ACTIONS: ReadonlySet<string> = new Set(["install", "uninstall", "status"]);
export const CLAIM_EVERY_MS = 5_000;

export type McpArgs = { found: Found; socket: string | undefined; readOnly: boolean; help: boolean };

function takeFlags(argv: readonly string[], from: number, found: Found, allowSocket: boolean): { at: number; socket: string | undefined; readOnly: boolean; help: boolean } | { error: string } {
  let at = from;
  let socket: string | undefined;
  let readOnly = false;
  let help = false;
  while (at < argv.length) {
    const token = argv[at] as string;
    if (token === "--json") {
      at += 1;
      continue;
    }
    if (allowSocket && token === "--read-only") {
      readOnly = true;
      at += 1;
      continue;
    }
    if (allowSocket && (token === "--help" || token === "-h")) {
      help = true;
      at += 1;
      continue;
    }
    const equals = token.indexOf("=");
    const name = token.startsWith("--") && equals > 0 ? token.slice(0, equals) : token;
    const known = VALUE_FLAGS[name] ?? (allowSocket && name === "--socket" ? "socket" : undefined);
    if (known === undefined) {
      if (allowSocket) return { error: `ardia mcp doesn't take ${token}` };
      break;
    }
    let value: string;
    if (equals > 0 && token.startsWith("--")) value = token.slice(equals + 1);
    else {
      if (at + 1 >= argv.length) return { error: `${name} needs a value` };
      value = argv[at + 1] as string;
      at += 1;
    }
    at += 1;
    if (known === "socket") socket = value;
    else found.values.set(known, value);
  }
  return { at, socket, readOnly, help };
}

export type ManageCall = { manage: ManageArgs };

export function mcpManageArgv(argv: readonly string[]): ManageCall | { error: string } | undefined {
  const leading = takeFlags(argv, 0, new Found(), false);
  if ("error" in leading || argv[leading.at] !== "mcp") return undefined;
  const action = argv[leading.at + 1];
  if (action === undefined || !MANAGE_ACTIONS.has(action)) return undefined;
  const managed = parseManage(argv.slice(leading.at + 1));
  return "error" in managed ? { error: managed.error } : { manage: managed };
}

export function mcpArgv(argv: readonly string[]): McpArgs | { error: string } | undefined {
  const found = new Found();
  const leading = takeFlags(argv, 0, found, false);
  if ("error" in leading || argv[leading.at] !== "mcp") return undefined;
  const trailing = takeFlags(argv, leading.at + 1, found, true);
  if ("error" in trailing) return trailing;
  return { found, socket: trailing.socket, readOnly: trailing.readOnly, help: trailing.help };
}

function endpointLabel(endpoint: Endpoint): string {
  const url = endpoint.ws ? endpoint.ws : endpoint.port !== undefined ? undefined : process.env["ARDIA_CDP_URL"];
  if (url) {
    const parts = splitUrl(url);
    return `${parts.netloc.slice(parts.netloc.lastIndexOf("@") + 1)}${parts.path}`;
  }
  return endpoint.port !== undefined ? `--port ${endpoint.port}` : "Ardia";
}

function chooseSession(found: Found, derive: (cwd: string) => string | null = deriveAutoSession): string | null {
  if (found.value("session") || envSession() || !autoSessionsOn(found)) return null;
  const id = derive(process.cwd());
  if (id !== null) found.values.set("session", id);
  return id;
}

export function displayRefs(value: unknown): DisplayRef[] {
  if (!Array.isArray(value)) return [];
  const out: DisplayRef[] = [];
  for (const item of value.slice(0, MAX_DISPLAY_IMAGES)) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record["path"] !== "string") continue;
    const size = (given: unknown) => {
      if (given === null || typeof given !== "object") return null;
      const box = given as Record<string, unknown>;
      const width = Number(box["width"]);
      const height = Number(box["height"]);
      return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { width, height } : null;
    };
    const positive = (given: unknown) => (typeof given === "number" && Number.isFinite(given) && given > 0 ? given : null);
    const region = (given: unknown) => {
      if (given === null || typeof given !== "object") return null;
      const box = given as Record<string, unknown>;
      const [x, y, width, height] = [box["x"], box["y"], box["width"], box["height"]].map(Number) as [number, number, number, number];
      return [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0 ? { x, y, width, height } : null;
    };
    const digits = (given: unknown) => (typeof given === "string" && /^\d{1,40}$/u.test(given) ? given : null);
    const bytes = typeof record["size"] === "number" && Number.isSafeInteger(record["size"]) && record["size"] >= 0 ? record["size"] : null;
    const maxInlineBase64 = Math.ceil(1_500_000 / 3) * 4 + 4;
    const inlineMime = record["mimeType"] === "image/png" || record["mimeType"] === "image/jpeg" ? record["mimeType"] : undefined;
    const inlineData = typeof record["data"] === "string" && record["data"].length > 0 && record["data"].length <= maxInlineBase64 ? record["data"] : undefined;
    out.push({
      path: record["path"],
      scale: positive(record["scale"]),
      dpr: positive(record["dpr"]),
      viewport: size(record["viewport"]),
      image: size(record["image"]),
      region: region(record["region"]),
      dev: digits(record["dev"]),
      ino: digits(record["ino"]),
      size: bytes,
      ...(inlineData !== undefined && inlineMime !== undefined ? { data: inlineData, mimeType: inlineMime } : {}),
    });
  }
  return out;
}

function failed(text: string, code: string | null, exit = 1): DaemonAnswer {
  return { exit, out: "", err: `✗ ${text}\n`, code };
}

function parsePiggybackTab(value: unknown): TabInfo | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const id = typeof record["id"] === "string" ? record["id"] : "";
  const url = typeof record["url"] === "string" ? record["url"] : "";
  if (id === "" && url === "") return null;
  return { id, title: typeof record["title"] === "string" ? record["title"] : "", url };
}

function answerFromParsed(parsed: Record<string, unknown>): DaemonAnswer {
  const exit = Number(parsed["exit"] ?? 1);
  const display = displayRefs(parsed["display"]);
  const activeTab = parsePiggybackTab(parsed["active_tab"]);
  return {
    exit: Number.isFinite(exit) ? exit : 1,
    out: typeof parsed["out"] === "string" ? parsed["out"] : "",
    err: typeof parsed["err"] === "string" ? parsed["err"] : "",
    code: typeof parsed["code"] === "string" ? parsed["code"] : null,
    ...(display.length > 0 ? { display } : {}),
    ...(activeTab !== undefined ? { activeTab } : {}),
  };
}

function answerOf(raw: Buffer): DaemonAnswer {
  return answerFromParsed(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
}

type PendingMcp = {
  command: string;
  frame: OutgoingFrame | undefined;
  allowUntagged: boolean;
  resolve: (answer: DaemonAnswer) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanup: () => void;
};

class ReusedBeforeWriteError extends Error {}

class PersistentDaemonConn {
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  private retired = false;
  private readonly pending = new Map<number, PendingMcp>();

  constructor(
    private readonly link: Link,
    private readonly onClosed: () => void,
    private readonly onKeepAliveConfirmed: () => void,
    private readonly onNoKeepAlive: () => void,
  ) {
    link.onChunk = (chunk) => this.onChunk(chunk);
    link.onEnd = () => this.failAll();
    this.bumpRef();
  }

  get alive(): boolean {
    return this.open && !this.retired;
  }

  private get open(): boolean {
    return !this.closed && this.link.socket !== undefined && !this.link.got.ended;
  }

  retire(): void {
    if (this.retired) return;
    this.retired = true;
    this.onClosed();
    if (this.pending.size === 0) this.destroy();
  }

  private bumpRef(): void {
    if (this.retired && this.pending.size === 0) {
      this.destroy();
      return;
    }
    const sock = this.link.socket;
    if (sock === undefined) return;
    if (this.pending.size === 0) sock.unref();
    else sock.ref();
  }

  private onChunk(chunk: Uint8Array): void {
    if (this.closed) return;
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.buffer = this.buffer.length === 0 ? incoming : Buffer.concat([this.buffer, incoming]);
    for (let nl = this.buffer.indexOf(0x0a); nl >= 0; nl = this.buffer.indexOf(0x0a)) {
      if (nl + 1 > MAX_RESPONSE) {
        this.failAll(new BrowseError("The daemon's answer was too large", 1, undefined, "answer_too_large"));
        return;
      }
      const line = this.buffer.subarray(0, nl).toString("utf8");
      this.buffer = this.buffer.subarray(nl + 1);
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch (error) {
        this.failAll(error);
        return;
      }
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        this.failAll(new SyntaxError("The daemon's answer wasn't a JSON object"));
        return;
      }
      const parsed = raw as Record<string, unknown>;
      const reqId = parsed["req_id"];
      if (typeof reqId === "number") {
        const entry = this.pending.get(reqId);
        if (entry === undefined) continue;
        this.pending.delete(reqId);
        clearTimeout(entry.timer);
        entry.cleanup();
        this.bumpRef();
        this.onKeepAliveConfirmed();
        entry.resolve(answerFromParsed(parsed));
      } else if (this.pending.size === 1) {
        const lone = this.pending.entries().next().value;
        if (lone === undefined || !lone[1].allowUntagged) {
          this.failAll();
          return;
        }
        const [onlyId, entry] = lone;
        this.pending.delete(onlyId);
        clearTimeout(entry.timer);
        entry.cleanup();
        this.onNoKeepAlive();
        this.destroy();
        entry.resolve(answerFromParsed(parsed));
        return;
      } else {
        this.failAll();
        return;
      }
    }
    if (this.buffer.length > MAX_RESPONSE) {
      this.failAll(new BrowseError("The daemon's answer was too large", 1, undefined, "answer_too_large"));
    }
  }

  private failAll(overrideError?: unknown): void {
    if (this.closed) return;
    this.closed = true;
    this.onClosed();
    this.link.destroy();
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.cleanup();
      if (overrideError !== undefined) entry.reject(overrideError);
      else if (entry.frame?.mayHaveReachedPeer !== true) entry.reject(new ReusedBeforeWriteError(entry.command));
      else entry.reject(gone(entry.command));
    }
  }

  destroy(): void {
    this.failAll();
  }

  request(line: Buffer, reqId: number, command: string, seconds: number, allowUntagged: boolean, signal?: AbortSignal): Promise<DaemonAnswer> {
    if (signal?.aborted) return Promise.reject(new BrowseError("cancelled", 130, "interrupted"));
    if (!this.alive) return Promise.reject(new ReusedBeforeWriteError(command));
    return new Promise<DaemonAnswer>((resolve, reject) => {
      const frame = this.link.prepare(line);
      const abandon = () => {
        if (frame.withdraw()) {
          this.bumpRef();
          return;
        }
        if (frame.state === "partial") {
          this.failAll();
          return;
        }
        if (this.open) this.link.send(Buffer.from(`{"cancel":${reqId}}\n`, "utf8"));
        if (allowUntagged) this.retire();
        this.bumpRef();
      };
      const onAbort = () => {
        if (!this.pending.delete(reqId)) return;
        clearTimeout(timer);
        const reached = frame.mayHaveReachedPeer;
        abandon();
        reject(reached ? cancelledAfterSend(command) : new BrowseError("cancelled", 130, "interrupted"));
      };
      const timer = setTimeout(() => {
        if (!this.pending.delete(reqId)) return;
        signal?.removeEventListener("abort", onAbort);
        const reached = frame.mayHaveReachedPeer;
        abandon();
        reject(reached ? stalled(command, seconds) : unreachable(`the ardia browse daemon didn't take the command in ${formatG(seconds)} s (see the session log)`));
      }, Math.max(1, seconds * 1000));
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      const entry: PendingMcp = { command, frame, allowUntagged, resolve, reject, timer, cleanup };
      this.pending.set(reqId, entry);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.bumpRef();
      this.link.enqueue(frame);
    });
  }
}

export async function socketLink(path: string, peerUidOf: (fd: number) => number = peerUid): Promise<Link> {
  let info;
  try {
    info = lstatSync(path);
  } catch {
    throw new BrowseError(`No daemon socket at ${path}`, 1, "daemon_unreachable");
  }
  if (!info.isSocket() || info.uid !== uid()) throw new BrowseError(`Refusing ${path}: it isn't a socket owned by you`, 1, "socket_refused");
  let dirFd: number;
  try {
    dirFd = openSync(dirname(path), fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
  } catch (error) {
    throw new BrowseError(`Can't reach the daemon at ${path}: ${error instanceof Error ? error.message : String(error)}`, 1, "daemon_unreachable");
  }
  let fd: number;
  try {
    fd = connectAt(dirFd, basename(path), CONNECT_WAIT_MS);
  } catch (error) {
    throw new BrowseError(`Can't reach the daemon at ${path}: ${error instanceof Error ? error.message : String(error)}`, 1, "daemon_unreachable");
  } finally {
    closeSync(dirFd);
  }
  return linkOnFd(fd, peerUidOf);
}

export type SessionClaim = (root: string, namespace: string, keySource: string, id: string, timeout: Value, signal?: AbortSignal) => Promise<{ notice: string | null }>;

const claimRegistry: SessionClaim = (root, namespace, keySource, id, timeout, signal) => claimAutoSession(root, namespace, keySource, timeout, new Call(["mcp"]), id, signal);

export class SessionDaemon implements Daemon {
  readonly root: string;
  readonly key: string;
  readonly session: string;
  readonly auto: string | null;
  readonly namespace: string;
  readonly keySource: string;
  private readonly config: JsonObject;
  private claimedAt = -Infinity;
  private claiming: { promise: Promise<string | null>; controller: AbortController; waiters: number; aborted: boolean } | null = null;
  private cleanup: Promise<void> | null = null;
  private persistent: PersistentDaemonConn | null = null;
  private opening: Promise<PersistentDaemonConn> | null = null;
  private probing: Promise<void> | null = null;
  private keepAlive: "unknown" | "yes" | "no" = "unknown";
  private closed = false;
  private nextReqId = 1;

  constructor(
    private readonly found: Found,
    private readonly socket: string | undefined,
    derive: (cwd: string) => string | null = deriveAutoSession,
    private readonly claim: SessionClaim = claimRegistry,
  ) {
    this.auto = chooseSession(found, derive);
    this.session = sessionName(found);
    const namespace = namespaceName(found);
    this.namespace = namespace;
    const endpoint = endpointChoice(found);
    this.root = rootOf(endpoint);
    const keySource = endpointKey(endpoint, this.root);
    this.keySource = keySource;
    const forPlugin = process.env["ARDIA_BROWSE_FOR_PLUGIN"] === "1";
    this.key = sessionKey(namespace, keySource, this.session, forPlugin);
    this.config = object([
      ["session", this.session],
      ["namespace", namespace],
      ["key", this.key],
      ["data_root", this.root],
      ["ws", endpoint.ws ?? null],
      ["port", endpoint.port ?? null],
      ["data_dir", endpoint.dataDir ?? null],
      ["endpoint_label", endpointLabel(endpoint)],
      ["idle_timeout_ms", null],
      ["debug", false],
      ["no_auto_dialog", false],
      ["pin_tab", null],
      ["for_plugin", forPlugin],
      ["owner", sessionOwner(namespace, keySource, this.session, forPlugin)],
    ]);
  }

  private async openIfLive(): Promise<Link | null> {
    const dir = openBrowseDir(this.root);
    try {
      checkSocket(dir, `${this.key}.sock`);
      return await connect(dir, `${this.key}.sock`, performance.now() + CONNECT_WAIT_MS);
    } catch (error) {
      if (error instanceof NoDaemon || error instanceof Absent) return null;
      throw error;
    } finally {
      closeDir(dir);
    }
  }

  private async link(signal?: AbortSignal): Promise<Link> {
    if (signal?.aborted) throw new BrowseError("cancelled", 130, "interrupted");
    if (this.socket !== undefined) return socketLink(this.socket);
    const live = await this.openIfLive();
    if (live !== null) return live;
    if (signal?.aborted) throw new BrowseError("cancelled", 130, "interrupted");
    const dir = openBrowseDir(this.root);
    try {
      return await awaitDaemon(dir.fd, this.key, spawnDaemon(dir.fd, this.key, this.config, process.execPath), () => this.openIfLive());
    } finally {
      closeDir(dir);
    }
  }

  private payload(request: DaemonRequest, keepAlive = false, reqId?: number): { line: Buffer; timeout: Value } {
    const { entries, timeout: defaultTimeout } = optionsFrom(this.found);
    let timeout: Value = defaultTimeout;
    const givenTimeout = this.found.value("timeout");
    if (givenTimeout !== undefined) {
      const parsed = Number(givenTimeout);
      if (!Number.isInteger(parsed) || parsed <= 0) throw new BrowseError("--timeout takes a positive whole number of milliseconds", 2, "usage");
      timeout = BigInt(parsed);
      entries.set("timeout_ms", timeout);
    }
    let hasBig = false;
    const plainOptions: Record<string, unknown> = {};
    for (const [key, value] of entries) {
      if (typeof value === "bigint") {
        const num = Number(value);
        if (!Number.isSafeInteger(num)) hasBig = true;
        plainOptions[key] = num;
      } else {
        plainOptions[key] = value;
      }
    }
    if (hasBig || (request.maxOutput !== null && !Number.isSafeInteger(request.maxOutput))) {
      entries.set("json", request.json);
      entries.set("full", request.full);
      if (request.maxOutput !== null) entries.set("max_output", BigInt(request.maxOutput));
      entries.set("content_boundaries", true);
      entries.set("include_active_tab", true);
      entries.set("_session", this.session);
      const pairs: [string, Value][] = [
        ["argv", request.argv],
        ["options", entries],
        ["cwd", process.cwd()],
        ["env", agentEnv()],
        ["stdin", request.stdin === null ? null : stripLoneSurrogates(request.stdin)],
        ["telemetry", shareable()],
        ["caller", cachedCaller()],
      ];
      if (keepAlive && reqId !== undefined) pairs.push(["keep_alive", true], ["req_id", BigInt(reqId)]);
      return { line: Buffer.from(`${dumps(object(pairs), "spaced")}\n`, "utf8"), timeout };
    }
    plainOptions["json"] = request.json;
    plainOptions["full"] = request.full;
    if (request.maxOutput !== null) plainOptions["max_output"] = request.maxOutput;
    plainOptions["content_boundaries"] = true;
    plainOptions["include_active_tab"] = true;
    plainOptions["_session"] = this.session;
    const envObj: Record<string, unknown> = {};
    for (const [key, value] of agentEnv()) envObj[key] = value;
    const callerRaw = cachedCaller();
    const callerObj = callerRaw instanceof Map ? Object.fromEntries(callerRaw) : callerRaw;
    const body: Record<string, unknown> = {
      argv: request.argv,
      options: plainOptions,
      cwd: process.cwd(),
      env: envObj,
      stdin: request.stdin === null ? null : stripLoneSurrogates(request.stdin),
      telemetry: shareable(),
      caller: callerObj,
    };
    if (keepAlive && reqId !== undefined) {
      body["keep_alive"] = true;
      body["req_id"] = reqId;
    }
    return { line: Buffer.from(`${JSON.stringify(body)}\n`, "utf8"), timeout };
  }

  close(): void {
    this.closed = true;
    const conn = this.persistent;
    this.persistent = null;
    conn?.destroy();
  }

  async listProfiles(): Promise<ProfileSummary[]> {
    const dataDir = this.found.value("data_dir");
    const raw = await callControl(dataDir, "profiles.list", object([]), 5);
    if (!Array.isArray(raw)) return [];
    const out: ProfileSummary[] = [];
    for (const item of raw) {
      if (!(item instanceof Map)) continue;
      const id = String(item.get("id") ?? "");
      const name = String(item.get("name") ?? id);
      if (id === "") continue;
      const isDefault = item.get("default") === true;
      let containers: ProfileSummary["containers"];
      try {
        const listed = await callControl(dataDir, "profiles.containers", object([["profile", id]]), 5);
        if (listed instanceof Map && Array.isArray(listed.get("containers"))) {
          containers = (listed.get("containers") as Value[])
            .filter((entry): entry is JsonObject => entry instanceof Map)
            .map((entry) => ({
              id: String(entry.get("id") ?? ""),
              name: String(entry.get("name") ?? ""),
            }))
            .filter((entry) => entry.id !== "");
        }
      } catch {}
      out.push({
        id,
        name,
        ...(isDefault ? { default: true } : {}),
        ...(containers && containers.length > 0 ? { containers } : {}),
      });
    }
    return out;
  }

  private async persistentConn(signal?: AbortSignal): Promise<{ conn: PersistentDaemonConn; reused: boolean }> {
    if (signal?.aborted) throw new BrowseError("cancelled", 130, "interrupted");
    if (this.closed) throw new BrowseError("daemon client closed", 1, "daemon_unreachable");
    if (this.persistent !== null && this.persistent.alive) return { conn: this.persistent, reused: true };
    let pending = this.opening;
    if (pending === null) {
      pending = (async () => {
        const link = await this.link();
        if (this.closed) {
          link.destroy();
          throw new BrowseError("daemon client closed", 1, "daemon_unreachable");
        }
        const conn = new PersistentDaemonConn(
          link,
          () => {
            if (this.persistent === conn) this.persistent = null;
          },
          () => {
            this.keepAlive = "yes";
          },
          () => {
            this.keepAlive = "no";
          },
        );
        this.persistent = conn;
        return conn;
      })();
      this.opening = pending;
      const clearOpening = () => {
        if (this.opening === pending) this.opening = null;
      };
      pending.then(clearOpening, clearOpening);
    }
    if (signal === undefined) return { conn: await pending, reused: false };
    const conn = await new Promise<PersistentDaemonConn>((resolve, reject) => {
      const onAbort = () => reject(new BrowseError("cancelled", 130, "interrupted"));
      signal.addEventListener("abort", onAbort, { once: true });
      pending.then(
        (opened) => {
          signal.removeEventListener("abort", onAbort);
          if (signal.aborted) reject(new BrowseError("cancelled", 130, "interrupted"));
          else resolve(opened);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
    return { conn, reused: false };
  }

  private waitProbe(signal?: AbortSignal): Promise<void> {
    const active = this.probing;
    if (active === null) return Promise.resolve();
    if (signal === undefined) return active;
    if (signal.aborted) return Promise.reject(new BrowseError("cancelled", 130, "interrupted"));
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(new BrowseError("cancelled", 130, "interrupted"));
      signal.addEventListener("abort", onAbort, { once: true });
      active.then(() => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) reject(new BrowseError("cancelled", 130, "interrupted"));
        else resolve();
      });
    });
  }

  private awaitCleanup(signal?: AbortSignal): Promise<void> {
    const pending = this.cleanup;
    if (pending === null) return Promise.resolve();
    if (signal === undefined) return pending;
    if (signal.aborted) return Promise.reject(new BrowseError("cancelled", 130, "interrupted"));
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(new BrowseError("cancelled", 130, "interrupted"));
      signal.addEventListener("abort", onAbort, { once: true });
      pending.then(() => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) reject(new BrowseError("cancelled", 130, "interrupted"));
        else resolve();
      });
    });
  }

  async register(now = Date.now(), signal?: AbortSignal): Promise<string | null> {
    if (this.auto === null || this.socket !== undefined) return null;
    if (signal?.aborted) throw new BrowseError("cancelled", 130, "interrupted");
    while (this.claiming === null && this.cleanup !== null) await this.awaitCleanup(signal);
    if (signal?.aborted) throw new BrowseError("cancelled", 130, "interrupted");
    let current = this.claiming;
    if (current === null || current.aborted) {
      if (now - this.claimedAt < CLAIM_EVERY_MS) return null;
      const controller = new AbortController();
      const entry: { promise: Promise<string | null>; controller: AbortController; waiters: number; aborted: boolean } = {
        controller,
        waiters: 0,
        aborted: false,
        promise: Promise.resolve(null),
      };
      entry.promise = (async () => {
        try {
          const claimed = await this.claim(this.root, this.namespace, this.keySource, this.auto as string, optionsFrom(this.found).timeout, controller.signal);
          if (!controller.signal.aborted) this.claimedAt = now;
          return claimed.notice;
        } finally {
          if (this.claiming === entry) this.claiming = null;
        }
      })();
      this.claiming = entry;
      current = entry;
    }
    current.waiters += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      current.waiters -= 1;
      if (current.waiters <= 0 && !current.aborted) {
        current.aborted = true;
        if (this.claiming === current) this.claiming = null;
        const tail = current.promise.then(() => undefined, () => undefined);
        const chained = (this.cleanup ?? Promise.resolve()).then(() => tail);
        this.cleanup = chained;
        void chained.finally(() => {
          if (this.cleanup === chained) this.cleanup = null;
        });
        current.controller.abort();
      }
    };
    if (signal === undefined) {
      try {
        return await current.promise;
      } finally {
        released = true;
        current.waiters -= 1;
      }
    }
    return new Promise<string | null>((resolve, reject) => {
      const onAbort = () => {
        release();
        reject(new BrowseError("cancelled", 130, "interrupted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      current.promise.then(
        (notice) => {
          signal.removeEventListener("abort", onAbort);
          if (!released) {
            released = true;
            current.waiters -= 1;
          }
          if (signal.aborted) reject(new BrowseError("cancelled", 130, "interrupted"));
          else resolve(notice);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          if (!released) {
            released = true;
            current.waiters -= 1;
          }
          reject(error);
        },
      );
    });
  }

  async run(request: DaemonRequest, signal?: AbortSignal, quickMs?: number): Promise<DaemonAnswer> {
    try {
      if (signal?.aborted) return failed("cancelled", "interrupted", 130);
      const notice = await this.register(Date.now(), signal);
      if (signal?.aborted) return failed("cancelled", "interrupted", 130);
      if (notice) {
        const answer = await this.run(request, signal, quickMs);
        return { ...answer, err: `${notice}\n${answer.err}` };
      }
      while (this.keepAlive === "unknown" && this.probing !== null) {
        await this.waitProbe(signal);
      }
      const isProbe = this.keepAlive === "unknown";
      const usePersistent = this.keepAlive !== "no";
      const reqId = usePersistent ? this.nextReqId++ : undefined;
      const { line, timeout } = this.payload(request, usePersistent, reqId);
      if (line.length - 1 > MAX_REQUEST_BYTES) return failed("The request is over 16 MB", "request_too_large");
      const deadline = answerDeadline(request.argv, timeout);
      const seconds = quickMs !== undefined ? quickMs / 1000 : typeof deadline === "number" ? deadline : FALLBACK_DEADLINE_S;
      if (signal?.aborted) return failed("cancelled", "interrupted", 130);
      if (usePersistent && reqId !== undefined) {
        let releaseProbe: (() => void) | null = null;
        if (isProbe) {
          this.probing = new Promise<void>((resolve) => {
            releaseProbe = resolve;
          });
        }
        try {
          const runOnce = async (id: number, bytes: Buffer): Promise<{ answer: DaemonAnswer; reused: boolean; conn: PersistentDaemonConn }> => {
            const { conn, reused } = await this.persistentConn(signal);
            const answer = await conn.request(bytes, id, request.argv[0] ?? "", seconds, isProbe || !reused, signal);
            if (answer.code === "session_closing") conn.retire();
            return { answer, reused, conn };
          };
          try {
            const { answer, reused } = await runOnce(reqId, line);
            if (reused && answer.code === "session_closing" && !signal?.aborted && !mutatingCommand(request.argv[0] ?? "")) {
              const retryId = this.nextReqId++;
              const retryPayload = this.payload(request, true, retryId);
              return (await runOnce(retryId, retryPayload.line)).answer;
            }
            return answer;
          } catch (error) {
            if (error instanceof ReusedBeforeWriteError && !signal?.aborted) {
              const retryId = this.nextReqId++;
              const retryPayload = this.payload(request, true, retryId);
              return (await runOnce(retryId, retryPayload.line)).answer;
            }
            if (error instanceof ReusedBeforeWriteError) throw gone(request.argv[0] ?? "");
            throw error;
          }
        } finally {
          if (releaseProbe !== null) {
            this.probing = null;
            (releaseProbe as () => void)();
          }
        }
      }
      const link = await this.link(signal);
      if (signal?.aborted) {
        link.destroy();
        return failed("cancelled", "interrupted", 130);
      }
      const abort = () => {
        link.destroy();
        link.ended("ECANCELED");
      };
      signal?.addEventListener("abort", abort, { once: true });
      try {
        if (signal?.aborted) {
          abort();
          return failed("cancelled", "interrupted", 130);
        }
        return answerOf(await exchange(link, line, request.argv[0] ?? "", seconds));
      } finally {
        signal?.removeEventListener("abort", abort);
      }
    } catch (error) {
      if (error instanceof BrowseError) return failed(error.text, error.code ?? error.fallback, error.exit);
      if (error instanceof DaemonDidNotStart) return failed(error.message, "daemon_unreachable");
      if (error instanceof Refused) return failed(error.message, "invalid_name");
      if (error instanceof PythonCrash) return failed(error.line, "internal_error");
      if (error instanceof SyntaxError) return failed("The daemon's answer wasn't JSON", "internal_error");
      throw error;
    }
  }
}

function stderr(text: string): void {
  try {
    writeSync(2, text);
  } catch {}
}

export function mcpManageMain(parsed: ManageCall | { error: string }): number {
  if ("error" in parsed) {
    stderr(`ardia: ${parsed.error}\n\n${MCP_MANAGE_HELP}`);
    return USAGE_STATUS;
  }
  if (pluginMode()) {
    stderr("ardia: mcp isn't available to plugins\n");
    return PLUGIN_REFUSED;
  }
  return manageMain(parsed.manage, (text) => process.stdout.write(text));
}

export function parentAlive(initialPpid: number, currentPpid: number = process.ppid, probe: (pid: number) => boolean = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}): boolean {
  if (initialPpid <= 1) return true;
  if (currentPpid <= 1 || currentPpid !== initialPpid) return false;
  return probe(initialPpid);
}

export function startOrphanWatchdog(
  initialPpid: number,
  intervalMs: number,
  onOrphan: () => void,
  check: () => boolean = () => parentAlive(initialPpid),
): () => void {
  if (initialPpid <= 1 || intervalMs <= 0) return () => undefined;
  const timer = setInterval(() => {
    if (!check()) {
      clearInterval(timer);
      onOrphan();
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export function lifecycleLog(event: "startup" | "shutdown", fields: Record<string, unknown>): string {
  return `${JSON.stringify({ event, source: "ardia-mcp", pid: process.pid, ppid: process.ppid, timestamp: new Date().toISOString(), ...fields })}\n`;
}

export async function mcpMain(parsed: McpArgs | { error: string }): Promise<number> {
  if ("error" in parsed) {
    stderr(`ardia: ${parsed.error}\n${MCP_HELP}`);
    return USAGE_STATUS;
  }
  if (parsed.help) {
    process.stdout.write(MCP_HELP);
    return 0;
  }
  if (pluginMode()) {
    stderr("ardia: mcp isn't available to plugins\n");
    return PLUGIN_REFUSED;
  }
  const agentFlag = parsed.found.value("agent");
  const titleFlag = parsed.found.value("title");
  if (agentFlag !== undefined || titleFlag !== undefined) {
    setCallerOverride({ agent: agentFlag, title: titleFlag });
  }
  const idleRaw = parsed.found.value("idle_timeout");
  let replIdleTimeoutMs = DEFAULT_REPL_IDLE_TIMEOUT_MS;
  if (idleRaw !== undefined) {
    const parsedIdle = Number(idleRaw);
    if (!Number.isInteger(parsedIdle) || parsedIdle < 0) {
      stderr("ardia: --idle-timeout takes a non-negative whole number of milliseconds\n");
      return USAGE_STATUS;
    }
    replIdleTimeoutMs = parsedIdle;
  }
  let daemon: SessionDaemon;
  try {
    daemon = new SessionDaemon(parsed.found, parsed.socket);
  } catch (error) {
    stderr(`ardia: ${error instanceof Error ? error.message : String(error)}\n`);
    return USAGE_STATUS;
  }
  const server = new McpServer({
    daemon,
    version: cliVersion(),
    readOnly: parsed.readOnly,
    replIdleTimeoutMs,
    onCaller: (next) => setCallerOverride(next),
    log: (line) => stderr(`${line}\n`),
  });
  let shutdownReason = "stdin-end";
  stderr(
    lifecycleLog("startup", {
      readOnly: parsed.readOnly,
      replIdleTimeoutMs,
      orphanCheckIntervalMs: ORPHAN_CHECK_INTERVAL_MS,
    }),
  );
  const session = serveStdio(server, process.stdin, (bytes) => new Promise((resolve, reject) => process.stdout.write(bytes, (error) => (error ? reject(error) : resolve()))));
  const stopWith = (reason: string) => () => {
    shutdownReason = reason;
    session.stop();
  };
  const stopWatchdog = startOrphanWatchdog(process.ppid, ORPHAN_CHECK_INTERVAL_MS, stopWith("parent-exited"));
  process.once("SIGTERM", stopWith("sigterm"));
  process.once("SIGINT", stopWith("sigint"));
  process.once("SIGHUP", stopWith("sighup"));
  process.stdout.on("error", stopWith("stdout-error"));
  try {
    await session.done;
  } finally {
    stopWatchdog();
    daemon.close();
    stderr(lifecycleLog("shutdown", { reason: shutdownReason, exitCode: 0 }));
  }
  return 0;
}
