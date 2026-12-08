import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { checkBashPolicy } from "../src/pi-tools.ts";

const workspace = "/Users/rsokolowsky/BatonLITE/Testing/energyplus-completion/active/checkout";
const sessionDir = "/Users/rsokolowsky/BatonLITE/Testing/energyplus-completion/active/logs/checkout/2026-12-08/sess_mxeal98l_inrn";

async function prompts(command: string) {
  const asked: string[] = [];
  await checkBashPolicy({ workspace, sessionDir, command, policy: "workspace-read",
    onRequestApproval: async req => { asked.push(`${req.action}:${req.target}`); return false; } }).catch(() => {});
  return asked;
}

test("recorded read-only EnergyPlus commands no longer request approval", async () => {
  const recorded = JSON.parse(await readFile(new URL("./fixtures/readonly-approval-prompts.json", import.meta.url), "utf8")) as Array<{ command: string }>;
  assert.equal(recorded.length, 16);
  for (const { command } of recorded) assert.deepEqual(await prompts(command), [], command.slice(0, 120));
});

test("writes and real outside paths still require approval", async () => {
  const cases = [
    "sed -i 's/a/b/' src/x.cc",
    "grep -n foo src/x.cc > out.txt",
    "awk '{print}' src/x.cc >> notes.txt",
    "grep -n Saved /etc/passwd",
    "awk '/x/{print}' /Users/someone/secret.txt",
    "rg -e foo /private/var/data",
    "rm -rf build",
  ];
  for (const c of cases) assert.ok((await prompts(c)).length > 0, c);
});

test("discarding stderr to /dev/null does not turn inspection into a write", async () => {
  for (const cmd of [
    'grep -rn "function_name" src/ tests/ 2>/dev/null',
    'find . -type d -name tests 2> /dev/null | head',
    'ls 2>/dev/null; git log --oneline -5 2>/dev/null',
  ]) assert.deepEqual(await prompts(cmd), [], cmd);
  for (const cmd of [
    'grep -n foo x 2> error.log',
    'grep -n foo x 2>/dev/null.log',
    'grep -n foo x 2>/dev/null > output.log',
    'grep -n foo /etc/passwd 2>/dev/null',
    'rm -f output.log 2>/dev/null',
  ]) assert.ok((await prompts(cmd)).length > 0, cmd);
});
