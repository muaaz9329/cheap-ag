import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { opencodeBinary, opencodeEnvironment, writeConfigDir } from "../src/opencode.js";
import { killProcessGroup } from "../src/platform.js";
import { openSession } from "../src/worker.js";
import { startFakeLlm } from "./fake-llm.js";
import { hermeticHome, slow, tempRepo } from "./harness.js";

/**
 * The user's global agent files (~/.claude/CLAUDE.md, ~/.claude/skills, and ~/.agents/skills, shared by Codex and
 * other agents) are private to their own tools. OpenCode reads them as instructions unless told not to; checked against the real bundled OpenCode, offline, with a
 * fake model that records what it is sent.
 */

const FLASH = "deepseek/deepseek-v4.1-flash";
const PRIVATE = "PRIVATE-GLOBAL-CLAUDE-MD-MARKER";
const SKILL = "private-skill-marker";
const AGENTS_SKILL = "agents-skill-marker";
let llm: Awaited<ReturnType<typeof startFakeLlm>>;
let opencode: { url: string; password: string; version: string };
let kill = () => {};

beforeAll(async () => {
  llm = await startFakeLlm();
  const { home, env } = hermeticHome({ openrouter: "sk-or-v1-fakefakefakefakefakefake" });
  mkdirSync(join(home, ".claude", "skills", SKILL), { recursive: true });
  writeFileSync(join(home, ".claude", "CLAUDE.md"), `# Global\n${PRIVATE}\n`);
  writeFileSync(join(home, ".claude", "skills", SKILL, "SKILL.md"), `---\nname: ${SKILL}\ndescription: ${SKILL} description\n---\n${SKILL}\n`);
  mkdirSync(join(home, ".agents", "skills", AGENTS_SKILL), { recursive: true });
  writeFileSync(join(home, ".agents", "skills", AGENTS_SKILL, "SKILL.md"), `---\nname: ${AGENTS_SKILL}\ndescription: ${AGENTS_SKILL} description\n---\n${AGENTS_SKILL}\n`);
  const config = join(home, "oc");
  writeConfigDir(config, JSON.stringify({
    small_model: `openrouter/${FLASH}`,
    provider: { openrouter: { options: { baseURL: llm.url }, models: { [FLASH]: {} } } },
  }));
  // HOME points at the hermetic home, so the planted files stand in for the user's own
  const userEnv = { ...env, HOME: home, USERPROFILE: home };
  const oc = spawn(opencodeBinary(), ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    detached: true,
    env: { ...userEnv, OPENCODE_SERVER_PASSWORD: "t", ...opencodeEnvironment(config, userEnv, home) },
  });
  oc.stderr.resume();
  kill = () => killProcessGroup(oc.pid, "SIGKILL");
  process.once("exit", kill);
  const url = await new Promise<string>((resolve, reject) => {
    oc.stdout.on("data", (d) => String(d).match(/(http:\/\/\S+)/) && resolve(String(d).match(/(http:\/\/\S+)/)![1]));
    oc.on("exit", (code) => reject(new Error(`opencode exited ${code}`)));
  });
  opencode = { url, password: "t", version: "" };
}, slow(60_000));

afterAll(async () => {
  kill();
  await llm?.close();
});

test("a worker session sends none of the user's global agent files to the provider", async () => {
  const repo = tempRepo();
  try {
    llm.script({ text: "Done." });
    const session = await openSession({ opencode, directory: repo.dir, model: { providerID: "openrouter", id: FLASH }, onEvent: () => {} });
    await session.run("do step 1");
    const request = llm.requests.filter((r) => r.tools?.length).at(-1);
    const system = request.messages.filter((m: any) => m.role === "system").map((m: any) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
    expect(system).not.toContain(PRIVATE);
    expect(system).not.toContain(SKILL);
    expect(system).not.toContain(AGENTS_SKILL);
  } finally {
    repo.cleanup();
  }
}, slow(60_000));
