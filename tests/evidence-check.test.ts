import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { bestEvidence, extractClaims, reviewEvidence } from "../src/evidence-check.ts";
import { AgentSession } from "../src/agent-loop.ts";
import { defaultConfig } from "../src/config.ts";
import { LlmClient } from "../src/llm-client.ts";
import { ConversationLogger } from "../src/logger.ts";
import { TaskLedger } from "../src/progress-ledger.ts";
import { SandboxRunner } from "../src/sandbox.ts";
import { ResourcePoolScheduler } from "../src/subagents.ts";

const TANK = [
  "void WaterThermalTankData::CalcWaterThermalTankStratified(EnergyPlusData &state)",
  "{",
  "    Real64 Eheater1 = 0.0; // energy from heater 1 over the timestep",
  "    for (auto &e : this->Node) e.Temp = e.SavedTemp;",
  "    Eheater1 += Qheater1 * dt;",
  "    this->HeaterRate1 = Eheater1 / SecInTimeStep;",
  "}",
].join("\n");

test("claims are code-level assertions; hedged sentences are excluded", () => {
  const claims = extractClaims("Eheater1 is reset to zero at the start of CalcWaterThermalTankStratified. The reported energy might be wrong for HeatPumpEnergyUse. Overall this is fine.");
  assert.deepEqual(claims, ["Eheater1 is reset to zero at the start of CalcWaterThermalTankStratified."]);
});

test("evidence for a claim is the observation sharing the most code tokens", () => {
  const ev = bestEvidence("Eheater1 is reset each call", [{ ref: "a", text: "unrelated output here" }, { ref: "b", text: TANK }]);
  assert.equal(ev?.ref, "b");
});

test("fabricated citations and unsupported claims produce a steering message", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "baton-ev-"));
  try {
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "src", "WaterThermalTanks.cc"), TANK);
    const answer = [
      "In WaterThermalTanks.cc, CalcWaterThermalTankStratified resets Eheater1 each call.",
      "HeatPumpEnergyUse in WaterHeaterHeatPump.cpp is never reset and double counts energy.",
    ].join("\n");
    const review = await reviewEvidence({ answer, workspace: root, observations: [{ ref: "events.jsonl#4", text: "src/WaterThermalTanks.cc\n" + TANK }],
      checker: async pairs => pairs.map(p => p.claim.includes("HeatPumpEnergyUse") ? 0.1 : 0.95) });
    assert.deepEqual(review.unsupportedCitations.map(c => c.text).sort(), ["HeatPumpEnergyUse", "WaterHeaterHeatPump.cpp"]);
    assert.equal(review.checker, "scored");
    assert.equal(review.weakClaims.length, 1);
    assert.match(review.steer ?? "", /WaterHeaterHeatPump\.cpp: does not exist/);
    assert.match(review.steer ?? "", /HeatPumpEnergyUse/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a grounded answer passes, and a checker outage still runs the citation check", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "baton-ev-"));
  try {
    await writeFile(path.join(root, "WaterThermalTanks.cc"), TANK);
    const obs = [{ ref: "events.jsonl#4", text: "WaterThermalTanks.cc\n" + TANK }];
    const ok = await reviewEvidence({ answer: "CalcWaterThermalTankStratified in WaterThermalTanks.cc resets Eheater1 each call.", workspace: root, observations: obs, checker: async p => p.map(() => 0.9) });
    assert.equal(ok.steer, undefined);
    const down = await reviewEvidence({ answer: "HeatPumpEnergyUse is never reset.", workspace: root, observations: obs, checker: async () => { throw new Error("offline"); } });
    assert.equal(down.checker, "unavailable");
    assert.ok(down.steer, "missing symbol still flagged");
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function run(drafts: string[]) {
  const root = await mkdtemp(path.join(tmpdir(), "baton-ev-run-"));
  try {
    const workspace = path.join(root, "ws");
    await mkdir(path.join(workspace, "src"), { recursive: true });
    await writeFile(path.join(workspace, "src", "WaterThermalTanks.cc"), TANK + "\n" + "// padding line for a substantive read\n".repeat(10));
    const goal = "Audit src/WaterThermalTanks.cc: is heater energy double-counted across calls?";
    const logger = new ConversationLogger(path.join(root, "logs"));
    const provider = { id: "stub", name: "Stub", kind: "cloud" as const, source: "account" as const, baseUrl: "", apiKey: "", model: "stub" };
    const config = { ...defaultConfig(), provider, supervisorMode: "active" as const, supervisorModelDir: undefined, requiredItemsCheck: false, claimChecker: "none" as const, maxStepsPerTurn: 10 };
    const { meta, dir } = await logger.createSession({ sessionId: "sess_ev_run", workspace, goal, model: "stub", targetContextLimit: 32768, charsPerToken: 3 });
    let reads = 0, d = 0;
    const seen: string[] = [];
    const llm = new LlmClient();
    llm.streamChat = async opts => {
      seen.push(opts.messages.map(m => m.content).join("\n"));
      if (opts.messages.at(-1)?.role !== "tool" && opts.tools?.length && reads < d + 1) { reads++; return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `r${reads}`, name: "read", arguments: { path: "src/WaterThermalTanks.cc" } }] }; }
      return { content: drafts[d++] ?? "", finishReason: "stop" };
    };
    const session = new AgentSession({ sessionId: meta.sessionId, sessionDir: dir, meta, ledger: new TaskLedger(goal), config, llm, logger, sandbox: new SandboxRunner(), scheduler: new ResourcePoolScheduler(config.totalConcurrentContextBudget), emitUi: () => {} });
    const result = await session.runTurn(goal, config, provider);
    return { result, seen, events: (await logger.resumeSession(meta.sessionId))!.events };
  } finally { await rm(root, { recursive: true, force: true }); }
}

test("Active steers a fabricated answer back to the real source, then accepts the corrected one", async () => {
  const { result, seen, events } = await run([
    "Energy is double-counted: HeatPumpEnergyUse in WaterHeaterHeatPump.cpp is never reset.",
    "Not double-counted: in WaterThermalTanks.cc, CalcWaterThermalTankStratified declares Eheater1 = 0.0 on each call.",
  ]);
  assert.equal(result.status, "done");
  assert.ok(seen.some(s => s.includes("WaterHeaterHeatPump.cpp: does not exist in the workspace")), "steer reached the model");
  assert.deepEqual(events.filter(e => e.type === "evidence_check").map(e => e.data.action), ["retry", "pass"]);
});

test("Active records the goal incomplete if the fabrication persists", async () => {
  const { result, events } = await run(["HeatPumpEnergyUse is never reset.", "HeatPumpEnergyUse is still never reset."]);
  assert.equal(result.status, "paused");
  assert.match(result.text, /^Goal incomplete/);
  assert.equal(events.filter(e => e.type === "final").at(-1)?.data.goalOutcome, "incomplete");
});
