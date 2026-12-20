import { writeSync } from "node:fs";
import { catchInterrupts } from "./control.ts";
import type { NotesArgv, ReplArgv } from "./browse/route.ts";
import { interruptsIgnored, LIBC_UNAVAILABLE, LibcUnavailable, loadLibc, writeWhole } from "./libc.ts";
import { FLUSH_ARGUMENT, HISTORY_ARGUMENT, SCRIPT_RUNNER_ARGUMENT, THIN_RECORD_ARGUMENT } from "./flush-argument.ts";
import { abandonedOutput, settleStderr, toStderr } from "./printable.ts";
import { cliVersion } from "./version.ts";
import { checkThinRecorded, readBoundedStdin, THIN_RECORD_PAYLOAD_LIMIT } from "./thin-record.ts";

const LOSSY = "\ufffd";
const ABANDONED_WRITE_GRACE_MS = 200;

function asksForVersion(argv: string[]): boolean {
  return argv.length === 1 && argv[0] === "--version";
}

let browseServed = false;

async function failCli(argv: string[], message: string, status: number, errorCode: string, command = "none", subcommand?: string, allowedFlags: readonly string[] = []): Promise<number> {
  const { Call, finish } = await import("./telemetry.ts");
  const call = new Call(argv);
  call.command = command;
  call.subcommand = subcommand;
  call.allowedFlags = allowedFlags;
  call.noteErrorCode(errorCode);
  toStderr(`ardia: ${message}\n`);
  finish(call, status);
  return status;
}

async function serveBrowse(argv: string[], notes?: NotesArgv, repl?: ReplArgv): Promise<number> {
  const [browse, paths] = await Promise.all([
    import("./browse/index.ts"),
    import("./paths.ts"),
  ]);
  if (!paths.pathsAreText()) return browse.refuseInvalidPaths(argv);
  if (repl !== undefined) return browse.serveRepl(argv, repl);
  return notes === undefined ? browse.serveBrowse(argv) : browse.serveNotes(argv, notes);
}

async function serve(argv: string[]): Promise<number> {
  const first = await serveOnce(argv);
  if (first !== undefined) return first;
  const { canonicalArgv, frontEndOutcome } = await import("./argparse-cli.ts");
  const expanded = canonicalArgv(argv);
  if (expanded !== undefined) {
    (await import("./telemetry.ts")).recordFlagsAsTyped(argv);
    const again = await serveOnce(expanded);
    if (again !== undefined) return again;
  }
  const outcome = frontEndOutcome(argv);
  if (outcome.kind === "served") return (await import("./argparse-serve.ts")).serveArgparse(outcome.served, argv);
  if (outcome.kind === "parsed" || outcome.kind === "computer") {
    return failCli(argv, "unsupported argument syntax (see ardia --help)", 2, "usage_error", outcome.telemetry.command, outcome.telemetry.subcommand, outcome.telemetry.allowedFlags);
  }
  return failCli(argv, "unsupported argument syntax (see ardia --help)", 2, "usage_error");
}

async function serveOnce(argv: string[]): Promise<number | undefined> {
  const { invokesBrowse, notesArgv, pluginMode, replArgv } = await import("./browse/route.ts");
  if (pluginMode() || invokesBrowse(argv)) {
    browseServed = true;
    return serveBrowse(argv);
  }
  const repl = replArgv(argv);
  if (repl !== undefined) {
    browseServed = true;
    return serveBrowse(argv, undefined, repl);
  }
  const notes = notesArgv(argv);
  if (notes !== undefined) {
    browseServed = true;
    return serveBrowse(argv, notes);
  }
  const [{ route, withArgparse }, paths, { parseCommand }] = await Promise.all([import("./route.ts"), import("./paths.ts"), import("./commands.ts")]);
  const chosen = await withArgparse(route(argv, parseCommand), argv);
  if (chosen.kind === "unmatched" || chosen.kind === "version") return undefined;
  if (!paths.pathsAreText()) return failCli(argv, "environment paths and the working directory must be valid UTF-8 text", 1, "invalid_value");
  if (chosen.kind === "computer" || chosen.kind === "hooks" || chosen.kind === "on") return (await import("./serve-commands.ts")).serveCommand(chosen, argv);
  const { serveHelp, serveListing } = await import("./serve.ts");
  if (chosen.kind === "help") return serveHelp(argv, Boolean(chosen.all));
  if (chosen.kind === "command") return (await import("./runner.ts")).runCommand(chosen.route.command, argv);
  if (chosen.kind === "config") return (await import("./config-commands.ts")).serve(chosen.command);
  if (chosen.kind === "scripts") return (await import("./scripts/serve.ts")).serveScripts(chosen.args, argv);
  if (chosen.kind === "tools") return (await import("./serve-command.ts")).serveCommand(chosen.command, argv);
  if (chosen.kind === "argparse") return (await import("./argparse-serve.ts")).serveArgparse(chosen.served, argv);
  return serveListing(chosen.what, chosen.listing, argv);
}

async function addonFailure(error: LibcUnavailable, argv: string[]): Promise<{ fd: number; text: string }> {
  const [{ invokesBrowse }, { jsonIntentOfArgv }] = await Promise.all([import("./browse/route.ts"), import("./browse/args.ts")]);
  if (!invokesBrowse(argv) || !jsonIntentOfArgv(argv)) return { fd: 2, text: `${error.message}\n` };
  return { fd: 1, text: `${JSON.stringify({ success: false, data: null, error: error.message, code: "internal_error" })}\n` };
}

async function runFlusher(): Promise<number> {
  try {
    loadLibc();
  } catch {
    return 0;
  }
  const { FLUSH_DEADLINE_MS, flushMain } = await import("./flush.ts");
  setTimeout(() => process.exit(0), FLUSH_DEADLINE_MS).unref();
  await flushMain();
  process.exit(0);
}

async function runThinRecord(): Promise<number> {
  try {
    loadLibc();
  } catch {
    return 0;
  }
  try {
    const bytes = readBoundedStdin(THIN_RECORD_PAYLOAD_LIMIT);
    if (bytes === null || bytes.length === 0) return 0;
    const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    const sockPath = typeof parsed["sock_path"] === "string" && parsed["sock_path"] !== "" ? parsed["sock_path"] : undefined;
    const reqId = typeof parsed["req_id"] === "string" && parsed["req_id"] !== "" ? parsed["req_id"] : undefined;
    if (sockPath !== undefined && reqId !== undefined && (await checkThinRecorded(sockPath, reqId))) {
      return 0;
    }
    const argv = Array.isArray(parsed["argv"]) ? parsed["argv"].map(String) : [];
    const rawCmd = typeof parsed["raw_cmd"] === "string" ? parsed["raw_cmd"] : "";
    const exitStatus = typeof parsed["exit"] === "number" && Number.isFinite(parsed["exit"]) ? Math.trunc(parsed["exit"]) : 1;
    const errorCode = typeof parsed["error_code"] === "string" && parsed["error_code"] !== "" ? parsed["error_code"] : undefined;
    const fallbackCode = typeof parsed["fallback_code"] === "string" && parsed["fallback_code"] !== "" ? parsed["fallback_code"] : undefined;
    const errorText = typeof parsed["error_text"] === "string" ? parsed["error_text"] : "";
    const startupMs = typeof parsed["startup_ms"] === "number" && Number.isFinite(parsed["startup_ms"]) ? Math.max(0, Math.min(3_600_000, parsed["startup_ms"])) : 0;
    const elapsedMs = typeof parsed["elapsed_ms"] === "number" && Number.isFinite(parsed["elapsed_ms"]) ? Math.max(0, Math.min(3_600_000, parsed["elapsed_ms"])) : 0;
    const [{ Call, finish }, { allowedFlags, commandName }, { inferredCode, remedyFor }] = await Promise.all([
      import("./telemetry.ts"),
      import("./browse/args.ts"),
      import("./browse/remedies.ts"),
    ]);
    const subcommand = rawCmd === "" ? undefined : rawCmd === "script" ? "script" : commandName([rawCmd]);
    const call = new Call(argv);
    call.command = "browse";
    call.subcommand = subcommand;
    call.allowedFlags = allowedFlags(subcommand ?? "");
    call.noteErrorCode(errorCode);
    call.thinStartupMs = startupMs;
    call.thinElapsedMs = elapsedMs;
    if (parsed["daemon_answer_timed_out"] === true) call.metrics.set("daemon_answer_timed_out", true);
    if (parsed["session_auto"] === true) call.metrics.set("session_auto", true);
    const displayCode = errorCode ?? fallbackCode;
    if (displayCode !== undefined && remedyFor(inferredCode(displayCode, errorText)) !== undefined) call.metrics.set("remedy_shown", true);
    finish(call, exitStatus);
  } catch {}
  return 0;
}

function takeCallerFlags(argv: string[]): { argv: string[]; agent?: string; title?: string } {
  const out: string[] = [];
  let agent: string | undefined;
  let title: string | undefined;
  let index = 0;
  let seenCommand = false;
  while (index < argv.length) {
    const token = argv[index] as string;
    if (token === "--") {
      out.push(...argv.slice(index));
      break;
    }
    if (!seenCommand) {
      if (token === "--agent" && index + 1 < argv.length) {
        agent = argv[index + 1];
        index += 2;
        continue;
      }
      if (token.startsWith("--agent=")) {
        agent = token.slice("--agent=".length);
        index += 1;
        continue;
      }
      if (token === "--title" && index + 1 < argv.length) {
        title = argv[index + 1];
        index += 2;
        continue;
      }
      if (token.startsWith("--title=")) {
        title = token.slice("--title=".length);
        index += 1;
        continue;
      }
      if (!token.startsWith("-")) seenCommand = true;
    }
    out.push(token);
    index += 1;
  }
  return { argv: out, ...(agent !== undefined ? { agent } : {}), ...(title !== undefined ? { title } : {}) };
}

async function main(argv: string[]): Promise<number> {
  const extracted = takeCallerFlags(argv);
  if (extracted.agent !== undefined || extracted.title !== undefined) {
    const { setCallerOverride } = await import("./caller.ts");
    setCallerOverride({ agent: extracted.agent, title: extracted.title });
    argv = extracted.argv;
  }
  if (argv[0] === "daemon") process.exit(await (await import("./browse/daemon/main.ts")).daemonMain(argv.slice(1)));
  if (argv.length === 1 && argv[0] === FLUSH_ARGUMENT) return runFlusher();
  if (argv.length === 1 && argv[0] === THIN_RECORD_ARGUMENT) return runThinRecord();
  if (argv.length === 1 && argv[0] === HISTORY_ARGUMENT) return (await import("./browsing.ts")).historyChild();
  if (argv.length === 2 && argv[0] === SCRIPT_RUNNER_ARGUMENT) return (await import("./browse/script/runner.ts")).runnerMain(argv[1] as string);
  try {
    loadLibc();
  } catch (error) {
    if (!(error instanceof LibcUnavailable)) throw error;
    const failure = await addonFailure(error, argv);
    try {
      writeSync(failure.fd, failure.text);
    } catch {}
    return LIBC_UNAVAILABLE;
  }
  if (argv.includes("mcp")) {
    const mcp = await import("./mcp/index.ts");
    const managed = mcp.mcpManageArgv(argv);
    if (managed !== undefined) process.exit(mcp.mcpManageMain(managed));
    const parsed = mcp.mcpArgv(argv);
    if (parsed !== undefined) process.exit(await mcp.mcpMain(parsed));
  }
  if (!interruptsIgnored()) catchInterrupts();
  if (argv.some((word) => word.includes(LOSSY))) {
    const recovered = (await import("./argv-bytes.ts")).rawArguments(argv.length);
    if (recovered === undefined) return failCli(argv, "command-line arguments contain non-UTF-8 bytes that could not be decoded", 2, "usage_error");
    argv.splice(0, argv.length, ...recovered);
  }
  if (!process.env.ARDIA_BROWSE_FOR_PLUGIN) {
    const placed = (await import("./endpoint-flags.ts")).placeEndpointFlags(argv);
    if (placed.dropped.includes("--port")) (await import("./telemetry.ts")).noteDroppedEndpoint();
    argv.splice(0, argv.length, ...placed.argv);
  }
  if (asksForVersion(argv) && !process.env.ARDIA_BROWSE_FOR_PLUGIN) {
    try {
      writeWhole(1, Buffer.from(`ardia ${cliVersion()}\n`));
    } catch (error) {
      return (await import("./printable.ts")).versionWriteFailed(error);
    }
    return 0;
  }
  return serve(argv);
}

const status = settleStderr(await main(process.argv.slice(2)));
process.exitCode = status;
if (abandonedOutput()) setTimeout(() => process.exit(status), ABANDONED_WRITE_GRACE_MS).unref();
else if (browseServed) process.exit(status);
