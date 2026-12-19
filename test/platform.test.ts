import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { gitBash, runCli, which, withoutPowerShellModulePath } from "../src/platform.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});
const tempDir = () => (dir = mkdtempSync(join(tmpdir(), "cheapag-which-")));

test("which finds a file on the PATH", () => {
  const d = tempDir();
  writeFileSync(join(d, "my-tool"), "");
  expect(which("my-tool", "linux", { PATH: d })).toBe(join(d, "my-tool"));
});

test("which on win32 tries PATHEXT in order", () => {
  const d = tempDir();
  writeFileSync(join(d, "tool.exe"), "");
  writeFileSync(join(d, "tool.cmd"), "");
  expect(which("tool", "win32", { PATH: d, PATHEXT: ".EXE;.CMD" })).toBe(join(d, "tool.exe"));
  expect(which("tool", "win32", { PATH: d, PATHEXT: ".CMD;.EXE" })).toBe(join(d, "tool.cmd"));
  expect(which("tool", "win32", { PATH: d })).toBe(join(d, "tool.exe")); // default PATHEXT, .EXE before .CMD
});

test("which on win32 matches extensions case-insensitively and tries the bare name last", () => {
  const d = tempDir();
  writeFileSync(join(d, "tool.CMD"), "");
  writeFileSync(join(d, "bare"), "");
  expect(which("tool", "win32", { PATH: d, PATHEXT: ".cmd" })).toBe(join(d, "tool.CMD"));
  expect(which("bare", "win32", { PATH: d, PATHEXT: ".EXE" })).toBe(join(d, "bare"));
});

test("which returns undefined when nothing matches", () => {
  const d = tempDir();
  expect(which("nope", "linux", { PATH: d })).toBeUndefined();
  expect(which("nope", "win32", { PATH: d, PATHEXT: ".EXE" })).toBeUndefined();
});

test("runCli returns undefined for a command that is not on the PATH", () => {
  expect(runCli("definitely-not-a-cheapag-test-command", [])).toBeUndefined();
});

// Git for Windows layout: git.exe in <Git>\cmd, bash.exe in <Git>\bin
const gitInstall = (withBash = true) => {
  const d = tempDir();
  const cmd = join(d, "Git", "cmd");
  const bin = join(d, "Git", "bin");
  mkdirSync(cmd, { recursive: true });
  writeFileSync(join(cmd, "git.exe"), "");
  if (withBash) {
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "bash.exe"), "");
  }
  return { dir: d, bin, path: cmd };
};

// Git for Windows' installer default layouts: <ProgramFiles>\Git and <LOCALAPPDATA>\Programs\Git
const defaultGitInstall = (variable: string, middle: string[]) => {
  const d = tempDir();
  const bin = join(d, ...middle, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "bash.exe"), "");
  return { dir: d, bin, env: { [variable]: d } };
};

test("gitBash is undefined off Windows", () => {
  expect(gitBash("darwin", { PATH: "/usr/bin" })).toBeUndefined();
});

test("gitBash derives Git for Windows' bash.exe from git on the PATH", () => {
  const { bin, path } = gitInstall();
  expect(gitBash("win32", { PATH: path })).toBe(join(bin, "bash.exe"));
});

test("gitBash prefers CLAUDE_CODE_GIT_BASH_PATH when it exists", () => {
  const { dir, bin, path } = gitInstall();
  writeFileSync(join(dir, "custom-bash.exe"), "");
  expect(gitBash("win32", { PATH: path, CLAUDE_CODE_GIT_BASH_PATH: join(dir, "custom-bash.exe") })).toBe(join(dir, "custom-bash.exe"));
  // a stale override that is not there falls back to the derived path
  expect(gitBash("win32", { PATH: path, CLAUDE_CODE_GIT_BASH_PATH: join(dir, "gone.exe") })).toBe(join(bin, "bash.exe"));
});

test("gitBash finds bash under ProgramFiles when git is not on the PATH", () => {
  const { bin, env } = defaultGitInstall("ProgramFiles", ["Git"]);
  expect(gitBash("win32", env)).toBe(join(bin, "bash.exe"));
});

test("gitBash finds bash under LOCALAPPDATA\\Programs", () => {
  const { bin, env } = defaultGitInstall("LOCALAPPDATA", ["Programs", "Git"]);
  expect(gitBash("win32", env)).toBe(join(bin, "bash.exe"));
});

test("gitBash prefers bash beside git on the PATH over the default folders", () => {
  const { dir, bin, path } = gitInstall();
  const defaultBin = join(dir, "ProgramFiles", "Git", "bin");
  mkdirSync(defaultBin, { recursive: true });
  writeFileSync(join(defaultBin, "bash.exe"), "");
  const env = { PATH: path, ProgramFiles: join(dir, "ProgramFiles") };
  expect(gitBash("win32", env)).toBe(join(bin, "bash.exe"));
});

test("gitBash falls back to a default folder when git has no bash.exe beside it", () => {
  const { dir, path } = gitInstall(false);
  const bin = join(dir, "LOCALAPPDATA", "Programs", "Git", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "bash.exe"), "");
  const env = { PATH: path, LOCALAPPDATA: join(dir, "LOCALAPPDATA") };
  expect(gitBash("win32", env)).toBe(join(bin, "bash.exe"));
});

test("gitBash is undefined when git or its bash.exe is missing", () => {
  const { path } = gitInstall(false);
  expect(gitBash("win32", { PATH: path })).toBeUndefined();
  expect(gitBash("win32", { PATH: join(tempDir(), "Git", "cmd") })).toBeUndefined();
});

test("withoutPowerShellModulePath drops PSModulePath on win32 regardless of case", () => {
  expect(withoutPowerShellModulePath({ PATH: "/bin", PSModulePath: "C:\\pwsh" }, "win32")).toEqual({ PATH: "/bin" });
  expect(withoutPowerShellModulePath({ PATH: "/bin", PSMODULEPATH: "C:\\pwsh" }, "win32")).toEqual({ PATH: "/bin" });
  const env = { PATH: "/bin", HOME: "/home" };
  expect(withoutPowerShellModulePath(env, "win32")).toEqual(env);
});

test("withoutPowerShellModulePath returns the env unchanged off Windows", () => {
  const linux = { PATH: "/bin", PSModulePath: "/pwsh" };
  expect(withoutPowerShellModulePath(linux, "linux")).toBe(linux);
  const darwin = { PATH: "/bin", PSModulePath: "/pwsh" };
  expect(withoutPowerShellModulePath(darwin, "darwin")).toBe(darwin);
});
