import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { providerLabel, type Provider } from "./credentials.js";
import { failBlock, renderConsent } from "./report.js";
import { loadConfig, localServer, ollamaEndpoint } from "./config.js";
import { effectiveModels, foreignModels, fullRoute, modelName, presetOf, routeModels, type Route, type WorkerModel } from "./routing.js";
import { projectRoot } from "./workspace.js";

/**
 * Consent: nothing leaves the repo until the developer opts in with `cheapag allow` (spec: Consent, A21).
 * The record is `<repo>/.cheapag/consent.json`; only the CLI writes it, no MCP tool can.
 */

export type ConsentMode = "all" | "zdr-only" | "models";
/**
 * `shareClaudeMd`: the user said yes to giving the worker their global `~/.claude/CLAUDE.md` here.
 * `route`: the models the CONSENT block listed when all or zero-retention was given; a preset or `models` change that alters it asks again.
 */
export type Consent = {
  mode: ConsentMode;
  provider: Provider["provider"];
  models?: string[];
  route?: string[];
  shareClaudeMd?: true;
  approvedAt: string;
};

const file = (root: string) => join(root, ".cheapag", "consent.json");

/** The user's own global instructions for Claude Code. */
const globalClaudeMd = () => join(homedir(), ".claude", "CLAUDE.md");

/** Whether there is a global CLAUDE.md to share: without one, allow has nothing to ask. */
export function hasGlobalClaudeMd() {
  try {
    const stats = statSync(globalClaudeMd());
    return stats.isFile() && stats.size > 0;
  } catch {
    return false;
  }
}

/**
 * The text of the user's global CLAUDE.md, or "" when it is missing or empty.
 * shortcut: no size cap on the file, add one if a huge CLAUDE.md ever hurts
 */
export function readGlobalClaudeMd() {
  try {
    return readFileSync(globalClaudeMd(), "utf8").trim();
  } catch {
    return "";
  }
}

/** The repo's consent, or undefined when there is none (a damaged record counts as none; `cheapag allow` rewrites it). */
export function readConsent(root: string): Consent | undefined {
  try {
    if (!existsSync(file(root))) return undefined;
    const c = JSON.parse(readFileSync(file(root), "utf8")) as Consent;
    const valid = ["all", "zdr-only", "models"].includes(c.mode) && typeof c.provider === "string" &&
      (c.mode !== "models" || (Array.isArray(c.models) && c.models.every((m) => typeof m === "string")));
    return valid ? c : undefined;
  } catch {
    return undefined;
  }
}

export function writeConsent(root: string, consent: Consent) {
  mkdirSync(join(root, ".cheapag"), { recursive: true });
  // an explicit model list bounds the recipients by itself; the other modes are tied to the route they were shown
  const route = consent.mode === "models" ? undefined : routeNames(fullRoute(consent.provider, configuredModels(root, consent.provider)));
  writeFileSync(file(root), JSON.stringify({ ...consent, route }, null, 2) + "\n");
}

/** Records the current route as the repo's consented one (after a model pick on OpenRouter); nothing without consent. */
export function acceptRoute(root: string) {
  const consent = readConsent(root);
  if (consent) writeConsent(root, consent);
}

/** Whether the Ollama endpoint is this machine's (nothing leaves it); a damaged entry counts as not local. */
function ollamaIsLocal() {
  try {
    return ollamaEndpoint()?.endpoint === "local";
  } catch {
    return false;
  }
}

// a local model is named with its server: pointing the same model id at another URL is another recipient
const routeNames = (r: Route) => {
  const provider = r.implement.providerID;
  const url = provider === "local" ? localServer()?.base_url : provider === "ollama" && ollamaIsLocal() ? ollamaEndpoint()?.base_url : undefined;
  return routeModels(r).map((m) => modelName(m) + (url ? `@${url}` : ""));
};

/**
 * The models config now routes to other models than the consent was shown (not judged on a damaged config, which the job's own load reports; a record from before routes were kept has none).
 * Within one provider the code goes to the same company, so a model change never asks again; OpenRouter (the model picks the upstream)
 * and a local server (a URL is a recipient) keep the route check.
 */
export function routeMoved(root: string, consent: Consent) {
  // within one provider the code goes to the same company; OpenRouter (the model picks the upstream), the custom
  // endpoint and a local Ollama (a URL is a recipient) keep the route check
  const checksRoute = consent.provider === "openrouter" || consent.provider === "local" || (consent.provider === "ollama" && ollamaIsLocal());
  if (!checksRoute) return false;
  const models = configuredModels(root, consent.provider);
  return !!models && !!consent.route && String(consent.route) !== String(routeNames(fullRoute(consent.provider, models)));
}

/** `preset=` for ping and status: the preset the effective `models` here match (the repo's config too, inside one). */
export function presetHere(provider: Provider["provider"], cwd = process.cwd()) {
  let root = cwd;
  try {
    root = projectRoot(root);
  } catch {} // outside a repo only the user's config applies
  return presetOf(provider, configuredModels(root, provider));
}

/**
 * Issue #27: a `models.*` entry naming another provider is silently ignored by `fullRoute`, so a job runs on something
 * else than the config says. Say it, and name the model the worker actually runs.
 */
export function modelWarnings(provider: Provider["provider"], root = process.cwd()): string[] {
  try {
    const models = configuredModels(root, provider) ?? {};
    const route = fullRoute(provider, models);
    return foreignModels(provider, models).map(({ role, name }) =>
      `models.${role} names ${name}, which is not a model on ${providerLabel(provider)}; it is ignored and the worker runs ${modelName(route.implement)}. Fix it in cheapag.json or run npx cheap-agent model`,
    );
  } catch {
    return []; // a damaged config is reported by the job's own load
  }
}

// OpenRouter's provider-routing preference that restricts it to Zero Data Retention endpoints (openrouter.ai/docs, provider routing)
const ZDR_OPTION = { zdr: true };

/** What is known about a model's retention: only the spec's facts (A21), never guessed. */
function retention(provider: Provider["provider"], m: WorkerModel): "zero" | "upstream" | "not stated" {
  // Ollama on this machine sends nothing; Ollama Cloud's terms are not stated here (never guessed)
  if (provider === "ollama") return ollamaIsLocal() ? "zero" : "not stated";
  if (provider === "openrouter") return "upstream"; // depends on the endpoint OpenRouter routes to
  // A21: on OpenCode Go, DeepSeek and Qwen models are zero-retention; GLM and Kimi are not listed that way
  if (provider === "opencode-go" && /^(deepseek|qwen)/.test(m.id)) return "zero";
  return "not stated";
}

/** Whether a model may run under the consent; on OpenRouter, zero-retention-only is enforced by its zdr routing instead. */
function allowed(provider: Provider["provider"], consent: Consent, m: WorkerModel) {
  if (consent.mode === "all") return true;
  if (consent.mode === "models") return consent.models!.includes(modelName(m));
  return provider === "openrouter" || retention(provider, m) === "zero";
}

/** With zero-retention-only on OpenRouter, every request also asks for ZDR endpoints. */
function withZdr(m: WorkerModel): WorkerModel {
  const options = m.options as { provider?: Record<string, unknown> } | undefined;
  return { ...m, options: { ...options, provider: { ...options?.provider, ...ZDR_OPTION } } };
}

/**
 * The repo's consent gate, for delegate and research. Call it before anything is created or booted:
 * - `block`: the CONSENT block (not approved for this provider) or a FAIL (approved, but no allowed model);
 * - `route`: the allowlisted models the job may use, every role and fallback filtered. A disallowed fallback or escalation
 *   model is dropped, not a failure; with no implement model or fallback allowed, an allowed escalation model implements;
 * - `shareClaudeMd`: whether the worker may also get the user's global CLAUDE.md.
 */
export function consentGate(
  root: string,
  provider: Provider["provider"],
): { block: string } | { route: Route; shareClaudeMd?: boolean } {
  const consent = readConsent(root);
  const configured = configuredRoute(root, provider);
  const full = fullRoute(provider, configured?.models, configured?.openrouter);
  // consent names the provider it was given for: a new login elsewhere needs a new opt-in; so does another route
  if (!consent || consent.provider !== provider || routeMoved(root, consent)) return { block: consentBlock(root, provider, full) };
  const zdr = consent.mode === "zdr-only" && provider === "openrouter";
  const pick = (ms: (WorkerModel | undefined)[]) => ms.filter((m): m is WorkerModel => !!m && allowed(provider, consent, m)).map((m) => (zdr ? withZdr(m) : m));
  const [implement, ...fallbacks] = pick([full.implement, ...full.fallbacks, full.escalation]);
  if (!implement) return { block: failBlock(`no allowed model for ${providerLabel(provider)} under this repo's consent (${describe(consent)}); ask the user to widen it with /cheapag:allow`) };
  const [escalation] = pick([full.escalation]);
  const others = (m: WorkerModel) => modelName(m) !== modelName(implement) && modelName(m) !== modelName(escalation ?? implement);
  // research with nothing of its own allowed runs on the implement chain
  const [research, ...researchFallbacks] = pick([full.research, ...full.researchFallbacks]);
  return {
    shareClaudeMd: consent.shareClaudeMd === true,
    route: {
      implement,
      // the escalation model never doubles as a fallback; it keeps its own place (and cap check) in the job
      fallbacks: fallbacks.filter(others),
      escalation: escalation && modelName(escalation) !== modelName(implement) ? escalation : undefined,
      research: research ?? implement,
      researchFallbacks: research ? researchFallbacks : fallbacks.filter(others),
      // a disallowed tier model is dropped: that tier then runs on the implement model
      medium: pick([full.medium])[0],
      hard: pick([full.hard])[0],
    },
  };
}

/** The config's effective `models` and OpenRouter options; a damaged config counts as none here, the job's own load reports it. */
function configuredRoute(root: string, provider: Provider["provider"]) {
  try {
    const config = loadConfig(root);
    return { models: effectiveModels(provider, config), openrouter: config.openrouter };
  } catch {
    return undefined;
  }
}

function configuredModels(root: string, provider: Provider["provider"]) {
  return configuredRoute(root, provider)?.models;
}

function describeMode(c: Consent) {
  if (c.mode === "all") return "all models";
  if (c.mode === "zdr-only") return "zero-retention only";
  return `models ${c.models!.join(", ")}`;
}

export const describe = (c: Consent) =>
  describeMode(c) + (c.shareClaudeMd ? ", global CLAUDE.md shared" : "");

/** Spec D5's CONSENT block: who would receive the code, their known retention, and how the user approves. */
function consentBlock(root: string, provider: Provider["provider"], full: Route) {
  const models = routeModels(full);
  // D5: the role models, then the fallbacks
  const main = routeModels({ ...full, fallbacks: [], researchFallbacks: [] }).map((m) => m.id);
  const extra = models.map((m) => m.id).filter((id) => !main.includes(id));
  const ids = main.join(", ") + (extra.length ? ` (+fallbacks ${extra.join(", ")})` : "");
  const local = provider === "local" ? localServer() : undefined;
  let ollama: ReturnType<typeof ollamaEndpoint>;
  try {
    ollama = provider === "ollama" ? ollamaEndpoint() : undefined;
  } catch {} // a damaged entry is reported by the config load, not as a consent line
  const retentionLine = provider === "openrouter"
    ? `depends on the upstream provider OpenRouter routes to; "deny data collection" is always on; --zdr-only adds OpenRouter's zero-data-retention routing (zdr)`
    : ollama
    ? ollama.endpoint === "local"
      ? "nothing leaves this machine: your own Ollama keeps what it is set up to keep"
      : "Ollama Cloud's terms (ollama.com); retention is not stated here"
    : local
    ? `up to the endpoint: your own server keeps what it is set up to keep; a gateway or vendor keeps what its terms say`
    : models.map((m) => `${m.id} = ${retention(provider, m) === "zero" ? "zero retention" : "not stated"}`).join("; ");
  const recipient = ollama
    ? ollama.endpoint === "local"
      ? `your local Ollama at ${ollama.base_url}`
      : "Ollama Cloud (ollama.com)"
    : local
    ? `custom endpoint at ${local.base_url}`
    : providerLabel(provider);
  return renderConsent({
    repo: basename(root),
    send: `code from this repo → ${recipient}: ${ids}`,
    retention: retentionLine,
    // the caller passed the root, so "this root" names it; a path here would push the line past the 200-char cap
    approve: sessionRepo(root)
      ? "ask the user to run /cheapag:allow in Claude Code, or npx cheap-agent allow in a terminal (Codex); add --zdr-only to limit it to zero-retention models, or --models a,b; never approve yourself"
      : "ask the user to run npx cheap-agent allow in a terminal in this root (/cheapag:allow approves the session's repo); add --zdr-only or --models a,b to narrow it; never approve yourself",
  });
}

/** Whether `root` is the repo the server (the session) runs in, which is the one /cheapag:allow approves. */
function sessionRepo(root: string) {
  try {
    return projectRoot(process.cwd()) === root;
  } catch {
    return false; // the session is outside any repo: only a terminal in `root` can approve it
  }
}
