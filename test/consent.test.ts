import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, onTestFinished, test, vi } from "vitest";
import { allow } from "../src/allow.js";
import { acceptRoute, describe, type Consent } from "../src/consent.js";
import { startFakeOpencode } from "./fake-opencode.js";
import { allowRepo, callText, hermeticHome as makeHome, homeEnv, serverEntry, startServer, tempRepo, type Logins } from "./harness.js";

/** A hermetic home for running the CLI outside a server, removed after the test. */
function hermeticHome(logins?: Logins) {
  const h = makeHome(logins);
  onTestFinished(() => rmSync(h.home, { recursive: true, force: true }));
  return h;
}

const PLAN = (doneWhen = "hello exists") => `# Hello
## 1 hello
files: hello.txt
do: write hello.txt
done-when: ${doneWhen}
`;

/** Every OpenRouter default role and fallback model (src/routing.ts). */
const OPENROUTER_MODELS = ["deepseek/deepseek-v4.1-flash", "qwen/qwen3.8-flash", "z-ai/glm-5.3-flash", "qwen/qwen3.7-plus", "z-ai/glm-5.3", "moonshotai/kimi-k3"];

const FINISH = { finish: { summary: "wrote hello", risks: [], review: [], missing: [] } };

/** A repo with a plan, a fake worker and a server; `allow` opts the repo in first through the real CLI. */
async function scenario(opts: { logins?: Logins; allow?: string[]; plan?: string } = {}) {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  writeFileSync(join(repo.dir, "plan.md"), opts.plan ?? PLAN());
  const fake = await startFakeOpencode();
  onTestFinished(fake.close);
  const logins = opts.logins ?? { "opencode-go": "k" };
  const start = async (allow?: string[]) => {
    const server = await startServer({ cwd: repo.dir, env: { CHEAPAG_OPENCODE_URL: fake.url }, logins, allow });
    onTestFinished(server.close);
    return server;
  };
  const server = await start(opts.allow);
  const delegate = (client = server.client, extra: Record<string, unknown> = {}) => callText(client, "delegate", { plan: "plan.md", steps: "1", ...extra });
  return { repo, fake, server, start, delegate, logins };
}

/** Nothing was created and nothing reached OpenCode, let alone a provider. */
function expectUntouched(repo: { dir: string }, fake: { recorded: { requests: unknown[] } }) {
  expect(existsSync(join(repo.dir, ".cheapag", "jobs"))).toBe(false);
  expect(existsSync(join(repo.dir, ".cheapag", "worktrees"))).toBe(false);
  expect(fake.recorded.requests).toEqual([]);
}

const opencodeConfig = (dir: string) => JSON.parse(readFileSync(join(dir, ".cheapag", "opencode", "opencode.json"), "utf8"));

test("first delegate in an unapproved repo returns CONSENT and creates no job; after the developer allows it, the job runs", async () => {
  const { repo, fake, server, delegate, logins } = await scenario();
  const text = await delegate();
  expect(text).toBe([
    `CONSENT repo=${basename(repo.dir)}`,
    "send: code from this repo → OpenCode Go: deepseek-v4.1-flash, qwen3.8-flash, deepseek-v4-pro (+fallbacks qwen3.7-plus, glm-5.3, kimi-k3)",
    "retention: deepseek-v4.1-flash = zero retention; qwen3.8-flash = zero retention; deepseek-v4-pro = zero retention; qwen3.7-plus = zero retention; glm-5.3 = not stated; kimi-k3 = not stated",
    "approve: ask the user to run /cheapag:allow in Claude Code, or npx cheap-agent allow in a terminal (Codex); add --zdr-only to limit it to zero-retention models, or --models a,b; never approve yourself",
  ].join("\n"));
  expectUntouched(repo, fake);

  // the developer approves from a terminal while the server keeps running
  const { env } = hermeticHome(logins);
  expect(allowRepo(repo.dir, env)).toContain("code may go to OpenCode Go (all models)");
  expect(JSON.parse(readFileSync(join(repo.dir, ".cheapag", "consent.json"), "utf8"))).toMatchObject({ mode: "all", provider: "opencode-go" });
  fake.script({ edit: "hello.txt", content: "hi\n" }, { tool: "write" }, FINISH);
  expect(await delegate(server.client)).toMatch(/^OK j\w{4} step=1 /);
});

test("consent survives a server restart", async () => {
  const { fake, server, start, delegate } = await scenario({ allow: [] });
  await server.close();
  const again = await start();
  fake.script({ edit: "hello.txt", content: "hi\n" }, FINISH);
  expect(await delegate(again.client)).toMatch(/^OK /);
});

test("the MCP tools offer no way to approve: no such tool or argument, and an extra argument is ignored", async () => {
  const { repo, fake, server, delegate } = await scenario();
  const { tools } = await server.client.listTools();
  for (const tool of tools) {
    expect(tool.name).not.toMatch(/allow|consent|approv/i);
    expect(Object.keys(tool.inputSchema.properties ?? {}).join(" ")).not.toMatch(/allow|consent|approv/i);
  }
  expect(await delegate(server.client, { consent: "all", allow: true })).toMatch(/^CONSENT /);
  expectUntouched(repo, fake);
});

test("zero-retention only blocks a model whose retention is not stated: FAIL no allowed model, nothing created", async () => {
  const { repo, fake, delegate } = await scenario({ logins: { deepseek: "k" }, allow: ["--zdr-only"] });
  expect(await delegate()).toBe(
    "FAIL reason: no allowed model for DeepSeek under this repo's consent (zero-retention only); ask the user to widen it with /cheapag:allow",
  );
  expectUntouched(repo, fake);
});

test("a consent given for one provider asks again after switching to another", async () => {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  allowRepo(repo.dir, hermeticHome({ "opencode-go": "k" }).env);
  writeFileSync(join(repo.dir, "plan.md"), PLAN());
  const fake = await startFakeOpencode();
  onTestFinished(fake.close);
  const server = await startServer({ cwd: repo.dir, env: { CHEAPAG_OPENCODE_URL: fake.url }, logins: { openrouter: "k" } });
  onTestFinished(server.close);
  const text = await callText(server.client, "delegate", { plan: "plan.md", steps: "1" });
  expect(text).toMatch(/^CONSENT /);
  expect(text).toContain("send: code from this repo → OpenRouter: deepseek/deepseek-v4.1-flash, qwen/qwen3.8-flash, z-ai/glm-5.3-flash (+fallbacks qwen/qwen3.7-plus, z-ai/glm-5.3, moonshotai/kimi-k3)\n");
  expect(text).toContain(`retention: depends on the upstream provider OpenRouter routes to; "deny data collection" is always on;`);
});

test("on one provider a model change after consent never asks again: the job runs on the new model", async () => {
  const { repo, fake, server, delegate } = await scenario({ allow: [] });
  // the developer re-runs login from a script on the server's own user config
  execFileSync(process.execPath, [serverEntry, "login", "--preset", "strongest"], { env: homeEnv(server.home), stdio: "pipe" });
  fake.script({ edit: "hello.txt", content: "hi\n" }, FINISH);
  expect(await delegate()).toMatch(/^OK /);
  expect(fake.recorded.sessions[0].model).toEqual({ providerID: "opencode-go", id: "glm-5.3" });
  expect(readFileSync(join(repo.dir, "hello.txt"), "utf8")).toBe("hi\n");
});

test("on OpenRouter a model change after consent asks again until acceptRoute records it", async () => {
  const { repo, fake, server, delegate } = await scenario({ logins: { openrouter: "k" }, allow: [] });
  const config = join(server.home, "config", "cheapag", "config.json");
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, JSON.stringify({ models: { implement: "openrouter/z-ai/glm-5.3" } }));
  expect(await delegate()).toMatch(/^CONSENT /);
  expectUntouched(repo, fake);
  vi.stubEnv("XDG_CONFIG_HOME", join(server.home, "config"));
  onTestFinished(() => void vi.unstubAllEnvs());
  acceptRoute(repo.dir);
  fake.script({ edit: "hello.txt", content: "hi\n" }, FINISH);
  expect(await delegate()).toMatch(/^OK /);
  expect(fake.recorded.sessions[0].model).toEqual({ providerID: "openrouter", id: "z-ai/glm-5.3" });
});

test("OpenRouter zero-retention only adds its zdr routing preference to every model, on top of deny data collection", async () => {
  const { repo, fake, server, delegate } = await scenario({ logins: { openrouter: "k" }, allow: ["--zdr-only"] });
  // ping boots OpenCode on the default config first; the job must still get the zdr one
  expect(await callText(server.client, "ping")).toMatch(/^OK /);
  expect(opencodeConfig(repo.dir).provider.openrouter.models["deepseek/deepseek-v4.1-flash"].options.provider.zdr).toBeUndefined();
  fake.script({ edit: "hello.txt", content: "hi\n" }, FINISH);
  expect(await delegate()).toMatch(/^OK /);
  const zdr = { options: { provider: { data_collection: "deny", sort: "throughput", zdr: true } } };
  expect(opencodeConfig(repo.dir).provider).toEqual({ openrouter: { models: Object.fromEntries(OPENROUTER_MODELS.map((id) => [id, zdr])) } });
});

test("an explicit list without the escalation model: verify failures skip escalation instead of using it", async () => {
  const { fake, delegate } = await scenario({ allow: ["--models", "opencode-go/deepseek-v4.1-flash"], plan: PLAN("`test -f never-there`") });
  fake.script(FINISH);
  const text = await delegate();
  expect(text).toMatch(/^FAIL j\w{4} step=1 .* fix=2\n/);
  expect(text).toContain("\n  - esc: skipped, the escalation model is not allowed by this repo's consent\n");
  expect(fake.recorded.prompts.every((p) => p.model?.modelID !== "deepseek-v4-pro")).toBe(true);
});

test("an explicit list with only the escalation model runs the job on it, title generation included", async () => {
  const { repo, fake, delegate } = await scenario({ allow: ["--models", "opencode-go/deepseek-v4-pro"] });
  fake.script({ edit: "hello.txt", content: "hi\n" }, FINISH);
  expect(await delegate()).toMatch(/^OK /);
  expect(fake.recorded.sessions[0].model).toEqual({ providerID: "opencode-go", id: "deepseek-v4-pro" });
  expect(opencodeConfig(repo.dir).small_model).toBe("opencode-go/deepseek-v4-pro");
});

test("cheapag allow rejects unknown arguments and needs a login and a git repo", () => {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  const { env, home } = hermeticHome({ "opencode-go": "k" });
  const fails = (cwd: string, e: Record<string, string>, args: string[]) => {
    try {
      allowRepo(cwd, e, args);
    } catch (err) {
      return (err as { stdout: Buffer }).stdout.toString();
    }
    throw new Error("allow succeeded");
  };
  expect(fails(repo.dir, env, ["--everything"])).toContain("usage: cheapag allow [--zdr-only | --models <provider/model,…>]");
  expect(fails(repo.dir, hermeticHome().env, [])).toContain("no worker provider; run npx cheap-agent login first");
  mkdirSync(join(home, "not-a-repo"));
  expect(fails(join(home, "not-a-repo"), env, [])).toContain("is not inside a git repository");
  expect(existsSync(join(repo.dir, ".cheapag", "consent.json"))).toBe(false);
});

test("cheapag allow adds .cheapag/ to .git/info/exclude once, not again on a second run", () => {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  const exclude = join(repo.dir, ".git", "info", "exclude");
  writeFileSync(exclude, ""); // undo the harness's ignore rule
  const { env } = hermeticHome({ "opencode-go": "k" });
  expect(allowRepo(repo.dir, env)).toContain(".cheapag/ added to .git/info/exclude");
  allowRepo(repo.dir, env);
  expect(readFileSync(exclude, "utf8").split("\n").filter((l) => l === ".cheapag/")).toHaveLength(1);
});

const USAGE = "✗ usage: cheapag allow [--zdr-only | --models <provider/model,…>] " +
  "[--share-claude-md | --no-share-claude-md]\n";
const SHARED = "✓ your global ~/.claude/CLAUDE.md goes to the worker too (this repo only)";
const NOT_SHARED = "  your global ~/.claude/CLAUDE.md is not sent";
const UNASKED = "? your global ~/.claude/CLAUDE.md is not sent; " +
  "allow --share-claude-md lets the worker read it for this repo";
const FLASH = "opencode-go/deepseek-v4.1-flash";

/** A repo and a home whose global CLAUDE.md holds `claudeMd` (undefined: no file). */
function shareScenario(claudeMd?: string) {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  const { home, env } = hermeticHome({ "opencode-go": "k" });
  if (claudeMd !== undefined) {
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "CLAUDE.md"), claudeMd);
  }
  const userEnv: Record<string, string> = { ...env, HOME: home, USERPROFILE: home };
  const record = (): Consent =>
    JSON.parse(readFileSync(join(repo.dir, ".cheapag", "consent.json"), "utf8"));
  const run = (...args: string[]) => allowRepo(repo.dir, userEnv, args).split("\n");
  return { repo, userEnv, record, run };
}

test.each([
  [["--share-claude-md"], "all models", { mode: "all" }],
  [["--share-claude-md", "--zdr-only"], "zero-retention only", { mode: "zdr-only" }],
  [["--zdr-only", "--share-claude-md"], "zero-retention only", { mode: "zdr-only" }],
  [["--models", FLASH, "--share-claude-md"], `models ${FLASH}`, { mode: "models", models: [FLASH] }],
  [["--share-claude-md", "--models", FLASH], `models ${FLASH}`, { mode: "models", models: [FLASH] }],
])("allow %j records and prints that the global CLAUDE.md is shared", (args, mode, expected) => {
  const { repo, record, run } = shareScenario("# Mine\n");
  const lines = run(...args);
  expect(lines[0]).toBe(
    `✓ ${repo.dir}: code may go to OpenCode Go (${mode}, global CLAUDE.md shared)`,
  );
  expect(lines[1]).toBe(SHARED);
  expect(record()).toMatchObject({ ...expected, shareClaudeMd: true });
});

test("a later no, or a run that could not ask, turns sharing off again", () => {
  const { record, run } = shareScenario("# Mine\n");
  run("--share-claude-md");
  expect(run("--no-share-claude-md", "--zdr-only")[1]).toBe(NOT_SHARED);
  expect(record()).not.toHaveProperty("shareClaudeMd");
  run("--share-claude-md");
  expect(run()[1]).toBe(UNASKED);
  expect(record()).not.toHaveProperty("shareClaudeMd");
});

test.each([["no", undefined], ["an empty", ""]])(
  "with %s global CLAUDE.md, allow prints and records nothing about it",
  (_, claudeMd) => {
    const { record, run } = shareScenario(claudeMd);
    for (const args of [[], ["--share-claude-md"], ["--no-share-claude-md"]]) {
      expect(run(...args).join("\n")).not.toContain("CLAUDE.md");
      expect(record()).not.toHaveProperty("shareClaudeMd");
    }
  },
);

test.each([
  [["--share-claude-md", "--no-share-claude-md"]],
  [["--share-claude-md", "--everything"]],
  [["--models", "--share-claude-md"]],
])("allow %j is a usage error and records nothing", (args) => {
  const { repo, userEnv } = shareScenario("# Mine\n");
  const failure = { status: 1, stdout: Buffer.from(USAGE) };
  expect(() => allowRepo(repo.dir, userEnv, args)).toThrow(expect.objectContaining(failure));
  expect(existsSync(join(repo.dir, ".cheapag", "consent.json"))).toBe(false);
});

test.each([
  ["Enter takes the default, No", "\r", "No", NOT_SHARED, undefined],
  ["down and Enter picks Yes", "\x1b[B\r", "Yes", SHARED, true],
])("in a terminal allow asks: %s", async (_, keys, label, line, shareClaudeMd) => {
  const { repo, userEnv, record } = shareScenario("# Mine\n");
  for (const [name, value] of Object.entries(userEnv)) vi.stubEnv(name, value);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(repo.dir);
  const printed: string[] = [];
  const write = vi.spyOn(process.stdout, "write").mockImplementation((text) => {
    printed.push(String(text));
    return true;
  });
  onTestFinished(() => {
    write.mockRestore();
    cwd.mockRestore();
    vi.unstubAllEnvs();
  });
  const input = Object.assign(new PassThrough(), { setRawMode: vi.fn(), isTTY: true }) as any;
  let screen = "";
  const output = { columns: 120, isTTY: true, write: (text: string) => (screen += text) } as any;
  const done = allow([], { input, output });
  setImmediate(() => input.write(keys));
  expect(await done).toBe(0);
  const question =
    "Let the worker read your global ~/.claude/CLAUDE.md too (it goes to the same provider)?";
  expect(screen).toContain(`${question}\n❯ 1) No\n  2) Yes\n`);
  expect(screen).toContain(`${question} ${label}\n`);
  expect(printed[1]).toBe(`${line}\n`);
  expect(record().shareClaudeMd).toBe(shareClaudeMd);
});

test("describe names a shared global CLAUDE.md after the mode", () => {
  const consent: Consent = { mode: "all", provider: "opencode-go", approvedAt: "" };
  expect(describe(consent)).toBe("all models");
  expect(describe({ ...consent, shareClaudeMd: true })).toBe("all models, global CLAUDE.md shared");
});
