// A stand-in for the Anthropic Messages API, so the real agent runtimes in a
// packaged app can run a turn without a model. For each prompt that reads
// `RUN: <command>` it asks for that command with the shell tool, then answers
// with what the command printed (`requests` holds everything it was asked).
import { createServer } from "node:http";

const textOf = (content) =>
  typeof content === "string" ? content : (content ?? []).map((b) => b.text ?? textOf(b.content)).join("");

export async function startFakeModel() {
  const state = { requests: [], results: [] };
  // While held, turns with a shell tool wait: the agent's process stays put.
  let gate = null;
  let open = () => {};
  let waiting = 0;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    state.requests.push(`${request.method} ${request.url}`);
    if (!/^\/v1\/messages(\?|$)/.test(request.url)) {
      response.writeHead(404, { "content-type": "application/json" });
      return response.end('{"type":"error","error":{"type":"not_found_error","message":"no"}}');
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    // Claude Code may put system messages after the user's.
    if (gate && body.tools?.length) {
      waiting++;
      await gate;
    }
    const last = body.messages.findLast((message) => message.role !== "system");
    const result = Array.isArray(last.content) && last.content.find((b) => b.type === "tool_result");
    // The command is in the newest user prompt; a shell tool must be offered.
    const command = /RUN: ([^\n<]+)/.exec(textOf(last.content))?.[1];
    const shell = body.tools?.find((tool) => /^(Bash|bash)$/.test(tool.name));
    let block;
    if (result) {
      state.results.push({ text: textOf(result.content), error: result.is_error === true });
      block = { type: "text", text: `The command said: ${textOf(result.content).slice(0, 200)}` };
    } else if (command && shell) {
      block = { type: "tool_use", id: `toolu_${state.requests.length}`, name: shell.name, input: { command } };
    } else {
      block = { type: "text", text: "Fake model reply." };
    }
    const stop = block.type === "tool_use" ? "tool_use" : "end_turn";
    const message = {
      id: `msg_${state.requests.length}`,
      type: "message",
      role: "assistant",
      model: body.model,
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    };
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ ...message, content: [block], stop_reason: stop }));
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send("message_start", { message: { ...message, content: [] } });
    if (block.type === "text") {
      send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text: block.text } });
    } else {
      send("content_block_start", { index: 0, content_block: { ...block, input: {} } });
      send("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    }
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } });
    send("message_stop", {});
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    ...state,
    url: `http://127.0.0.1:${server.address().port}`,
    hold: () => {
      waiting = 0;
      gate = new Promise((resolve) => (open = resolve));
    },
    /** How many turns have arrived since `hold`. */
    held: () => waiting,
    release: () => (open(), (gate = null)),
    close: () => (server.closeAllConnections(), new Promise((resolve) => server.close(resolve))),
  };
}
