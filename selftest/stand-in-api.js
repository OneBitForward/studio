// A local stand-in for the Claude Messages API, for checks that run the real Claude Code binary without a sign-in,
// without the network and without using the subscription: it listens on 127.0.0.1 only, answers every message with
// one fixed line of text (or the next scripted tool call), and records what each request carried, never the
// request's credentials. Node built-ins only. Used by `studio selftest product-flow` and by the tests.
import { createServer } from "node:http";

// The stand-in key: not a credential (the stand-in accepts nothing else, and nothing else accepts it).
export const STAND_IN_KEY = "sk-ant-api03-studio-selftest-stand-in-key-0000000000";
export const STAND_IN_REPLY = "stand-in reply";

/**
 * startStandIn({ steps }) -> Promise<{ url, port, requests, close() }>. requests: one entry per /v1/messages call:
 * { model, apiKey (the stand-in key was sent), oauth (an OAuth bearer token was sent: it must never be), tools
 * (names offered), text (the request's message text, at most 64 KB) }. steps: tool calls to answer with, in order,
 * while tools are offered ({ name, input }); then text.
 */
export function startStandIn({ steps = [] } = {}) {
  const requests = [];
  let i = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => {
      if (body.length < 4 * 1024 * 1024) body += d;
    });
    req.on("end", () => {
      if (!req.url.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end('{"input_tokens":1}');
      }
      let j = {};
      try {
        j = JSON.parse(body);
      } catch {
        j = {};
      }
      requests.push({
        model: typeof j.model === "string" ? j.model : "",
        apiKey: req.headers["x-api-key"] === STAND_IN_KEY,
        oauth: /^Bearer /i.test(String(req.headers.authorization ?? "")),
        tools: (Array.isArray(j.tools) ? j.tools : []).map((t) => t?.name),
        text: JSON.stringify(j.messages ?? []).slice(0, 64 * 1024),
      });
      const block = (j.tools ?? []).length && i < steps.length ? { type: "tool_use", id: `toolu_standin_${i}`, name: steps[i].name, input: steps[i++].input } : { type: "text", text: STAND_IN_REPLY };
      res.writeHead(200, { "content-type": "text/event-stream" });
      const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      ev("message_start", { message: { id: `msg_standin_${requests.length}`, type: "message", role: "assistant", model: "claude-stand-in", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      ev("content_block_start", { index: 0, content_block: block.type === "text" ? { type: "text", text: "" } : { ...block, input: {} } });
      ev("content_block_delta", { index: 0, delta: block.type === "text" ? { type: "text_delta", text: block.text } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
      ev("content_block_stop", { index: 0 });
      ev("message_delta", { delta: { stop_reason: block.type === "text" ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } });
      ev("message_stop", {});
      res.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        port,
        requests,
        close: () => new Promise((r) => (server.closeAllConnections?.(), server.close(() => r()))),
      });
    });
  });
}

/** standInEnv(url) -> the variables that point Claude Code at the stand-in, with everything non-essential off. */
export const standInEnv = (url) => ({
  ANTHROPIC_BASE_URL: url,
  ANTHROPIC_API_KEY: STAND_IN_KEY,
  DISABLE_TELEMETRY: "1",
  DISABLE_AUTOUPDATER: "1",
  DISABLE_ERROR_REPORTING: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
});
