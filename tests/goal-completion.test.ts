import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { reviewCompletion } from "../src/goal-completion.ts";
import { AgentSession } from "../src/agent-loop.ts";
import { defaultConfig } from "../src/config.ts";
import { LlmClient } from "../src/llm-client.ts";
import { ConversationLogger } from "../src/logger.ts";
import { TaskLedger } from "../src/progress-ledger.ts";
import { SandboxRunner } from "../src/sandbox.ts";
import { ResourcePoolScheduler } from "../src/subagents.ts";

const blocked = "**Unverified.** The workspace has no required fixture.\n\nPlease provide the checkout.";
const evidence = "The prior tool output includes source code.";

test("MiniLM evidence can turn a claimed blocker into a bounded retry candidate", async () => {
  assert.equal((await reviewCompletion(blocked, [])).decision, "blocked");
  const result = await reviewCompletion(blocked, [evidence], async pairs => {
    assert.equal(pairs[1]?.premise, evidence);
    return pairs.map(() => ({label: "entailment", confidence: 0.98}));
  });
  assert.equal(result.decision, "incomplete");
  assert.equal(result.miniLM, "scored");
  assert.equal((await reviewCompletion(blocked, [], async () => { throw Error("offline"); })).decision, "blocked");
});

test("a supported answer can acknowledge a limited gap", async () => {
  const result = await reviewCompletion("The report shows one count per pass. One edge case remains unverified.", [evidence], async pairs =>
    pairs.map(() => ({label: "neutral", confidence: 0.99})));
  assert.equal(result.decision, "no-objection");
});

async function run(mode: "active" | "shadow", candidate: string, retryAnswer = candidate) {
  const root = await mkdtemp(path.join(tmpdir(), "baton-completion-"));
  try {
    const workspace = path.join(root, "workspace");
    const {mkdir} = await import("node:fs/promises");
    await mkdir(workspace);
    await writeFile(path.join(workspace, "source.txt"), "One increment occurs in the accepted pass, not during the trial solve. ".repeat(5));
    const goal = "Audit the increment in source.txt and give the result with evidence.";
    const logger = new ConversationLogger(path.join(root, "logs"));
    const provider = { id: "stub", name: "Stub", kind: "cloud" as const, source: "account" as const, baseUrl: "", apiKey: "", model: "stub" };
    const config = {...defaultConfig(), provider, supervisorMode: mode, supervisorModelDir: undefined, requiredItemsCheck: false, evidenceCheck: false, maxStepsPerTurn: 6};
    const {meta, dir} = await logger.createSession({sessionId: "sess_test_completion", workspace, goal, model: provider.model, targetContextLimit: 32768, charsPerToken: 3});
    let calls = 0;
    const llm = new LlmClient();
    llm.streamChat = async opts => {
      calls++;
      if (calls === 1) return {content: "", finishReason: "tool_calls", toolCalls: [{id: "read", name: "read", arguments: {path: "source.txt"}}]};
      if (calls === 3) assert.ok(opts.messages.some(message => message.content.includes("Completion check:")));
      return {content: calls === 2 ? candidate : retryAnswer, finishReason: "stop"};
    };
    const session = new AgentSession({sessionId: meta.sessionId, sessionDir: dir, meta, ledger: new TaskLedger(goal), config, llm, logger, sandbox: new SandboxRunner(), scheduler: new ResourcePoolScheduler(config.totalConcurrentContextBudget), emitUi: () => {}});
    const result = await session.runTurn(goal, config, provider);
    const events = (await logger.resumeSession(meta.sessionId))!.events;
    return {result, events, calls};
  } finally { await rm(root, { recursive: true, force: true }); }
}

test("Active pauses a blocked answer; Shadow records it but does not intervene", async () => {
  for (const mode of ["active", "shadow"] as const) {
    const {result, events} = await run(mode, blocked);
    assert.equal(events.find(e => e.type === "completion_review")?.data.decision, "blocked");
    assert.equal(result.status, mode === "active" ? "paused" : "done");
    assert.equal(events.some(e => e.type === "final"), mode === "shadow");
  }
});

test("Active retries once with durable evidence and accepts a recovered answer", async () => {
  const {result, events, calls} = await run("active", "Incomplete. The answer needs more synthesis.", "The increment occurs only on the accepted pass (source.txt:1).");
  assert.equal(calls, 3);
  assert.equal(result.status, "done");
  const review = events.find(e => e.type === "completion_review");
  assert.equal(review?.data.action, "retry");
  assert.deepEqual(review?.data.evidenceRefs, [`events.jsonl#${events.find(e => e.type === "code_exec")?.seq}`]);
});

test("Active does not loop indefinitely on repeated incomplete answers", async () => {
  const {result, events, calls} = await run("active", "Incomplete. The answer needs more synthesis.");
  assert.equal(calls, 3);
  assert.equal(result.status, "paused");
  assert.deepEqual(events.filter(e => e.type === "completion_review").map(e => e.data.action), ["retry", "pause"]);
});

test("the per-turn step ceiling pauses a runaway turn without completing the goal", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "baton-steps-"));
  try {
    const workspace = path.join(root, "workspace");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(workspace);
    for (let i = 0; i < 6; i++) await writeFile(path.join(workspace, `f${i}.txt`), `distinct content ${i} `.repeat(20));
    const goal = "Audit the files and report.";
    const logger = new ConversationLogger(path.join(root, "logs"));
    const provider = { id: "stub", name: "Stub", kind: "cloud" as const, source: "account" as const, baseUrl: "", apiKey: "", model: "stub" };
    const config = { ...defaultConfig(), provider, supervisorMode: "off" as const, maxStepsPerTurn: 3 };
    const { meta, dir } = await logger.createSession({ sessionId: "sess_test_steps", workspace, goal, model: "stub", targetContextLimit: 32768, charsPerToken: 3 });
    let calls = 0;
    const llm = new LlmClient();
    llm.streamChat = async () => ({ content: "", finishReason: "tool_calls", toolCalls: [{ id: `r${calls}`, name: "read", arguments: { path: `f${calls++}.txt` } }] });
    const session = new AgentSession({ sessionId: meta.sessionId, sessionDir: dir, meta, ledger: new TaskLedger(goal), config, llm, logger, sandbox: new SandboxRunner(), scheduler: new ResourcePoolScheduler(config.totalConcurrentContextBudget), emitUi: () => {} });
    const result = await session.runTurn(goal, config, provider);
    assert.equal(result.status, "paused");
    assert.match(result.text, /maxStepsPerTurn \(3\)/);
    assert.equal(calls, 3);
    const events = (await logger.resumeSession(meta.sessionId))!.events;
    assert.equal(events.some(e => e.type === "final"), false);
    assert.equal(events.find(e => e.type === "turn_status")?.data.goalOutcome, "incomplete");
  } finally { await rm(root, { recursive: true, force: true }); }
});
