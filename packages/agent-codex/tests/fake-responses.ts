// A fake OpenAI Responses API for the runtime's tests: just enough of the
// streaming protocol for Codex to take a turn, with or without one tool call.
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

export type RecordedRequest = {
  /** The parsed JSON body. */
  body: Record<string, unknown>;
  /** The `input` items, as the model saw them. */
  input: Record<string, unknown>[];
  /** The `Authorization` header, if there was one. */
  authorization?: string;
  headers: IncomingHttpHeaders;
};

export type FakeResponses = {
  /** `http://127.0.0.1:<port>/v1`, for `APEX_CODEX_GO_BASE_URL`. */
  baseUrl: string;
  /** `http://127.0.0.1:<port>/v1/models`, for `APEX_CODEX_GO_MODELS_URL`. */
  modelsUrl: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
};

const MODELS = {
  object: "list",
  data: [
    {
      id: "kimi-k3",
      object: "model",
      name: "Kimi K3",
      type: "chat",
      limit: { context: 262144, output: 32768 },
      capabilities: {
        tools: { supported: true },
        reasoning: { supported: true, effort: ["low", "medium", "high"] },
      },
      go: { monthly_usage: 15 },
    },
    {
      id: "glm-5.3",
      object: "model",
      name: "GLM 5.3",
      type: "chat",
      limit: { context: 200000, output: 32768 },
      capabilities: { tools: { supported: true } },
      go: { monthly_usage: 15 },
    },
    { id: "embed-x", object: "model", name: "Embed", type: "embedding", go: { monthly_usage: 1 } },
  ],
};

/** One tool call the fake model makes. */
export type ToolCall = {
  name: string;
  namespace?: string;
  arguments: Record<string, unknown>;
  /** Default: one of its own. */
  callId?: string;
};

/** What a scripted model answers to one request: a call, text (which may take a while to write), or an error. */
export type Answer = ToolCall | { text: string; forMs?: number } | { status: number };

/** What the fake model does on a turn. */
export type Scenario =
  | { kind: "script"; next: (request: RecordedRequest) => Answer }
  /** One call per request, in order, then the answer. */
  | { kind: "calls"; calls: ToolCall[]; answer: string }
  | { kind: "text"; text?: string; reasoning?: string }
  | {
      kind: "tool";
      command: string;
      answer: string;
      /** What the request that asked for the tool says it sent: many make Codex compact. */
      inputTokens?: number;
    }
  | { kind: "mcp"; namespace: string; tool: string; arguments: Record<string, unknown>; answer: string };

type Message = {
  id: string;
  type: "message";
  role: "assistant";
  status: "in_progress" | "completed";
  content: { type: "output_text"; text: string; annotations: unknown[] }[];
};

const message = (id: string, text: string, status: Message["status"] = "completed"): Message => ({
  id,
  type: "message",
  role: "assistant",
  status,
  content: status === "completed" ? [{ type: "output_text", text, annotations: [] }] : [],
});

const responseOf = (id: string, model: string, status: string, output: unknown[], usage?: unknown) => ({
  id,
  object: "response",
  created_at: Math.floor(Date.now() / 1000),
  status,
  model,
  output,
  usage,
  parallel_tool_calls: false,
  tool_choice: "auto",
  tools: [],
});

function write(res: ServerResponse, events: unknown[]) {
  if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const event of events) {
    res.write(`event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`);
  }
}

function send(res: ServerResponse, events: unknown[]) {
  write(res, events);
  res.end();
}

function callsOf(scenario: Scenario): ToolCall[] {
  switch (scenario.kind) {
    case "text":
    case "script":
      return [];
    case "tool":
      return [{ name: "exec_command", arguments: { cmd: scenario.command } }];
    case "mcp":
      return [{ name: scenario.tool, namespace: scenario.namespace, arguments: scenario.arguments }];
    case "calls":
      return scenario.calls;
  }
}

/**
 * Start the fake API. The first requests get `scenario`'s tool calls, one
 * each (a call needs a follow-up turn); every later one a plain answer.
 */
export async function fakeResponses(scenario: Scenario): Promise<FakeResponses> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", async () => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(MODELS));
        return;
      }
      if (req.method !== "POST" || !req.url?.endsWith("/responses")) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const body = JSON.parse(raw) as Record<string, unknown>;
      const input = Array.isArray(body.input) ? (body.input as Record<string, unknown>[]) : [];
      requests.push({ body, input, authorization: req.headers.authorization, headers: req.headers });
      const scripted = scenario.kind === "script" ? scenario.next(requests.at(-1)!) : undefined;
      if (scripted && "status" in scripted) {
        res.writeHead(scripted.status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Scripted failure", type: "invalid_request_error" } }));
        return;
      }
      const next = scripted && "name" in scripted ? scripted : callsOf(scenario)[requests.length - 1];
      const id = `resp_${requests.length}`;
      const base = responseOf(id, String(body.model), "in_progress", []);

      if (next) {
        const callId = next.callId ?? `call_${requests.length}`;
        const input_tokens = (scenario.kind === "tool" && scenario.inputTokens) || 10;
        const call = {
          id: callId,
          type: "function_call",
          name: next.name,
          arguments: JSON.stringify(next.arguments),
          status: "completed",
          call_id: callId,
          ...(next.namespace && { namespace: next.namespace }),
        };
        send(res, [
          { type: "response.created", response: base },
          { type: "response.output_item.done", output_index: 0, item: call },
          {
            type: "response.completed",
            response: responseOf(id, String(body.model), "completed", [call], {
              input_tokens,
              input_tokens_details: { cached_tokens: 4 },
              output_tokens: 5,
              output_tokens_details: { reasoning_tokens: 0 },
              total_tokens: input_tokens + 5,
            }),
          },
        ]);
        return;
      }

      const text =
        scripted && "text" in scripted
          ? scripted.text
          : scenario.kind === "text"
            ? (scenario.text ?? "Hello from the fake model.")
            : scenario.kind === "script"
              ? ""
              : scenario.answer;
      const reasoning = scenario.kind === "text" ? (scenario.reasoning ?? "Thinking about the message.") : "";
      const reasoningId = `reasoning_${requests.length}`;
      const msgId = `msg_${requests.length}`;
      const events: unknown[] = [{ type: "response.created", response: base }];
      if (reasoning) {
        events.push(
          { type: "response.output_item.added", output_index: 0, item: { id: reasoningId, type: "reasoning", summary: [], status: "in_progress" } },
          {
            type: "response.reasoning_summary_text.delta",
            item_id: reasoningId,
            output_index: 0,
            summary_index: 0,
            delta: reasoning,
          },
          {
            type: "response.output_item.done",
            output_index: 0,
            item: {
              id: reasoningId,
              type: "reasoning",
              summary: [{ type: "summary_text", text: reasoning }],
              status: "completed",
            },
          }
        );
      }
      events.push(
        { type: "response.output_item.added", output_index: reasoning ? 1 : 0, item: message(msgId, "", "in_progress") },
        {
          type: "response.output_text.delta",
          item_id: msgId,
          output_index: reasoning ? 1 : 0,
          content_index: 0,
          delta: text,
        },
        { type: "response.output_item.done", output_index: reasoning ? 1 : 0, item: message(msgId, text) }
      );
      events.push({
        type: "response.completed",
        response: responseOf(
          id,
          String(body.model),
          "completed",
          [
            ...(reasoning
              ? [
                  {
                    id: reasoningId,
                    type: "reasoning",
                    summary: [{ type: "summary_text", text: reasoning }],
                    status: "completed",
                  },
                ]
              : []),
            message(msgId, text),
          ],
          {
            input_tokens: 20,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 8,
            output_tokens_details: { reasoning_tokens: 4 },
            total_tokens: 28,
          }
        ),
      });
      if (scripted && "text" in scripted && scripted.forMs) {
        // The text is there, and the response goes on for a while.
        write(res, events.slice(0, 3));
        await sleep(scripted.forMs);
        write(res, events.slice(3));
        res.end();
        return;
      }
      send(res, events);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    modelsUrl: `http://127.0.0.1:${port}/v1/models`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
