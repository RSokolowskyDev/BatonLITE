import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseItems, parseVerdicts } from "../src/required-items.ts";
import { AgentSession } from "../src/agent-loop.ts";
import { defaultConfig } from "../src/config.ts";
import { LlmClient } from "../src/llm-client.ts";
import { ConversationLogger } from "../src/logger.ts";
import { TaskLedger } from "../src/progress-ledger.ts";
import { SandboxRunner } from "../src/sandbox.ts";
import { ResourcePoolScheduler } from "../src/subagents.ts";
import type { StreamOptions } from "../src/llm-client.ts";

test("item parsing rejects malformed or oversized lists", () => {
  assert.deepEqual(parseItems('{"items":["Does A change?","Does B change?"]}'), [{ id: "1", question: "Does A change?" }, { id: "2", question: "Does B change?" }]);
  assert.equal(parseItems('{"items":[]}'), undefined);
  assert.equal(parseItems("not json"), undefined);
  const items = [{ id: "1", question: "A?" }, { id: "2", question: "B?" }];
  assert.equal(parseVerdicts('{"results":[{"id":"1","status":"answered"}]}', items), undefined, "every item needs a verdict");
});

const ITEMS = '{"items":["Does the first solve change the starting tank state?","Does the first solve change the reported energy?"]}';
const isExtract = (o: StreamOptions) => o.messages[0]?.content.startsWith("List only the questions");
const isCheck = (o: StreamOptions) => o.messages[0]?.content.startsWith("For each required item");

async function run(drafts: string[], verdicts: string[], request?: string) {
  const root = await mkdtemp(path.join(tmpdir(), "baton-items-"));
  try {
    const workspace = path.join(root, "ws");
    await mkdir(workspace);
    await writeFile(path.join(workspace, "tank.cc"), Array.from({ length: 40 }, (_, j) => `double Eheater_${j} = 0.0; // local, reset each call`).join("\n"));
    const goal = request ?? "Audit tank.cc. Does the first solve change the starting tank state? Does the first solve change the reported energy?";
    const logger = new ConversationLogger(path.join(root, "logs"));
    const provider = { id: "stub", name: "Stub", kind: "cloud" as const, source: "account" as const, baseUrl: "", apiKey: "", model: "stub" };
    const config = { ...defaultConfig(), provider, supervisorMode: "active" as const, supervisorModelDir: undefined, evidenceCheck: false, maxStepsPerTurn: 10 };
    const { meta, dir } = await logger.createSession({ sessionId: "sess_items", workspace, goal, model: "stub", targetContextLimit: 32768, charsPerToken: 3 });
    let reads = 0, d = 0, v = 0;
    const guides: string[] = [];
    const llm = new LlmClient();
    llm.streamChat = async opts => {
      if (isExtract(opts)) return { content: ITEMS, finishReason: "stop" };
      if (isCheck(opts)) return { content: verdicts[v++]!, finishReason: "stop" };
      guides.push(opts.messages.map(m => m.content).join("\n"));
      // Read once, then answer; after a gap retry, read again, then answer.
      const lastIsTool = opts.messages.at(-1)?.role === "tool";
      if (!lastIsTool && opts.tools?.length) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `r${reads}`, name: "read", arguments: { path: "tank.cc", offset: 1 + reads++ } }] };
      return { content: drafts[d++] ?? "", finishReason: "stop" };
    };
    const session = new AgentSession({ sessionId: meta.sessionId, sessionDir: dir, meta, ledger: new TaskLedger(goal), config, llm, logger, sandbox: new SandboxRunner(), scheduler: new ResourcePoolScheduler(config.totalConcurrentContextBudget), emitUi: () => {} });
    const result = await session.runTurn(goal, config, provider);
    return { result, events: (await logger.resumeSession(meta.sessionId))!.events, guides, drafts: d };
  } finally { await rm(root, { recursive: true, force: true }); }
}

const open2 = '{"results":[{"id":"1","status":"answered"},{"id":"2","status":"unverified","gap":"Whether Eheater accumulators reset between calls"}]}';
const both = '{"results":[{"id":"1","status":"answered"},{"id":"2","status":"answered"}]}';

test("the Nemotron failure: an unverified required item sends the model back, and a settled answer completes", async () => {
  const { result, events, guides, drafts } = await run(
    ["State is restored each call (tank.cc:1). Reported energy: unverified.", "State is restored (tank.cc:1). Energy is not double-counted: Eheater is local and reset each call (tank.cc:1)."],
    [open2, both]);
  assert.equal(result.status, "done");
  assert.equal(drafts, 2);
  assert.ok(guides.every(g => g.includes("Required items")), "checklist present in every main call");
  assert.ok(guides.some(g => g.includes("Whether Eheater accumulators reset between calls")), "the named gap reached the model");
  assert.deepEqual(events.filter(e => e.type === "items_check").map(e => e.data.action), ["retry", "complete"]);
});

test("a still-unsettled item after the one retry is recorded as incomplete, not done", async () => {
  const { result, events } = await run(["Energy: unverified.", "Energy: still unverified."], [open2, open2]);
  assert.equal(result.status, "paused");
  assert.match(result.text, /^Goal incomplete: 1 required item/);
  assert.equal(events.filter(e => e.type === "final").at(-1)?.data.goalOutcome, "incomplete");
});

test("an unreadable verdict does not block delivery", async () => {
  const { result, events } = await run(["Both settled (tank.cc:1)."], ["not json"]);
  assert.equal(result.status, "done");
  assert.equal(events.find(e => e.type === "items_check")?.data.action, "unchecked");
});

test("a requested comparison survives while operational constraints do not", () => {
  const question = "Could the contribution be counted twice?";
  const comparison = "Compare the first and subsequent passes.";
  const request = `${question} ${comparison} Read-only. Do not edit files. Cite line numbers.`;
  assert.deepEqual(parseItems(JSON.stringify({ items: [question, comparison, "Cite line numbers."] }), request)?.map(i => i.question), [question, comparison]);
});

const mixedRequest = "What does the importer return on success and failure? Explain when the staging file is discarded. Identify which tests exercise recovery. Compare the two retry paths. Describe what happens to a partial record. Read-only. Cite file paths and lines.";
const mixedItems = [
  "What does the importer return on success and failure?",
  "Explain when the staging file is discarded.",
  "Identify which tests exercise recovery.",
  "Compare the two retry paths.",
  "Describe what happens to a partial record.",
];

test("the original request preserves imperative deliverables despite a partial, repetitive extraction", () => {
  const raw = JSON.stringify({ items: [
    mixedItems[0], "What does the importer return on success?", "What does the importer return on failure?",
    "Explain when the staging file is discarded.", "Cite file paths and lines.",
  ] });
  assert.deepEqual(parseItems(raw, mixedRequest)?.map(i => i.question), mixedItems);
  assert.deepEqual(parseItems('malformed', mixedRequest)?.map(i => i.question), mixedItems);
});


test("the completion gate sends a missing imperative deliverable back for repair", async () => {
  const request = "Audit tank.cc. Does the first solve change the starting tank state? Identify the source that verifies the reset.";
  const { events, guides, result } = await run(
    ["The first solve does not change starting state (tank.cc:1).", "The starting state is not changed. The reset is verified by the local accumulator initialization (tank.cc:1)."],
    ['{"results":[{"id":"1","status":"answered"},{"id":"2","status":"missing","gap":"The source of the reset"}]}', both], request,
  );
  assert.deepEqual(events.find(e => e.type === "required_items")?.data.items, [
    { id: "1", question: "Does the first solve change the starting tank state?" },
    { id: "2", question: "Identify the source that verifies the reset." },
  ]);
  assert.ok(guides.some(g => g.includes("The source of the reset")));
  assert.equal(result.status, "done");
});
