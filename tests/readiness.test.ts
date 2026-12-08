import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EvidenceNovelty, decideReadiness } from "../src/readiness.ts";
import { AgentSession } from "../src/agent-loop.ts";
import { defaultConfig } from "../src/config.ts";
import { LlmClient } from "../src/llm-client.ts";
import { ConversationLogger } from "../src/logger.ts";
import { TaskLedger } from "../src/progress-ledger.ts";
import { SandboxRunner } from "../src/sandbox.ts";
import { ResourcePoolScheduler } from "../src/subagents.ts";

test("novelty tracks repeated evidence lines", () => {
  const n = new EvidenceNovelty();
  const block = Array.from({ length: 5 }, (_, i) => `  ${100 + i}\tconst value_${i} = computeSomething();`).join("\n");
  assert.equal(n.observe(block), 0);
  assert.equal(n.observe(block), 1);
  assert.equal(n.recentRedundancy(2), 0.5);
  assert.equal(n.recentRedundancy(3), undefined);
});

test("readiness drafts on stalled novelty only after a compaction, and always at the reserve", () => {
  const base = { spentInputTokens: 0, workBudget: 1_000_000, synthesisReserve: 65_536 };
  assert.equal(decideReadiness({ ...base, compactions: 0, redundancy: 0.9 }).action, "continue");
  assert.deepEqual(decideReadiness({ ...base, compactions: 1, redundancy: 0.65 }), { action: "draft", reason: "novelty-stalled" });
  assert.equal(decideReadiness({ ...base, compactions: 3, redundancy: 0.4 }).action, "continue");
  assert.deepEqual(decideReadiness({ ...base, compactions: 0, spentInputTokens: 940_000 }), { action: "draft", reason: "budget-reserve" });
});

test("Active reaches the budget reserve, drafts without tools, and finishes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "baton-ready-"));
  try {
    const workspace = path.join(root, "ws");
    await mkdir(workspace);
    for (let i = 0; i < 12; i++) await writeFile(path.join(workspace, `f${i}.cc`), Array.from({ length: 40 }, (_, j) => `int symbol_${i}_${j} = compute_${j}(state);`).join("\n"));
    const goal = "Audit the sources and report whether the value is applied twice.";
    const logger = new ConversationLogger(path.join(root, "logs"));
    const provider = { id: "stub", name: "Stub", kind: "cloud" as const, source: "account" as const, baseUrl: "", apiKey: "", model: "stub" };
    const config = { ...defaultConfig(), provider, supervisorMode: "active" as const, supervisorModelDir: undefined, requiredItemsCheck: false, evidenceCheck: false, workBudgetTokens: 70_000, maxStepsPerTurn: 30 };
    const { meta, dir } = await logger.createSession({ sessionId: "sess_ready", workspace, goal, model: "stub", targetContextLimit: 32768, charsPerToken: 3 });
    const toolsSeen: number[] = [];
    let i = 0;
    const llm = new LlmClient();
    llm.streamChat = async opts => {
      toolsSeen.push(opts.tools?.length ?? 0);
      if (!opts.tools?.length) return { content: "The value is applied once (f0.cc:1). f11.cc was not checked.", finishReason: "stop", usage: { promptTokens: 2000, completionTokens: 40 } };
      const n = i++;
      return { content: "", finishReason: "tool_calls", usage: { promptTokens: 3000, completionTokens: 20 }, toolCalls: [{ id: `r${n}`, name: "read", arguments: { path: `f${n % 12}.cc` } }] };
    };
    const session = new AgentSession({ sessionId: meta.sessionId, sessionDir: dir, meta, ledger: new TaskLedger(goal), config, llm, logger, sandbox: new SandboxRunner(), scheduler: new ResourcePoolScheduler(config.totalConcurrentContextBudget), emitUi: () => {} });
    const result = await session.runTurn(goal, config, provider);
    assert.equal(result.status, "done");
    const events = (await logger.resumeSession(meta.sessionId))!.events;
    const decision = events.find(e => e.type === "readiness_decision");
    assert.equal(decision?.data.reason, "budget-reserve");
    assert.equal(toolsSeen.at(-1), 0, "the drafting call has no tools");
    assert.ok(toolsSeen.length < 30, "drafted before the step ceiling");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Shadow and off modes never force a synthesis turn", async () => {
  for (const mode of ["shadow", "off"] as const) {
    const root = await mkdtemp(path.join(tmpdir(), "baton-ready-"));
    try {
      const workspace = path.join(root, "ws");
      await mkdir(workspace);
      await writeFile(path.join(workspace, "a.cc"), Array.from({ length: 40 }, (_, j) => `int symbol_${j} = compute_${j}(state);`).join("\n"));
      const goal = "Audit a.cc and report.";
      const logger = new ConversationLogger(path.join(root, "logs"));
      const provider = { id: "stub", name: "Stub", kind: "cloud" as const, source: "account" as const, baseUrl: "", apiKey: "", model: "stub" };
      const config = { ...defaultConfig(), provider, supervisorMode: mode, supervisorModelDir: undefined, requiredItemsCheck: false, evidenceCheck: false, workBudgetTokens: 1, maxStepsPerTurn: 4 };
      const { meta, dir } = await logger.createSession({ sessionId: `sess_ready_${mode}`, workspace, goal, model: "stub", targetContextLimit: 32768, charsPerToken: 3 });
      let calls = 0;
      const llm = new LlmClient();
      llm.streamChat = async opts => { calls++; assert.ok((opts.tools?.length ?? 0) > 0); return calls < 3 ? { content: "", finishReason: "tool_calls", toolCalls: [{ id: `r${calls}`, name: "read", arguments: { path: "a.cc", offset: calls } }] } : { content: "a.cc computes each value once (a.cc:1).", finishReason: "stop" }; };
      const session = new AgentSession({ sessionId: meta.sessionId, sessionDir: dir, meta, ledger: new TaskLedger(goal), config, llm, logger, sandbox: new SandboxRunner(), scheduler: new ResourcePoolScheduler(config.totalConcurrentContextBudget), emitUi: () => {} });
      await session.runTurn(goal, config, provider);
      const events = (await logger.resumeSession(meta.sessionId))!.events;
      assert.equal(events.some(e => e.type === "readiness_decision"), false, mode);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test("Active drafts on the last step instead of pausing at the step ceiling", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "baton-ready-"));
  try {
    const workspace = path.join(root, "ws");
    await mkdir(workspace);
    for (let i = 0; i < 8; i++) await writeFile(path.join(workspace, `f${i}.cc`), Array.from({ length: 30 }, (_, j) => `int sym_${i}_${j} = compute_${j}(state);`).join("\n"));
    const goal = "Audit the sources and report whether the value is applied twice.";
    const logger = new ConversationLogger(path.join(root, "logs"));
    const provider = { id: "stub", name: "Stub", kind: "cloud" as const, source: "account" as const, baseUrl: "", apiKey: "", model: "stub" };
    const config = { ...defaultConfig(), provider, supervisorMode: "active" as const, supervisorModelDir: undefined, requiredItemsCheck: false, evidenceCheck: false, maxStepsPerTurn: 6 };
    const { meta, dir } = await logger.createSession({ sessionId: "sess_ceiling", workspace, goal, model: "stub", targetContextLimit: 32768, charsPerToken: 3 });
    let i = 0;
    const llm = new LlmClient();
    llm.streamChat = async opts => opts.tools?.length
      ? { content: "", finishReason: "tool_calls", toolCalls: [{ id: `r${i}`, name: "read", arguments: { path: `f${i++ % 8}.cc` } }] }
      : { content: "Applied once (f0.cc:1); f7.cc not reviewed.", finishReason: "stop" };
    const session = new AgentSession({ sessionId: meta.sessionId, sessionDir: dir, meta, ledger: new TaskLedger(goal), config, llm, logger, sandbox: new SandboxRunner(), scheduler: new ResourcePoolScheduler(config.totalConcurrentContextBudget), emitUi: () => {} });
    const result = await session.runTurn(goal, config, provider);
    assert.equal(result.status, "done");
    const events = (await logger.resumeSession(meta.sessionId))!.events;
    assert.equal(events.find(e => e.type === "readiness_decision")?.data.reason, "step-ceiling");
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const first of ["", "Now let me read the test files to understand existing coverage.", "tool call", "repeated preamble"]) test(`synthesis handles ${first || "empty output"} without returning to tools`, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "baton-ready-"));
  try {
    const workspace = path.join(root, "ws");
    await mkdir(workspace);
    for (let i = 0; i < 6; i++) await writeFile(path.join(workspace, `f${i}.cc`), Array.from({ length: 30 }, (_, j) => `int sym_${i}_${j} = compute_${j}(state);`).join("\n"));
    const goal = "Audit the sources and report whether the value is applied twice.";
    const logger = new ConversationLogger(path.join(root, "logs"));
    const provider = { id: "stub", name: "Stub", kind: "cloud" as const, source: "account" as const, baseUrl: "", apiKey: "", model: "stub" };
    const config = { ...defaultConfig(), provider, supervisorMode: "active" as const, supervisorModelDir: undefined, requiredItemsCheck: false, evidenceCheck: false, maxStepsPerTurn: 4 };
    const { meta, dir } = await logger.createSession({ sessionId: "sess_empty", workspace, goal, model: "stub", targetContextLimit: 32768, charsPerToken: 3 });
    let i = 0, drafts = 0;
    const llm = new LlmClient();
    llm.streamChat = async opts => {
      if (opts.tools?.length) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `r${i}`, name: "read", arguments: { path: `f${i++ % 6}.cc` } }] };
      assert.equal(opts.noThinking, true);
      assert.match(opts.messages.at(-1)?.content ?? "", /Write the final deliverable/);
      ++drafts;
      if (first === "tool call" && drafts === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "never-run", name: "read", arguments: { path: "f0.cc" } }] };
      if (first === "repeated preamble") return { content: "Let me inspect the tests.", finishReason: "stop" };
      return { content: drafts === 1 ? first : "Applied once (f0.cc:1).", finishReason: "stop" };
    };
    const session = new AgentSession({ sessionId: meta.sessionId, sessionDir: dir, meta, ledger: new TaskLedger(goal), config, llm, logger, sandbox: new SandboxRunner(), scheduler: new ResourcePoolScheduler(config.totalConcurrentContextBudget), emitUi: () => {} });
    const result = await session.runTurn(goal, config, provider);
    assert.equal(result.status, first === "repeated preamble" ? "paused" : "done");
    assert.equal(drafts, 2);
    assert.match(result.text, first === "repeated preamble" ? /Goal incomplete/ : /Applied once/);
    const events = (await logger.resumeSession(meta.sessionId))!.events;
    assert.equal(events.filter(e => e.type === "code_exec").length, 3);
    assert.equal(events.filter(e => e.type === "final").length, first === "repeated preamble" ? 0 : 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a cut-off synthesis draft is continued without tools and delivered whole", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "baton-ready-"));
  try {
    const workspace = path.join(root, "ws");
    await mkdir(workspace);
    for (let i = 0; i < 6; i++) await writeFile(path.join(workspace, `f${i}.cc`), Array.from({ length: 30 }, (_, j) => `int sym_${i}_${j} = compute_${j}(state);`).join("\n"));
    const goal = "Audit the sources and report whether the value is applied twice.";
    const logger = new ConversationLogger(path.join(root, "logs"));
    const provider = { id: "stub", name: "Stub", kind: "cloud" as const, source: "account" as const, baseUrl: "", apiKey: "", model: "stub" };
    const config = { ...defaultConfig(), provider, supervisorMode: "active" as const, supervisorModelDir: undefined, requiredItemsCheck: false, evidenceCheck: false, maxStepsPerTurn: 4 };
    const { meta, dir } = await logger.createSession({ sessionId: "sess_cutoff", workspace, goal, model: "stub", targetContextLimit: 32768, charsPerToken: 3 });
    let i = 0, drafts = 0;
    const llm = new LlmClient();
    llm.streamChat = async opts => {
      if (opts.tools?.length) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `r${i}`, name: "read", arguments: { path: `f${i++ % 6}.cc` } }] };
      return ++drafts === 1 ? { content: "Part one: applied once (f0.cc:1). ", finishReason: "length" } : { content: "Part two: f5.cc agrees.", finishReason: "stop" };
    };
    const session = new AgentSession({ sessionId: meta.sessionId, sessionDir: dir, meta, ledger: new TaskLedger(goal), config, llm, logger, sandbox: new SandboxRunner(), scheduler: new ResourcePoolScheduler(config.totalConcurrentContextBudget), emitUi: () => {} });
    const result = await session.runTurn(goal, config, provider);
    assert.equal(result.status, "done");
    assert.match(result.text, /Part one[\s\S]*Part two/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a reply cut off with only hidden reasoning is retried as a tool-free draft with thinking off", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "baton-ready-"));
  try {
    const workspace = path.join(root, "ws");
    await mkdir(workspace);
    for (let i = 0; i < 4; i++) await writeFile(path.join(workspace, `f${i}.cc`), Array.from({ length: 30 }, (_, j) => `int sym_${i}_${j} = compute_${j}(state);`).join("\n"));
    const goal = "Audit the sources and report whether the value is applied twice.";
    const logger = new ConversationLogger(path.join(root, "logs"));
    const provider = { id: "stub", name: "Stub", kind: "cloud" as const, source: "account" as const, baseUrl: "", apiKey: "", model: "stub" };
    const config = { ...defaultConfig(), provider, supervisorMode: "active" as const, supervisorModelDir: undefined, requiredItemsCheck: false, evidenceCheck: false, maxStepsPerTurn: 12 };
    const { meta, dir } = await logger.createSession({ sessionId: "sess_exhaust", workspace, goal, model: "stub", targetContextLimit: 32768, charsPerToken: 3 });
    let i = 0;
    const calls: Array<{ tools: number; noThinking: boolean }> = [];
    const llm = new LlmClient();
    llm.streamChat = async opts => {
      calls.push({ tools: opts.tools?.length ?? 0, noThinking: Boolean(opts.noThinking) });
      if (i < 3) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `r${i}`, name: "read", arguments: { path: `f${i++}.cc` } }] };
      // The model decides to answer on its own, but spends the whole reply on hidden reasoning.
      if (!opts.noThinking) return { content: "", finishReason: "length" };
      return { content: "Applied once (f0.cc:1).", finishReason: "stop" };
    };
    const session = new AgentSession({ sessionId: meta.sessionId, sessionDir: dir, meta, ledger: new TaskLedger(goal), config, llm, logger, sandbox: new SandboxRunner(), scheduler: new ResourcePoolScheduler(config.totalConcurrentContextBudget), emitUi: () => {} });
    const result = await session.runTurn(goal, config, provider);
    assert.equal(result.status, "done");
    assert.match(result.text, /Applied once/);
    assert.deepEqual(calls.at(-1), { tools: 0, noThinking: true });
    const events = (await logger.resumeSession(meta.sessionId))!.events;
    assert.ok(events.some(e => e.type === "readiness_decision" && e.data.reason === "reasoning-exhausted-retry"));
  } finally { await rm(root, { recursive: true, force: true }); }
});
