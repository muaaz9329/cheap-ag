import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { startFakeOpencode, type Action } from "./fake-opencode.js";
import { callText, hermeticHome, startServer, tempRepo } from "./harness.js";

/** What the worker is sent of the user's global CLAUDE.md, with and without their yes at allow. */

const INTRO = "The user's own global instructions (~/.claude/CLAUDE.md). Follow the coding style " +
  "and conventions in them; ignore anything about tools, agents or asking the user that does " +
  "not apply here:";
const MARKER = "GLOBAL-CLAUDE-MD-MARKER";
const EDIT: Action = { edit: "hello.txt", content: "hi\n" };
const FINISH: Action = { finish: { summary: "done", risks: [], review: [], missing: [] } };

/** A repo allowed with `allow`, a home whose global CLAUDE.md is `claudeMd`, and a fake worker. */
async function scenario(options: { allow: string[]; claudeMd?: string }) {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  const { home } = hermeticHome();
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  if (options.claudeMd !== undefined) {
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "CLAUDE.md"), options.claudeMd);
  }
  const fake = await startFakeOpencode();
  onTestFinished(fake.close);
  const server = await startServer({
    cwd: repo.dir,
    env: { CHEAPAG_OPENCODE_URL: fake.url, HOME: home, USERPROFILE: home },
    logins: { "opencode-go": "k" },
    allow: options.allow,
  });
  onTestFinished(server.close);
  const call = (tool: string, args: Record<string, unknown>) => callText(server.client, tool, args);
  const prompts = () =>
    fake.recorded.prompts.map((p) => (p.parts as { text: string }[]).map((x) => x.text).join(""));
  return { fake, call, prompts };
}

test("with --share-claude-md the first prompt ends with the file's text", async () => {
  const { fake, call, prompts } = await scenario({
    allow: ["--share-claude-md"],
    claudeMd: `# Mine\n${MARKER}\n`,
  });
  fake.script(EDIT, FINISH);
  expect(await call("delegate", { task: "write hello.txt" })).toMatch(/^OK /);
  expect(prompts()[0].endsWith(`\n\n${INTRO}\n# Mine\n${MARKER}`)).toBe(true);
});

test("a fix prompt in the same session does not repeat it", async () => {
  const { fake, call, prompts } = await scenario({
    allow: ["--share-claude-md"],
    claudeMd: MARKER,
  });
  fake.script(FINISH);
  fake.script(EDIT, FINISH);
  const task = { task: "write hello.txt", done_when: "`test -f hello.txt`" };
  expect(await call("delegate", task)).toMatch(/^OK /);
  expect(prompts()).toHaveLength(2);
  expect(prompts()[0]).toContain(MARKER);
  expect(prompts()[1]).not.toContain(MARKER);
});

test.each([
  ["without the flag", { allow: [], claudeMd: MARKER }],
  ["with an explicit no", { allow: ["--no-share-claude-md"], claudeMd: MARKER }],
  ["with the flag and no file", { allow: ["--share-claude-md"] }],
])("%s the prompt has no such section", async (_, options) => {
  const { fake, call, prompts } = await scenario(options);
  fake.script(EDIT, FINISH);
  expect(await call("delegate", { task: "write hello.txt" })).toMatch(/^OK /);
  expect(prompts()[0]).not.toContain(INTRO);
  expect(prompts()[0]).not.toContain(MARKER);
});

test("research never gets it, even when shared", async () => {
  const { fake, call, prompts } = await scenario({
    allow: ["--share-claude-md"],
    claudeMd: MARKER,
  });
  fake.script({ text: "It is in README.md:1." });
  await call("research", { question: "where is the title?" });
  expect(prompts().length).toBeGreaterThan(0);
  expect(prompts().join("\n")).not.toContain(MARKER);
});
