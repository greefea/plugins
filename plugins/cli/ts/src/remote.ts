import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { cachedCaller } from "./caller.ts";
import { dumps, parseText, type Value } from "./json.ts";
import { home, join } from "./paths.ts";
import { PROTOCOL } from "./protocol.ts";

export const REMOTE_PROTOCOL_VERSION = "ardia-remote-v1";
export const REMOTE_PAIRING_SCHEME = "ardia-remote";
export const MAX_REMOTE_FRAME_BYTES = 1_048_576;
const SAFE_ID = /^[A-Za-z0-9._-]{4,64}$/u;

export type RemoteHost = {
  id: string;
  name: string;
  relay: string;
  key: string;
  clientId: string;
};

export type RemoteHostStore = {
  defaultHost: string | null;
  hosts: RemoteHost[];
};

export type RemoteDirection = "c2h" | "h2c";

export function validRemoteId(raw: string): boolean {
  return SAFE_ID.test(raw);
}

export function validRelayUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "wss:") return parsed.hostname !== "";
    if (parsed.protocol === "ws:") {
      return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
    }
    return false;
  } catch {
    return false;
  }
}

export function parsePairingUri(raw: string): { relay: string; hostId: string; name: string; key: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error("invalid pairing URI");
  }
  if (parsed.protocol !== `${REMOTE_PAIRING_SCHEME}:` || parsed.hostname !== "v1") {
    throw new Error("unsupported pairing URI version");
  }
  const relay = parsed.searchParams.get("relay") ?? "";
  const hostId = parsed.searchParams.get("host") ?? "";
  const rawName = (parsed.searchParams.get("name") ?? "").trim().slice(0, 64);
  const key = parsed.searchParams.get("key") ?? "";
  if (!validRelayUrl(relay)) throw new Error("relay URL must use wss:// (or loopback ws://)");
  if (!validRemoteId(hostId)) throw new Error("invalid host ID in pairing URI");
  const secret = Buffer.from(key, "base64url");
  if (secret.length !== 32) throw new Error("pairing key must decode to 32 bytes");
  return { relay, hostId, name: rawName || hostId, key: secret.toString("base64url") };
}

export function formatPairingUri(bundle: { relay: string; hostId: string; name: string; key: string }): string {
  if (!validRelayUrl(bundle.relay)) throw new Error("relay URL must use wss:// (or loopback ws://)");
  if (!validRemoteId(bundle.hostId)) throw new Error("invalid host ID");
  const secret = Buffer.from(bundle.key, "base64url");
  if (secret.length !== 32) throw new Error("pairing key must be 32 bytes");
  const url = new URL(`${REMOTE_PAIRING_SCHEME}://v1`);
  url.searchParams.set("relay", bundle.relay);
  url.searchParams.set("host", bundle.hostId);
  url.searchParams.set("name", bundle.name);
  url.searchParams.set("key", secret.toString("base64url"));
  return url.toString();
}

export function hostAuthToken(secret: Buffer, hostId: string): string {
  return createHmac("sha256", secret).update(`${REMOTE_PROTOCOL_VERSION}|host-auth|${hostId}`, "utf8").digest("base64url");
}

export function clientAuthToken(secret: Buffer, hostId: string): string {
  return createHmac("sha256", secret).update(`${REMOTE_PROTOCOL_VERSION}|client-auth|${hostId}`, "utf8").digest("base64url");
}

export function clientAuthHash(secret: Buffer, hostId: string): string {
  return createHash("sha256").update(clientAuthToken(secret, hostId), "utf8").digest("hex");
}

export function deriveSessionKeys(
  secret: Buffer,
  hostId: string,
  clientId: string,
  sessionId: string,
  clientNonce: Buffer,
  hostNonce: Buffer,
): { c2h: Buffer; h2c: Buffer } {
  const salt = Buffer.concat([clientNonce, hostNonce]);
  const info = Buffer.from(`${REMOTE_PROTOCOL_VERSION}|${hostId}|${clientId}|${sessionId}`, "utf8");
  const okm = Buffer.from(hkdfSync("sha256", secret, salt, info, 64));
  return { c2h: okm.subarray(0, 32), h2c: okm.subarray(32, 64) };
}

function frameNonce(dir: RemoteDirection, seq: number): Buffer {
  const buf = Buffer.alloc(12);
  buf[0] = dir === "c2h" ? 1 : 2;
  buf.writeBigUInt64BE(BigInt(seq), 4);
  return buf;
}

function frameAad(hostId: string, clientId: string, sessionId: string, dir: RemoteDirection, seq: number): Buffer {
  return Buffer.from(`${REMOTE_PROTOCOL_VERSION}|${hostId}|${clientId}|${sessionId}|${dir}|${seq}`, "utf8");
}

export class RemoteCryptoSession {
  private nextSendSeq = 1;
  private lastRecvSeq = 0;

  constructor(
    readonly hostId: string,
    readonly clientId: string,
    readonly sessionId: string,
    private readonly keys: { c2h: Buffer; h2c: Buffer },
  ) {}

  seal(dir: RemoteDirection, plain: Buffer | string): { seq: number; ct: string } {
    const bytes = typeof plain === "string" ? Buffer.from(plain, "utf8") : plain;
    if (bytes.length > MAX_REMOTE_FRAME_BYTES) throw new Error("remote frame exceeds 1 MiB limit");
    const seq = this.nextSendSeq;
    this.nextSendSeq += 1;
    const key = dir === "c2h" ? this.keys.c2h : this.keys.h2c;
    const cipher = createCipheriv("aes-256-gcm", key, frameNonce(dir, seq));
    cipher.setAAD(frameAad(this.hostId, this.clientId, this.sessionId, dir, seq));
    const enc = Buffer.concat([cipher.update(bytes), cipher.final()]);
    return { seq, ct: Buffer.concat([enc, cipher.getAuthTag()]).toString("base64") };
  }

  open(dir: RemoteDirection, seq: number, ctB64: string): Buffer {
    if (!Number.isSafeInteger(seq) || seq < 1 || seq <= this.lastRecvSeq) {
      throw new Error("replayed or out-of-order remote frame");
    }
    const raw = Buffer.from(ctB64, "base64");
    if (raw.length < 16 || raw.length > MAX_REMOTE_FRAME_BYTES + 16) {
      throw new Error("invalid remote frame size");
    }
    const key = dir === "c2h" ? this.keys.c2h : this.keys.h2c;
    const decipher = createDecipheriv("aes-256-gcm", key, frameNonce(dir, seq));
    decipher.setAAD(frameAad(this.hostId, this.clientId, this.sessionId, dir, seq));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    const plain = Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]);
    this.lastRecvSeq = seq;
    return plain;
  }
}

export function hostStorePath(): string {
  const custom = process.env["ARDIA_REMOTE_HOSTS_PATH"];
  if (typeof custom === "string" && custom.trim() !== "") return custom.trim();
  return join(home(), ".config", "ardia", "remote-hosts.json");
}

export function loadHostStore(file = hostStorePath()): RemoteHostStore {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const defaultHost = typeof raw["defaultHost"] === "string" && raw["defaultHost"] !== "" ? raw["defaultHost"] : null;
    const hosts = Array.isArray(raw["hosts"])
      ? raw["hosts"]
          .filter((item): item is Record<string, unknown> => item !== null && typeof item === "object")
          .map((item) => ({
            id: String(item["id"] ?? ""),
            name: String(item["name"] ?? ""),
            relay: String(item["relay"] ?? ""),
            key: String(item["key"] ?? ""),
            clientId: String(item["clientId"] ?? ""),
          }))
          .filter((item) => validRemoteId(item.id) && validRelayUrl(item.relay) && item.key !== "" && validRemoteId(item.clientId))
      : [];
    return { defaultHost, hosts };
  } catch {
    return { defaultHost: null, hosts: [] };
  }
}

export function saveHostStore(store: RemoteHostStore, file = hostStorePath()): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function addPairedHost(uri: string, makeDefault = false, file = hostStorePath()): RemoteHost {
  const parsed = parsePairingUri(uri);
  const store = loadHostStore(file);
  const existing = store.hosts.find((h) => h.id === parsed.hostId);
  const entry: RemoteHost = {
    id: parsed.hostId,
    name: parsed.name,
    relay: parsed.relay,
    key: parsed.key,
    clientId: existing?.clientId ?? `cli-${randomBytes(6).toString("hex")}`,
  };
  const nextHosts = [...store.hosts.filter((h) => h.id !== entry.id), entry];
  const defaultHost = makeDefault ? entry.id : store.defaultHost;
  saveHostStore({ defaultHost, hosts: nextHosts }, file);
  return entry;
}

export function findHost(store: RemoteHostStore, selector: string): RemoteHost | undefined {
  const needle = selector.trim().toLowerCase();
  if (needle === "") return undefined;
  return (
    store.hosts.find((h) => h.id.toLowerCase() === needle) ??
    store.hosts.find((h) => h.name.toLowerCase() === needle)
  );
}

export function useDefaultHost(selector: string, file = hostStorePath()): string {
  const trimmed = selector.trim();
  const store = loadHostStore(file);
  if (trimmed.toLowerCase() === "local") {
    saveHostStore({ ...store, defaultHost: null }, file);
    return "local";
  }
  const match = findHost(store, trimmed);
  if (!match) throw new Error(`unknown remote host: ${selector}`);
  saveHostStore({ ...store, defaultHost: match.id }, file);
  return match.id;
}

export function removePairedHost(selector: string, file = hostStorePath()): RemoteHost {
  const store = loadHostStore(file);
  const match = findHost(store, selector);
  if (!match) throw new Error(`unknown remote host: ${selector}`);
  const hosts = store.hosts.filter((h) => h.id !== match.id);
  const defaultHost = store.defaultHost === match.id ? null : store.defaultHost;
  saveHostStore({ defaultHost, hosts }, file);
  return match;
}

let hostOverride: string | undefined;

export function setHostOverride(host: string | undefined): void {
  hostOverride = host?.trim() || undefined;
}

export function clearHostOverride(): void {
  hostOverride = undefined;
}

export function resolveRemoteHost(file = hostStorePath()): RemoteHost | null {
  const raw = hostOverride ?? process.env["ARDIA_HOST"]?.trim() ?? undefined;
  const store = loadHostStore(file);
  if (raw !== undefined && raw !== "") {
    if (raw.toLowerCase() === "local") return null;
    if (raw.toLowerCase() === "remote") {
      if (store.hosts.length === 1) return store.hosts[0]!;
      if (store.hosts.length === 0) throw new Error("no remote hosts paired; run `ardia host add <pairing-uri>`");
      throw new Error("multiple remote hosts are paired; pass an id or device name to --host");
    }
    const found = findHost(store, raw);
    if (!found) throw new Error(`unknown remote host: ${raw}`);
    return found;
  }
  if (store.defaultHost !== null) {
    return findHost(store, store.defaultHost) ?? null;
  }
  return null;
}

export async function remoteControlCall(
  host: RemoteHost,
  method: string,
  params: Value | undefined,
  timeoutSeconds = 30,
): Promise<Value> {
  const secret = Buffer.from(host.key, "base64url");
  const sessionId = `ses-${randomBytes(8).toString("hex")}`;
  const clientNonce = randomBytes(16);
  const base = host.relay.replace(/\/+$/u, "");
  const wsUrl = `${base}/v1/client/${encodeURIComponent(host.id)}`;
  const timeoutMs = Math.max(1000, Math.round(timeoutSeconds * 1000));

  return new Promise<Value>((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let session: RemoteCryptoSession | null = null;
    let settled = false;
    let stage: "join" | "hello" | "call" = "join";

    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {}
      fn();
    };

    const timer = setTimeout(() => {
      done(() => reject(new Error(`remote host ${host.name} timed out after ${timeoutSeconds}s`)));
    }, timeoutMs);

    ws.addEventListener("open", () => {
      ws.send(
        JSON.stringify({
          type: "join",
          hostId: host.id,
          clientId: host.clientId,
          sessionId,
          clientAuthToken: clientAuthToken(secret, host.id),
          clientNonce: clientNonce.toString("base64url"),
        }),
      );
    });

    ws.addEventListener("error", () => {
      done(() => reject(new Error(`could not connect to relay ${host.relay}`)));
    });

    ws.addEventListener("close", () => {
      if (!settled) done(() => reject(new Error(`remote session to ${host.name} closed unexpectedly`)));
    });

    ws.addEventListener("message", (event) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        done(() => reject(new Error("relay sent non-JSON frame")));
        return;
      }
      if (msg["type"] === "error" || msg["type"] === "refused" || msg["type"] === "close") {
        const text = String(msg["message"] ?? msg["reason"] ?? msg["code"] ?? "remote session closed");
        done(() => reject(new Error(text)));
        return;
      }
      if (stage === "join" && msg["type"] === "ready" && typeof msg["hostNonce"] === "string") {
        try {
          const hostNonce = Buffer.from(msg["hostNonce"], "base64url");
          if (hostNonce.length !== 16) throw new Error("invalid host nonce");
          const keys = deriveSessionKeys(secret, host.id, host.clientId, sessionId, clientNonce, hostNonce);
          session = new RemoteCryptoSession(host.id, host.clientId, sessionId, keys);
          let callerObj: Record<string, unknown> = { name: "ardia" };
          try {
            const caller = cachedCaller();
            callerObj = caller instanceof Map ? Object.fromEntries(caller) : caller;
          } catch {}
          const helloLine = JSON.stringify({
            id: 1,
            method: "hello",
            params: { protocol: PROTOCOL, caller: callerObj },
          });
          const sealed = session.seal("c2h", helloLine);
          stage = "hello";
          ws.send(JSON.stringify({ type: "frame", sessionId, dir: "c2h", seq: sealed.seq, ct: sealed.ct }));
        } catch (error) {
          done(() => reject(error instanceof Error ? error : new Error(String(error))));
        }
        return;
      }
      if (msg["type"] === "frame" && session !== null) {
        try {
          const seq = Number(msg["seq"]);
          const ct = String(msg["ct"] ?? "");
          const plain = session.open("h2c", seq, ct).toString("utf8");
          const parsed = parseText(plain);
          if (!(parsed instanceof Map)) throw new Error("invalid control reply");
          const err = parsed.get("error");
          if (err instanceof Map) {
            const code = String(err.get("code") ?? "failed");
            const message = String(err.get("message") ?? "remote error");
            done(() => reject(new Error(`${code}: ${message}`)));
            return;
          }
          if (stage === "hello") {
            const body = params === undefined ? "{}" : dumps(params, "compact");
            const reqLine = `{"id":2,"method":${JSON.stringify(method)},"params":${body}}`;
            const sealed = session.seal("c2h", reqLine);
            stage = "call";
            ws.send(JSON.stringify({ type: "frame", sessionId, dir: "c2h", seq: sealed.seq, ct: sealed.ct }));
            return;
          }
          const result = parsed.get("result") ?? null;
          done(() => resolve(result));
        } catch (error) {
          done(() => reject(error instanceof Error ? error : new Error(String(error))));
        }
      }
    });
  });
}

const HOST_HELP = `Usage: ardia host <command> [options]

Manage paired remote Ardia hosts for E2E-encrypted Remote Control (--host <device>)

Commands:
  list [--json]                   List paired remote hosts (never prints keys)
  add <pairing-uri> [--default]   Pair a remote host from an ardia-remote://v1 URI
  use <host|local>                Select the default host (or 'local' for this machine)
  status [--json]                 Show the active default host
  remove <host>                   Remove a paired remote host
`;

export function serveHostCommand(argv: readonly string[], file = hostStorePath()): { status: number; out: string; err: string } {
  const jsonFlag = argv.includes("--json");
  const args = argv.filter((arg) => arg !== "--json");
  const sub = args[0];
  if (!sub || sub === "-h" || sub === "--help") {
    return { status: 0, out: HOST_HELP, err: "" };
  }
  try {
    if (sub === "list") {
      const store = loadHostStore(file);
      const rows = store.hosts.map((h) => ({
        id: h.id,
        name: h.name,
        relay: h.relay,
        clientId: h.clientId,
        default: store.defaultHost === h.id,
      }));
      if (jsonFlag) return { status: 0, out: `${JSON.stringify({ defaultHost: store.defaultHost ?? "local", hosts: rows })}\n`, err: "" };
      if (rows.length === 0) return { status: 0, out: "No remote hosts paired. Run `ardia host add <pairing-uri>`.\n", err: "" };
      const lines = rows.map((r) => `${r.default ? "*" : " "} ${r.id}\t${r.name}\t${r.relay}`);
      return { status: 0, out: `${lines.join("\n")}\n`, err: "" };
    }
    if (sub === "add") {
      const makeDefault = args.includes("--default");
      const uri = args.slice(1).find((a) => !a.startsWith("-"));
      if (!uri) return { status: 2, out: "", err: "ardia host add needs a pairing URI\n" };
      const added = addPairedHost(uri, makeDefault, file);
      if (jsonFlag) {
        return {
          status: 0,
          out: `${JSON.stringify({ id: added.id, name: added.name, relay: added.relay, clientId: added.clientId, default: makeDefault })}\n`,
          err: "",
        };
      }
      return { status: 0, out: `Paired host ${added.name} (${added.id})\n`, err: "" };
    }
    if (sub === "use") {
      const target = args[1];
      if (!target) return { status: 2, out: "", err: "ardia host use needs a host id, name, or 'local'\n" };
      const selected = useDefaultHost(target, file);
      if (jsonFlag) return { status: 0, out: `${JSON.stringify({ defaultHost: selected })}\n`, err: "" };
      return { status: 0, out: `Default host set to ${selected}\n`, err: "" };
    }
    if (sub === "status") {
      const store = loadHostStore(file);
      const current = store.defaultHost ? findHost(store, store.defaultHost) : null;
      const summary = current
        ? { mode: "remote", hostId: current.id, name: current.name, relay: current.relay }
        : { mode: "local", hostId: null, name: "local", relay: null };
      if (jsonFlag) return { status: 0, out: `${JSON.stringify(summary)}\n`, err: "" };
      return { status: 0, out: current ? `remote: ${current.name} (${current.id}) via ${current.relay}\n` : "local\n", err: "" };
    }
    if (sub === "remove") {
      const target = args[1];
      if (!target) return { status: 2, out: "", err: "ardia host remove needs a host id or name\n" };
      const removed = removePairedHost(target, file);
      if (jsonFlag) return { status: 0, out: `${JSON.stringify({ removed: removed.id })}\n`, err: "" };
      return { status: 0, out: `Removed host ${removed.name} (${removed.id})\n`, err: "" };
    }
    return { status: 2, out: "", err: `ardia host: unknown subcommand ${sub}\n${HOST_HELP}` };
  } catch (error) {
    return { status: 1, out: "", err: `ardia host: ${error instanceof Error ? error.message : String(error)}\n` };
  }
}
