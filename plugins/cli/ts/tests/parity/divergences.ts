import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COMMANDS, OVERVIEW } from "../../src/browse/help-text.ts";
import { renderAt as renderRootHelp } from "../../src/help.ts";
import { TAGGED_CODES } from "../../src/browse/remedies.ts";
import { SKILL_FILES } from "../../src/skill-files.ts";
import type { Body, Comparable } from "./compare.ts";
import type { Case } from "./cases.ts";
import { isObject, type Py, type PyObject } from "./pyjson.ts";
import { stripEnvelopeRemedies } from "../remedy-strip.ts";
import { codePointCount } from "../../src/util/codepoints.ts";

const FROZEN = join(import.meta.dir, "fixtures", "frozen");
const TS_ONLY_METRICS = ["remedy_shown", "did_you_mean"];
const NEW_SKILL_FILES = ["references/commands.md"];
const ERROR_TAG = /^(✗ [^\n]*(?:\n(?!✗ |  remedy: )[^\n]*)*?) \(([a-z][a-z0-9_]*)\)(?:\n  remedy: [^\n]*)?(?=\n|$)/gmu;
const REMEDY_LINE = /\n {2}remedy: ardia [^\n]*(?=\n|$)/gu;
const MARKER_HASH = /^ {2}"hash": "[0-9a-f]{64}",\n/mu;
const METRIC_TEXT = new RegExp(`(?:,\\s*"(?:${TS_ONLY_METRICS.join("|")})":\\s*(?:true|false)|"(?:${TS_ONLY_METRICS.join("|")})":\\s*(?:true|false),\\s*)`, "gu");
const SKILL_FOLDER = /(?:^|\/)(?:\.agents|\.claude|\.cursor|\.config\/opencode|\.opencode)\/skills\/ardia\/(.+)$/u;
const TELEMETRY_COPY = /^data\/Telemetry\/local\/cli-[^/]+\.jsonl$/u;

export const RULES: Record<string, string> = {
  "error-remedy":
    "the `(code)` tag the client adds at the end of a `✗` failure, the `  remedy: <command>` line after it, a `--json` failure's `\"remedy\"` key and the `remedy_shown` and `did_you_mean` telemetry flags are dropped from what the program printed and sent, since the captured outcomes predate them (src/browse/remedies.ts)",
  "skill-docs":
    "the shipped skill's generated parts changed (the command index in SKILL.md, the error code table in references/troubleshooting.md, the raw CDP part of references/automation.md, the new references/commands.md and the marker's content hash): the current text reads as the captured one (fixtures/frozen), commands.md and the marker's `hash` are dropped, and `output_chars` moves by the difference",
  "help-text": "the top-level help (fixtures/frozen/root-help.json), the browse overview, and the command help entries that changed read as the captured ones (fixtures/frozen/browse-help.json), with `output_chars` moved by the difference",
  "linux-gpui": "Linux now reads nested Chromium profiles. Check their complete captured profile outcomes with the Linux control diagnostic for invalid control files.",
  "manifest-v3": "manifest 3 is now validated rather than refused as needing a newer Ardia (src/plugin-v3.ts)",
  "stale-schema-ceiling":
    "a plugin.schema.json an older Ardia wrote can't state a manifest ceiling under 3 for a manifest of 3 or more, since this CLI checks manifest 3 itself, so a manifest 9 refusal says Ardia reads up to 3 where the capture said 1 (src/plugin-rules.ts)",
  "skills-targets":
    "skills install now accepts additional coding-agent targets (t3-code, hermes, openclaw, herdr, orca); its --target help lines and invalid-choice list read as the captured five targets (src/skills.ts)",
};

const LINUX_OFFLINE = 'ardia: Ardia isn\'t running, or "Let the ardia command control Ardia" is off in Settings.';
const MAC_OFFLINE = "ardia: Ardia isn't running, or Command Line isn't installed (Settings › Plugins).";

export function linuxProfileExpectation(kase: Case, linux: PyObject): PyObject {
  const profile = kase.expected;
  if (!profile || !["pinned", "history", "scripts uninstall"].includes(kase.command)) return linux;
  const files = new Map(kase.files);
  if (!files.has("data/Chromium/ArdiaControl.json") || files.has("data/ArdiaControl.json")) return linux;
  const offline = linux.get("stderr");
  if (linux.get("status") !== 2n || !isObject(offline) || offline.get("text") !== `${LINUX_OFFLINE}\n`) return linux;
  const stderr = profile.get("stderr");
  const message = isObject(stderr) ? stderr.get("text") : null;
  if (typeof message !== "string" || !message.startsWith(MAC_OFFLINE)) return profile;
  const expected = new Map(profile);
  expected.set("stderr", new Map([["text", LINUX_OFFLINE + message.slice(MAC_OFFLINE.length)]]));
  return expected;
}

type Swap = { now: string; then: string };

let swaps: Swap[] | undefined;

function skillDescription(text: string): string | null {
  return /^description:\s*(.+)$/mu.exec(text)?.[1] ?? null;
}

function frozenSwaps(): Swap[] {
  if (swaps !== undefined) return swaps;
  const shipped = new Map(SKILL_FILES);
  const help = JSON.parse(readFileSync(join(FROZEN, "browse-help.json"), "utf8")) as { overview: string; commands: Record<string, string> };
  const rootHelp = JSON.parse(readFileSync(join(FROZEN, "root-help.json"), "utf8")) as Record<string, string>;
  const skillNow = shipped.get("SKILL.md") as string;
  const skillThen = readFileSync(join(FROZEN, "SKILL.md"), "utf8");
  const found: Swap[] = [
    { now: skillNow, then: skillThen },
    { now: shipped.get("references/script.md") as string, then: readFileSync(join(FROZEN, "script.md"), "utf8") },
    { now: shipped.get("references/troubleshooting.md") as string, then: readFileSync(join(FROZEN, "troubleshooting.md"), "utf8") },
    { now: shipped.get("references/automation.md") as string, then: readFileSync(join(FROZEN, "automation.md"), "utf8") },
    { now: OVERVIEW, then: help.overview },
  ];
  const descNow = skillDescription(skillNow);
  const descThen = skillDescription(skillThen);
  if (descNow !== null && descThen !== null && descNow !== descThen) found.push({ now: descNow, then: descThen });
  for (const [name, then] of Object.entries(help.commands)) {
    const now = COMMANDS[name];
    if (now !== undefined && now !== then) found.push({ now, then });
  }
  for (const [width, then] of Object.entries(rootHelp)) {
    const now = renderRootHelp(Number(width));
    if (now !== undefined && now !== then) found.push({ now, then });
  }
  swaps = found.filter((swap) => swap.now !== swap.then).sort((a, b) => b.now.length - a.now.length);
  return swaps;
}

function skillFile(rel: string): string | null {
  return SKILL_FOLDER.exec(rel)?.[1] ?? null;
}

function withoutNewSkillSections(text: string): string {
  let out = text;
  for (const name of NEW_SKILL_FILES) {
    const body = new Map(SKILL_FILES).get(name);
    if (body !== undefined) out = out.replace(`\n--- ${name} ---\n\n${body}`, "");
  }
  return out;
}

function frozenMarker(text: string): string {
  let out = text.replace(MARKER_HASH, "");
  for (const name of NEW_SKILL_FILES) out = out.replace(new RegExp(`^ {4}"${name.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&")}",\\n`, "mu"), "");
  return out;
}

const V3_LEGACY_CHECK_NOW = "  title isn't a key of a manifest v3 plugin\n  id must be 1 to 64 lowercase letters, digits and dashes\n  a plugin needs main, a dock, a slot or a contribution\n";
const V3_LEGACY_CHECK_THEN = "  manifest 3 needs a newer Ardia (this one reads up to 2)\n";
const STALE_SCHEMA_CEILING_NOW = "  manifest 9 needs a newer Ardia (this one reads up to 3)\n";
const STALE_SCHEMA_CEILING_THEN = "  manifest 9 needs a newer Ardia (this one reads up to 1)\n";
const SKILLS_TARGET_HELP_80_NOW =
  "  --target TARGET  general, codex, claude-code, cursor, opencode, t3-code,\n" +
  "                   hermes, openclaw, herdr or orca; repeat for several\n" +
  "                   (default: general)";
const SKILLS_TARGET_HELP_80_THEN =
  "  --target TARGET  general, codex, claude-code, cursor or opencode; repeat for\n" +
  "                   several (default: general)";
const SKILLS_TARGET_HELP_100_NOW =
  "  --target TARGET  general, codex, claude-code, cursor, opencode, t3-code, hermes, openclaw, herdr\n" +
  "                   or orca; repeat for several (default: general)";
const SKILLS_TARGET_HELP_100_THEN =
  "  --target TARGET  general, codex, claude-code, cursor or opencode; repeat for several (default:\n" +
  "                   general)";
const SKILLS_TARGET_CHOICES_NOW = "(choose from 'claude-code', 'codex', 'cursor', 'general', 'herdr', 'hermes', 'openclaw', 'opencode', 'orca', 't3-code')";
const SKILLS_TARGET_CHOICES_THEN = "(choose from 'claude-code', 'codex', 'cursor', 'general', 'opencode')";

function swapped(text: string): string {
  let out = text.includes(V3_LEGACY_CHECK_NOW) ? text.split(V3_LEGACY_CHECK_NOW).join(V3_LEGACY_CHECK_THEN) : text;
  out = out.split(STALE_SCHEMA_CEILING_NOW).join(STALE_SCHEMA_CEILING_THEN);
  out = out.split(SKILLS_TARGET_HELP_80_NOW).join(SKILLS_TARGET_HELP_80_THEN);
  out = out.split(SKILLS_TARGET_HELP_100_NOW).join(SKILLS_TARGET_HELP_100_THEN);
  out = out.split(SKILLS_TARGET_CHOICES_NOW).join(SKILLS_TARGET_CHOICES_THEN);
  for (const swap of frozenSwaps()) if (out.includes(swap.now)) out = out.split(swap.now).join(swap.then);
  return out;
}

export function withoutRemedies(text: string): string {
  return stripEnvelopeRemedies(text)
    .replace(ERROR_TAG, (whole, message: string, code: string) => (TAGGED_CODES.has(code) ? message : whole))
    .replace(REMEDY_LINE, "");
}

export function designedText(text: string): { text: string; delta: number } {
  const plain = withoutRemedies(text);
  const out = swapped(withoutNewSkillSections(plain));
  return { text: out, delta: out === plain ? 0 : codePointCount(out) - codePointCount(plain) };
}

function textOf(body: Body): string | null {
  if (!("bytes" in body)) return null;
  const text = body.bytes.toString("utf8");
  return Buffer.from(text, "utf8").compare(body.bytes) === 0 ? text : null;
}

function designedStream(body: Body): { body: Body; delta: number } {
  const text = textOf(body);
  if (text === null) return { body, delta: 0 };
  const done = designedText(text);
  return done.text === text ? { body, delta: 0 } : { body: { bytes: Buffer.from(done.text, "utf8") }, delta: done.delta };
}

function designedFile(rel: string, body: Body): Body {
  const text = textOf(body);
  if (text === null) return body;
  const name = skillFile(rel);
  let out = text;
  if (name === ".ardia-skill") out = frozenMarker(text);
  else if (name !== null) out = swapped(text);
  else if (TELEMETRY_COPY.test(rel)) out = text.replace(METRIC_TEXT, "");
  return out === text ? body : { bytes: Buffer.from(out, "utf8") };
}

function designedEvents(events: Py, delta: number): Py {
  if (Array.isArray(events)) return events.map((item) => designedEvents(item, delta));
  if (!(events instanceof Map)) return events;
  const out = new Map<string, Py>();
  for (const [key, value] of events) {
    if (TS_ONLY_METRICS.includes(key)) continue;
    if (key === "output_chars" && typeof value === "bigint" && delta !== 0) out.set(key, value + BigInt(delta));
    else out.set(key, designedEvents(value, delta));
  }
  return out;
}

export function designed(fresh: Comparable): Comparable {
  const stdout = designedStream(fresh.stdout);
  const stderr = designedStream(fresh.stderr);
  const delta = stdout.delta + stderr.delta;
  const files = new Map<string, (string | number | Body)[]>();
  for (const [rel, parts] of fresh.files) {
    const name = skillFile(rel);
    if (name !== null && NEW_SKILL_FILES.includes(name)) continue;
    files.set(rel, parts.map((part) => (typeof part === "object" && part !== null && ("bytes" in part || "sha256" in part) ? designedFile(rel, part as Body) : part)));
  }
  return {
    ...fresh,
    stdout: stdout.body,
    stderr: stderr.body,
    telemetry: designedEvents(fresh.telemetry as Py, delta) as Comparable["telemetry"],
    queued: designedEvents(fresh.queued as Py, delta) as Comparable["queued"],
    files,
  };
}
