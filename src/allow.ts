import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { consentGate, describe, hasGlobalClaudeMd, writeConsent, type Consent } from "./consent.js";
import { detectProvider, LOGIN_COMMAND, providerLabel, redact } from "./credentials.js";
import { select } from "./prompt.js";
import { modelName, routeModels } from "./routing.js";
import { projectRoot } from "./workspace.js";

const USAGE = "usage: cheapag allow [--zdr-only | --models <provider/model,…>] " +
  "[--share-claude-md | --no-share-claude-md]";

const SHARE_FLAG = "--share-claude-md";
const NO_SHARE_FLAG = "--no-share-claude-md";
const SHARE_QUESTION =
  "Let the worker read your global ~/.claude/CLAUDE.md too (it goes to the same provider)?";

/** The user's answer on sharing their global CLAUDE.md; "unasked" when nobody could be asked. */
type ShareAnswer = "yes" | "no" | "unasked";

const SHARE_LINES: Record<ShareAnswer, string> = {
  yes: "✓ your global ~/.claude/CLAUDE.md goes to the worker too (this repo only)",
  no: "  your global ~/.claude/CLAUDE.md is not sent",
  // the plugin's allow skill looks for this line to ask the user itself
  unasked: "? your global ~/.claude/CLAUDE.md is not sent; " +
    "allow --share-claude-md lets the worker read it for this repo",
};

type Terminal = NonNullable<Parameters<typeof select>[3]>;

/** The answer from the flags, else from the user in a terminal; undefined with no file to share. */
async function shareAnswer(flags: string[], io: Terminal): Promise<ShareAnswer | undefined> {
  if (!hasGlobalClaudeMd()) return undefined;
  if (flags.length) return flags.includes(SHARE_FLAG) ? "yes" : "no";
  const inTerminal = (io.input ?? process.stdin).isTTY && (io.output ?? process.stdout).isTTY;
  if (!inTerminal) return "unasked";
  const picked = await select(SHARE_QUESTION, [{ label: "No" }, { label: "Yes" }], 0, io);
  return picked === 1 ? "yes" : "no";
}

/**
 * `cheapag allow`: the developer's opt-in for the current repo (spec: Consent). It asks only in a
 * terminal, so the plugin's user-only `/cheapag:allow` can wrap it. No MCP tool calls this. Modes: all models (no flag), zero-retention only,
 * or an explicit model list. The consent is for the provider logged in now; a later switch asks again.
 * `io` is for tests, which answer the question with a fake terminal.
 */
export async function allow(allArgs: string[], io: Terminal = {}): Promise<number> {
  const out = (line: string) => process.stdout.write(redact(line) + "\n");
  const isShareFlag = (arg: string) => arg === SHARE_FLAG || arg === NO_SHARE_FLAG;
  const shareFlags = allArgs.filter(isShareFlag);
  const args = allArgs.filter((arg) => !isShareFlag(arg));
  let consent: Omit<Consent, "provider" | "approvedAt">;
  if (new Set(shareFlags).size > 1) {
    out(`✗ ${USAGE}`);
    return 1;
  }
  if (!args.length) consent = { mode: "all" };
  else if (args.length === 1 && args[0] === "--zdr-only") consent = { mode: "zdr-only" };
  else if (args.length === 2 && args[0] === "--models" && args[1].split(",").some((m) => m.trim())) {
    consent = { mode: "models", models: args[1].split(",").map((m) => m.trim()).filter(Boolean) };
  } else {
    out(`✗ ${USAGE}`);
    return 1;
  }
  const provider = detectProvider();
  if (!provider) {
    out(`✗ no worker provider; run ${LOGIN_COMMAND} first`);
    return 1;
  }
  let root: string;
  try {
    root = projectRoot(process.cwd());
  } catch (err) {
    out(`✗ ${(err as Error).message}`);
    return 1;
  }
  const share = await shareAnswer(shareFlags, io);
  const record: Consent = {
    ...consent,
    ...(share === "yes" && { shareClaudeMd: true }),
    provider: provider.provider,
    approvedAt: new Date().toISOString(),
  };
  writeConsent(root, record);
  out(`✓ ${root}: code may go to ${providerLabel(provider.provider)} (${describe(record)})`);
  if (share) out(SHARE_LINES[share]);
  // the same gate delegate uses, so what this prints is what jobs will run
  const gate = consentGate(root, provider.provider);
  if ("block" in gate) out(`! ${gate.block}`);
  else out(`  models: ${routeModels(gate.route).map(modelName).join(", ")}`);
  // .cheapag/ state is local: keep it out of `git status` without touching the repo's tracked .gitignore
  if (spawnSync("git", ["check-ignore", "-q", ".cheapag"], { cwd: root, stdio: "pipe" }).status !== 0) {
    mkdirSync(join(root, ".git", "info"), { recursive: true });
    appendFileSync(join(root, ".git", "info", "exclude"), ".cheapag/\n");
    out("✓ .cheapag/ added to .git/info/exclude (local, never committed)");
  }
  return 0;
}
