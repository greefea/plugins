import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  addPairedHost,
  clearHostOverride,
  clientAuthHash,
  clientAuthToken,
  deriveSessionKeys,
  formatPairingUri,
  hostAuthToken,
  parsePairingUri,
  remoteControlCall,
  RemoteCryptoSession,
  resolveRemoteHost,
  serveHostCommand,
  setHostOverride,
} from "../src/remote.ts";
import { call as controlCall } from "../src/control.ts";

describe("Remote Control pairing, store, and CLI host commands", () => {
  test("pairing URI round-trip and insecure relay rejection", () => {
    const key = randomBytes(32).toString("base64url");
    const uri = formatPairingUri({ relay: "wss://relay.ardia.dev", hostId: "host-01", name: "Studio Mac", key });
    const parsed = parsePairingUri(uri);
    expect(parsed).toEqual({ relay: "wss://relay.ardia.dev", hostId: "host-01", name: "Studio Mac", key });
    expect(() =>
      formatPairingUri({ relay: "ws://example.com:8787", hostId: "host-01", name: "Bad", key }),
    ).toThrow();
    expect(() =>
      parsePairingUri("ardia-remote://v1?relay=ws://127.0.0.1:8787&host=host-01&key=short"),
    ).toThrow();
  });

  test("host subcommands manage paired hosts without leaking keys", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ardia-remote-store-"));
    const storeFile = path.join(dir, "remote-hosts.json");
    try {
      const key = randomBytes(32).toString("base64url");
      const uri = formatPairingUri({ relay: "ws://127.0.0.1:8787", hostId: "host-mac1", name: "MacBook", key });

      const added = serveHostCommand(["add", uri, "--default"], storeFile);
      expect(added.status).toBe(0);
      expect(added.out).toContain("MacBook");
      expect(added.out).not.toContain(key);

      const listed = serveHostCommand(["list", "--json"], storeFile);
      expect(listed.status).toBe(0);
      expect(listed.out).not.toContain(key);
      const parsedList = JSON.parse(listed.out) as { defaultHost: string; hosts: Array<{ id: string; default: boolean }> };
      expect(parsedList.defaultHost).toBe("host-mac1");
      expect(parsedList.hosts[0]?.default).toBe(true);

      const statusRemote = serveHostCommand(["status", "--json"], storeFile);
      expect(JSON.parse(statusRemote.out)).toMatchObject({ mode: "remote", hostId: "host-mac1", name: "MacBook" });

      setHostOverride("local");
      expect(resolveRemoteHost(storeFile)).toBeNull();
      setHostOverride("remote");
      expect(resolveRemoteHost(storeFile)?.id).toBe("host-mac1");
      clearHostOverride();

      const useLocal = serveHostCommand(["use", "local"], storeFile);
      expect(useLocal.status).toBe(0);
      expect(resolveRemoteHost(storeFile)).toBeNull();

      const removed = serveHostCommand(["remove", "MacBook"], storeFile);
      expect(removed.status).toBe(0);
      expect(JSON.parse(serveHostCommand(["list", "--json"], storeFile).out).hosts).toEqual([]);
    } finally {
      clearHostOverride();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("crypto session rejects replay, reorder, wrong direction, and tamper", () => {
    const secret = randomBytes(32);
    const cNonce = randomBytes(16);
    const hNonce = randomBytes(16);
    const keys = deriveSessionKeys(secret, "host-01", "cli-01", "ses-01", cNonce, hNonce);
    const sender = new RemoteCryptoSession("host-01", "cli-01", "ses-01", keys);
    const receiver = new RemoteCryptoSession("host-01", "cli-01", "ses-01", keys);

    const f1 = sender.seal("c2h", "hello");
    const f2 = sender.seal("c2h", "world");
    expect(receiver.open("c2h", f1.seq, f1.ct).toString("utf8")).toBe("hello");
    expect(() => receiver.open("c2h", f1.seq, f1.ct)).toThrow("replayed");
    expect(() => receiver.open("h2c", f2.seq, f2.ct)).toThrow();
    const raw = Buffer.from(f2.ct, "base64");
    raw[0] = raw[0]! ^ 0xff;
    expect(() => receiver.open("c2h", f2.seq, raw.toString("base64"))).toThrow();
    expect(receiver.open("c2h", f2.seq, f2.ct).toString("utf8")).toBe("world");
  });
});

describe("Remote Control E2E encrypted RPC over WebSocket relay", () => {
  test("executes encrypted hello and control RPC through a live relay", async () => {
    const secret = randomBytes(32);
    const hostId = "host-live1";
    const expectedHash = clientAuthHash(secret, hostId);
    const expectedHostToken = hostAuthToken(secret, hostId);
    expect(expectedHostToken.length).toBeGreaterThan(20);
    expect(clientAuthToken(secret, hostId).length).toBeGreaterThan(20);

    const seenCiphertexts: string[] = [];
    const sessions = new Map<string, { crypto: RemoteCryptoSession; greeted: boolean }>();

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === `/v1/client/${hostId}` && srv.upgrade(req)) return;
        return new Response("not found", { status: 404 });
      },
      websocket: {
        message(ws, message) {
          const msg = JSON.parse(String(message)) as Record<string, unknown>;
          if (msg["type"] === "join") {
            const tokenHash = createHash("sha256").update(String(msg["clientAuthToken"] ?? ""), "utf8").digest("hex");
            if (tokenHash !== expectedHash) {
              ws.send(JSON.stringify({ type: "error", code: "unauthorized", message: "bad token" }));
              return;
            }
            const sid = String(msg["sessionId"]);
            const cid = String(msg["clientId"]);
            const cNonce = Buffer.from(String(msg["clientNonce"]), "base64url");
            const hNonce = randomBytes(16);
            const keys = deriveSessionKeys(secret, hostId, cid, sid, cNonce, hNonce);
            sessions.set(sid, { crypto: new RemoteCryptoSession(hostId, cid, sid, keys), greeted: false });
            ws.send(JSON.stringify({ type: "ready", sessionId: sid, hostNonce: hNonce.toString("base64url") }));
            return;
          }
          if (msg["type"] === "frame") {
            const sid = String(msg["sessionId"]);
            const ct = String(msg["ct"]);
            seenCiphertexts.push(ct);
            const state = sessions.get(sid);
            if (!state) return;
            const plain = state.crypto.open("c2h", Number(msg["seq"]), ct).toString("utf8");
            const req = JSON.parse(plain) as { id: number; method: string };
            const replyObj =
              req.method === "hello"
                ? { id: req.id, result: { app: "Ardia", version: "0.3.0", protocol: 4, minClientProtocol: 4 } }
                : { id: req.id, result: [{ id: "tab-remote-1", title: "Remote Page" }] };
            const sealed = state.crypto.seal("h2c", JSON.stringify(replyObj));
            ws.send(JSON.stringify({ type: "frame", sessionId: sid, dir: "h2c", seq: sealed.seq, ct: sealed.ct }));
          }
        },
      },
    });

    const dir = mkdtempSync(path.join(os.tmpdir(), "ardia-remote-e2e-"));
    const storeFile = path.join(dir, "remote-hosts.json");
    const prevEnv = process.env["ARDIA_REMOTE_HOSTS_PATH"];
    try {
      process.env["ARDIA_REMOTE_HOSTS_PATH"] = storeFile;
      const uri = formatPairingUri({
        relay: `ws://127.0.0.1:${server.port}`,
        hostId,
        name: "Live Mac",
        key: secret.toString("base64url"),
      });
      const host = addPairedHost(uri, true, storeFile);

      const direct = await remoteControlCall(host, "tabs.list", undefined, 5);
      expect(Array.isArray(direct)).toBe(true);
      const first = (direct as Array<Map<string, unknown>>)[0]!;
      expect(first.get("id")).toBe("tab-remote-1");
      expect(first.get("title")).toBe("Remote Page");

      setHostOverride("Live Mac");
      const viaControl = await controlCall(undefined, "tabs.list", undefined, 5);
      expect(Array.isArray(viaControl)).toBe(true);
      expect(((viaControl as Array<Map<string, unknown>>)[0]!).get("id")).toBe("tab-remote-1");

      expect(seenCiphertexts.length).toBe(4);
      expect(seenCiphertexts.join("|")).not.toContain("tabs.list");
      expect(seenCiphertexts.join("|")).not.toContain("Remote Page");
    } finally {
      clearHostOverride();
      if (prevEnv === undefined) delete process.env["ARDIA_REMOTE_HOSTS_PATH"];
      else process.env["ARDIA_REMOTE_HOSTS_PATH"] = prevEnv;
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
