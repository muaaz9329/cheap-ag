import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { hermeticHome, homeEnv, tempRepo } from "./harness.js";

/** Config validation for keys that only the user config may set. */

function setup(user: object, repoConfig?: object) {
  const h = hermeticHome({});
  const file = join(h.home, "config", "cheapag", "config.json");
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(user));
  for (const [key, value] of Object.entries(homeEnv(h.home))) if (key.startsWith("XDG_")) vi.stubEnv(key, value);
  const repo = tempRepo();
  onTestFinished(() => { vi.unstubAllEnvs(); repo.cleanup(); });
  if (repoConfig) writeFileSync(join(repo.dir, "cheapag.json"), JSON.stringify(repoConfig));
  return { dir: repo.dir, file };
}

test("preset: a user config preset loads, an unknown one names the allowed values, a repo cannot set it", () => {
  expect(loadConfig(setup({ preset: "balanced" }).dir).preset).toBe("balanced");
  expect(() => loadConfig(setup({ preset: "fast" }).dir)).toThrow("preset must be one of cheapest, balanced, strongest");
  expect(() => loadConfig(setup({}, { preset: "balanced" }).dir)).toThrow(/preset can only be set in .*config\.json/);
});

test("models.variants: a map of full model names to efforts loads; a non-string effort is refused", () => {
  const variants = { "opencode-go/deepseek-v4.1-flash": "high", "opencode-go/glm-5.3": "max" };
  expect(loadConfig(setup({ models: { variants } }).dir).models.variants).toEqual(variants);
  expect(() => loadConfig(setup({ models: { variants: { "opencode-go/glm-5.3": 2 } } }).dir))
    .toThrow('models.variants must map provider/model names to an effort, e.g. {"opencode-go/deepseek-v4.1-flash": "high"}');
});

test("openrouter.quantizations loads from the user config and the repo's cheapag.json; the repo wins", () => {
  const filter = ["fp8", "bf16"];
  expect(loadConfig(setup({ openrouter: { quantizations: filter } }).dir).openrouter)
    .toEqual({ quantizations: filter });
  const dir = setup({ openrouter: { quantizations: ["fp8"] } }, { openrouter: { quantizations: ["bf16"] } }).dir;
  expect(loadConfig(dir).openrouter).toEqual({ quantizations: ["bf16"] });
});

test("openrouter: a malformed setting is refused", () => {
  const bad: [object, string][] = [
    [{ openrouter: [] }, "openrouter must be an object"],
    [{ openrouter: "fp8" }, "openrouter must be an object"],
    [{ openrouter: { sort: "throughput" } }, "openrouter only takes quantizations"],
    [{ openrouter: { quantizations: "fp8" } }, "openrouter.quantizations must be a non-empty list of quantization names"],
    [{ openrouter: { quantizations: [] } }, "openrouter.quantizations must be a non-empty list of quantization names"],
    [{ openrouter: { quantizations: [""] } }, "openrouter.quantizations must be a non-empty list of quantization names"],
    [{ openrouter: { quantizations: ["fp8", 2] } }, "openrouter.quantizations must be a non-empty list of quantization names"],
  ];
  for (const [config, message] of bad) expect(() => loadConfig(setup(config).dir)).toThrow(message);
});

test("on_blocked_command: ask is the default; deny stays; anything else is named", () => {
  expect(loadConfig(setup({}).dir).on_blocked_command).toBe("ask");
  expect(loadConfig(setup({ on_blocked_command: "deny" }).dir).on_blocked_command).toBe("deny");
  expect(() => loadConfig(setup({ on_blocked_command: "bogus" }).dir)).toThrow("on_blocked_command must be one of ask, deny");
});

test("takeover: ask is the default; sonnet and self stay; an unknown mode names all three", () => {
  expect(loadConfig(setup({}).dir).takeover).toBe("ask");
  expect(loadConfig(setup({ takeover: "sonnet" }).dir).takeover).toBe("sonnet");
  expect(loadConfig(setup({ takeover: "self" }).dir).takeover).toBe("self");
  expect(() => loadConfig(setup({ takeover: "bogus" }).dir)).toThrow("takeover must be one of sonnet, self, ask");
});
