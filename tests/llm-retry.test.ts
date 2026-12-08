import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { LlmClient } from "../src/llm-client.ts";

test("a dropped connection mid-stream is retried; a client error is not", async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    hits++;
    if (hits === 1) { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write('data: {"choices":[{"delta":{"content":"par"}}]}\n\n'); res.socket?.destroy(); return; }
    if (req.url?.includes("bad")) { res.writeHead(400); res.end('{"error":{"message":"bad request"}}'); return; }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const llm = new LlmClient();
    const r = await llm.streamChat({ provider: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "", model: "m" }, messages: [{ role: "user", content: "hi" }], maxTokens: 10 });
    assert.equal(r.content, "ok");
    assert.equal(hits, 2);
    hits = 1;
    await assert.rejects(llm.streamChat({ provider: { baseUrl: `http://127.0.0.1:${port}/bad/v1`, apiKey: "", model: "m" }, messages: [{ role: "user", content: "hi" }], maxTokens: 10 }), /HTTP 400/);
    assert.equal(hits, 2, "no retry on a 400");
  } finally { server.close(); }
});
