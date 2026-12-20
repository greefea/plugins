import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import { canonicalAgent, clearCallerOverride, currentCaller, callerWire, setCallerOverride } from "../src/caller.ts";
import { parseCaller, sameCaller, wire } from "../src/browse/daemon/announce.ts";
import { lifecycleLog, mcpArgv, parentAlive, startOrphanWatchdog } from "../src/mcp/index.ts";
import { McpServer } from "../src/mcp/server.ts";
import { type Daemon, type DaemonAnswer, type DaemonRequest, type ProfileSummary, READ_ONLY_TOOLS, TOOLS } from "../src/mcp/tools.ts";
import { TARGETS } from "../src/skills.ts";

class StubDaemon implements Daemon {
  readonly requests: DaemonRequest[] = [];
  profiles: ProfileSummary[] = [
    { id: "p-default", name: "Personal", default: true, containers: [{ id: "c-bank", name: "Banking" }] },
    { id: "p-work", name: "Work" },
  ];

  async run(request: DaemonRequest): Promise<DaemonAnswer> {
    this.requests.push(request);
    return { exit: 0, out: `ok:${request.argv.join(" ")}`, err: "", code: null };
  }

  async listProfiles(): Promise<ProfileSummary[]> {
    return this.profiles;
  }
}

async function rpc(server: McpServer, method: string, params?: unknown, id = 1) {
  const reply = await server.handle({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
  if (!reply) throw new Error("missing reply");
  return reply;
}

describe("MCP read-only mode, profiles, annotations, and idle reset", () => {
  test("default and read-only tools expose full MCP annotations and taskSupport forbidden", () => {
    for (const tool of [...TOOLS, ...READ_ONLY_TOOLS]) {
      expect(tool.execution).toEqual({ taskSupport: "forbidden" });
      expect(typeof tool.annotations.readOnlyHint).toBe("boolean");
      expect(typeof tool.annotations.destructiveHint).toBe("boolean");
      expect(typeof tool.annotations.idempotentHint).toBe("boolean");
      expect(typeof tool.annotations.openWorldHint).toBe("boolean");
    }
    for (const tool of READ_ONLY_TOOLS) {
      expect(tool.annotations.readOnlyHint).toBe(true);
      expect(tool.annotations.destructiveHint).toBe(false);
    }
  });

  test("mcpArgv parses --read-only, --agent, --title, and --idle-timeout", () => {
    const parsed = mcpArgv(["mcp", "--read-only", "--agent", "claude-code", "--title", "Settings QA", "--idle-timeout", "60000"]);
    expect(parsed).toBeDefined();
    if (!parsed || "error" in parsed) throw new Error("unexpected parse error");
    expect(parsed.readOnly).toBe(true);
    expect(parsed.found.value("agent")).toBe("claude-code");
    expect(parsed.found.value("title")).toBe("Settings QA");
    expect(parsed.found.value("idle_timeout")).toBe("60000");
  });

  test("read-only mode exposes only browser_profiles and browser_read and blocks mutations", async () => {
    const daemon = new StubDaemon();
    const server = new McpServer({ daemon, version: "0.12.0", readOnly: true });
    const listed = (await rpc(server, "tools/list"))["result"] as { tools: Array<{ name: string }> };
    expect(listed.tools.map((t) => t.name)).toEqual(["browser_profiles", "browser_read"]);

    const profilesReply = (await rpc(server, "tools/call", { name: "browser_profiles", arguments: {} }))["result"] as {
      content: Array<{ text: string }>;
    };
    const profilesJson = JSON.parse(profilesReply.content[0]!.text) as { profiles: ProfileSummary[] };
    expect(profilesJson.profiles).toHaveLength(2);
    expect(profilesJson.profiles[0]?.containers?.[0]?.id).toBe("c-bank");

    const okRead = (await rpc(server, "tools/call", { name: "browser_read", arguments: { command: "check-layout" } }))["result"] as {
      isError?: boolean;
    };
    expect(okRead.isError).toBeUndefined();

    const blockedClick = (await rpc(server, "tools/call", { name: "browser_read", arguments: { command: "click", args: ["@e1"] } }))["result"] as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(blockedClick.isError).toBe(true);
    expect(blockedClick.content[0]!.text).toContain("not permitted in --read-only mode");

    const blockedFlag = (await rpc(server, "tools/call", { name: "browser_read", arguments: { command: "console", args: ["--clear"] } }))["result"] as {
      isError?: boolean;
    };
    expect(blockedFlag.isError).toBe(true);

    const blockedRepl = await rpc(server, "tools/call", { name: "browser_repl", arguments: { code: "1+1" } });
    expect(blockedRepl["error"]).toBeDefined();
  });

  test("browser_repl forwards caller attribution, resets on profile switch and idle timeout", async () => {
    const daemon = new StubDaemon();
    const callers: Array<{ agent?: string | undefined; title?: string | undefined }> = [];
    let clock = 1000;
    const server = new McpServer({
      daemon,
      version: "0.12.0",
      replIdleTimeoutMs: 5000,
      now: () => clock,
      onCaller: (next) => callers.push(next),
    });

    await rpc(server, "tools/call", {
      name: "browser_repl",
      arguments: { code: "return 1;", profile: "p-default", container: "c-bank", agent: "codex", title: "Billing audit" },
    });
    expect(callers).toEqual([{ agent: "codex", title: "Billing audit" }]);
    const first = daemon.requests.find((r) => r.argv[0] === "script")!;
    expect(first.argv).not.toContain("--reset");
    expect(first.stdin).toContain('state.profile = "p-default";');
    expect(first.stdin).toContain('state.container = "c-bank";');

    clock += 1000;
    await rpc(server, "tools/call", {
      name: "browser_repl",
      arguments: { code: "return 2;", profile: "p-work" },
    });
    const second = daemon.requests.filter((r) => r.argv[0] === "script")[1]!;
    expect(second.argv).toContain("--reset");

    clock += 10_000;
    const expired = (await rpc(server, "tools/call", {
      name: "browser_repl",
      arguments: { code: "return 3;" },
    }))["result"] as { content: Array<{ text: string }> };
    const third = daemon.requests.filter((r) => r.argv[0] === "script")[2]!;
    expect(third.argv).toContain("--reset");
    expect(expired.content[0]!.text).toContain("idle REPL session expired");
  });

  test("orphan watchdog detects reparented or exited parent and formats structured lifecycle logs", async () => {
    expect(parentAlive(500, 1)).toBe(false);
    expect(parentAlive(500, 600)).toBe(false);
    expect(parentAlive(500, 500, () => false)).toBe(false);
    expect(parentAlive(500, 500, () => true)).toBe(true);

    let fired = 0;
    const stop = startOrphanWatchdog(500, 5, () => {
      fired += 1;
    }, () => false);
    await new Promise((resolve) => setTimeout(resolve, 25));
    stop();
    expect(fired).toBe(1);

    const startup = JSON.parse(lifecycleLog("startup", { readOnly: true })) as Record<string, unknown>;
    expect(startup["event"]).toBe("startup");
    expect(startup["source"]).toBe("ardia-mcp");
    expect(startup["readOnly"]).toBe(true);
    expect(typeof startup["pid"]).toBe("number");
  });
});

describe("caller attribution and broader skills targets", () => {
  test("setCallerOverride normalizes agent aliases and sanitizes title", () => {
    try {
      setCallerOverride({ agent: "claude-code", title: "  Check\u200b  layout\n" });
      const caller = currentCaller();
      expect(caller.name).toBe("Claude Code");
      expect(caller.agent).toBe("claude-code");
      expect(caller.title).toBe("Check layout");
      const wired = callerWire(caller);
      expect(wired.get("name")).toBe("Claude Code");
      expect(wired.get("agent")).toBe("claude-code");
      expect(wired.get("title")).toBe("Check layout");
      expect(canonicalAgent("t3-code")).toBe("T3 Code");
    } finally {
      clearCallerOverride();
    }
  });

  test("daemon announce parser preserves agent and title", () => {
    const a = parseCaller({ name: "Codex", agent: "codex", title: "Checkout QA" });
    const b = parseCaller({ name: "Codex", agent: "codex", title: "Other QA" });
    expect(a).toEqual({ name: "Codex", app: null, agent: "codex", title: "Checkout QA" });
    expect(sameCaller(a, b)).toBe(false);
    expect(wire(a!)).toEqual({ name: "Codex", agent: "codex", title: "Checkout QA" });
  });

  test("skills TARGETS includes t3-code, hermes, openclaw, herdr, and orca", () => {
    for (const target of ["t3-code", "hermes", "openclaw", "herdr", "orca"]) {
      expect(Object.hasOwn(TARGETS, target)).toBe(true);
    }
  });
});
