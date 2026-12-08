import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AgentSession } from "../src/agent-loop.ts";
import { defaultConfig } from "../src/config.ts";
import { LlmClient } from "../src/llm-client.ts";
import { ConversationLogger } from "../src/logger.ts";
import { TaskLedger } from "../src/progress-ledger.ts";
import { SandboxRunner } from "../src/sandbox.ts";
import { ResourcePoolScheduler } from "../src/subagents.ts";

// The UI stores a 120-character session label; the compaction brief must use the full request.
test("compaction briefs carry the full original request, not the truncated session label", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "baton-goal-"));
  try {
    const workspace = path.join(root, "ws");
    await mkdir(workspace);
    for (let i = 0; i < 8; i++) await writeFile(path.join(workspace, `f${i}.txt`), `file ${i} line\n`.repeat(2500));
    const request = "Could a water heater energy contribution be lost or applied twice if the initial HVAC solve is followed by several shorter system timesteps? Trace every boundary and cite lines.";
    const label = request.slice(0, 120);
    const logger = new ConversationLogger(path.join(root, "logs"));
    const provider = { id: "stub", name: "Stub", kind: "cloud" as const, source: "account" as const, baseUrl: "", apiKey: "", model: "stub" };
    const config = { ...defaultConfig(), provider, supervisorMode: "off" as const, mainMaxTokens: 16384, minOutputTokens: 320, safetyMargin: 200, compactionReserve: 300 };
    const { meta, dir } = await logger.createSession({ sessionId: "sess_goal_durable", workspace, goal: label, model: "stub", targetContextLimit: 16384, charsPerToken: 3 });
    const briefs: string[] = [];
    let step = 0;
    const llm = new LlmClient();
    llm.streamChat = async opts => {
      if (opts.messages[0]?.content.includes("forward-looking execution brief")) {
        briefs.push(opts.messages.map(m => m.content).join("\n"));
        return { content: "TASK: inspect\nNEXT_ACTION: continue", finishReason: "stop" };
      }
      const i = step++;
      if (i < 8) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `r${i}`, name: "read", arguments: { path: `f${i}.txt`, limit: 2000 } }] };
      return { content: "Done.", finishReason: "stop" };
    };
    const session = new AgentSession({ sessionId: meta.sessionId, sessionDir: dir, meta, ledger: new TaskLedger(label), config, llm, logger, sandbox: new SandboxRunner(), scheduler: new ResourcePoolScheduler(config.totalConcurrentContextBudget), emitUi: () => {} });
    await session.initializeBaton(request, config);
    await session.runTurn(request, config, provider);
    assert.ok(briefs.length >= 1, "expected at least one compaction");
    for (const brief of briefs) assert.ok(brief.includes(request), "compaction brief lost the full request");
  } finally { await rm(root, { recursive: true, force: true }); }
});
