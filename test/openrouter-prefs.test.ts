import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createOpencodeClient, type Event } from "@opencode-ai/sdk/v2";
import { expect, onTestFinished, test } from "vitest";
import { consentGate, writeConsent } from "../src/consent.js";
import { opencodeBinary, opencodeEnvironment, writeConfigDir } from "../src/opencode.js";
import { killProcessGroup, withoutPowerShellModulePath } from "../src/platform.js";
import { startFakeLlm } from "./fake-llm.js";
import { hermeticHome, slow, tempRepo } from "./harness.js";

/**
 * OpenRouter routing preferences, as the real bundled OpenCode actually sends them. The model options come from
 * Cheap Agent's own consent code; the fake model stands in for OpenRouter's API so the request body can be read.
 */
async function openRouterRequests(
  mode: "all" | "zdr-only",
  config?: { quantizations: string[] },
) {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  if (config) writeFileSync(join(repo.dir, "cheapag.json"), JSON.stringify({ openrouter: config }));
  writeConsent(repo.dir, { mode, provider: "openrouter", approvedAt: new Date().toISOString() } as Parameters<typeof writeConsent>[1]);
  const gate = consentGate(repo.dir, "openrouter");
  if (!("route" in gate)) throw new Error(gate.block);
  const model = gate.route.implement;

  const llm = await startFakeLlm();
  onTestFinished(llm.close);
  const { home, env } = hermeticHome({ openrouter: "sk-or-v1-fakefakefakefakefakefake" });
  const dir = join(home, "oc");
  writeConfigDir(dir, JSON.stringify({
    small_model: `openrouter/${model.id}`,
    provider: { openrouter: { options: { baseURL: llm.url }, models: { [model.id]: { options: model.options } } } },
  }));
  const oc = spawn(opencodeBinary(), ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    detached: true,
    env: { ...withoutPowerShellModulePath(env), OPENCODE_SERVER_PASSWORD: "t", ...opencodeEnvironment(dir, env) },
  });
  oc.stderr.resume();
  const kill = () => killProcessGroup(oc.pid, "SIGKILL");
  process.once("exit", kill);
  let client: ReturnType<typeof createOpencodeClient> | undefined;
  try {
    const url = await new Promise<string>((resolve, reject) => {
      oc.stdout.on("data", (d) => String(d).match(/(http:\/\/\S+)/) && resolve(String(d).match(/(http:\/\/\S+)/)![1]));
      oc.on("exit", (code) => reject(new Error(`opencode exited ${code}`)));
    });
    client = createOpencodeClient({ baseUrl: url, directory: repo.dir, headers: { authorization: `Basic ${Buffer.from("opencode:t").toString("base64")}` } });
    const { stream } = await client.event.subscribe({ directory: repo.dir });
    await stream.next();
    const session = (await client.session.create({ directory: repo.dir, model: { providerID: "openrouter", id: model.id } })).data!;
    await client.session.promptAsync({ sessionID: session.id, directory: repo.dir, parts: [{ type: "text", text: "hi" }] });
    for await (const raw of stream) {
      const e = raw as Event;
      if (e.type === "session.idle" && e.properties.sessionID === session.id) break;
    }
    return { requests: llm.requests };
  } finally {
    // dispose the repo's instance before the repo is removed: OpenCode holds its directory open (Windows cannot delete one)
    await client?.instance.dispose({ directory: repo.dir }).catch(() => {});
    kill(); // in the body, not a hook: this server must never outlive the test
  }
}

test.each([
  ["all", { data_collection: "deny", sort: "throughput" }],
  ["zdr-only", { data_collection: "deny", sort: "throughput", zdr: true }],
] as const)("consent %s → OpenRouter request body carries provider %j", async (mode, expected) => {
  const { requests } = await openRouterRequests(mode);
  // every request (the title one included) carries the preference, exactly
  expect(requests.length).toBeGreaterThan(0);
  for (const body of requests) expect(body.provider).toEqual(expected);
}, slow(60_000));

test("configured quantizations → OpenRouter request body carries them with zdr and data collection denied", async () => {
  const expected = { data_collection: "deny", sort: "throughput", zdr: true, quantizations: ["fp8", "bf16"] };
  const { requests } = await openRouterRequests("zdr-only", { quantizations: ["fp8", "bf16"] });
  expect(requests.length).toBeGreaterThan(0);
  for (const body of requests) expect(body.provider).toEqual(expected);
}, slow(60_000));
