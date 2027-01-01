// Codex's app-server: the JSON-RPC protocol its own editors use, one message
// per line on stdin and stdout. A turn runs on it because it takes input while
// the turn goes on (`turn/steer`), which the SDK's `codex exec` can't: that
// reads its prompt and closes stdin.
//
// Only what the runtime uses of the protocol is typed here, from Codex 0.179
// (`codex app-server generate-ts`).
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";

/** Stderr kept to say why Codex stopped. */
const STDERR_TAIL_CHARS = 4_096;
/** How long Codex gets to end by itself once its input closed, and then once it was told to. */
const EXIT_TIMEOUT_MS = 2_000;

/** Output the reply doesn't stream: the finished item has all of it. */
const UNUSED_NOTIFICATIONS = [
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "item/fileChange/patchUpdated",
  "turn/diff/updated",
];

export type FileChange = { path: string; kind: { type: "add" | "delete" | "update" } };

type McpResult = { content?: unknown; structuredContent?: unknown };

/** What a turn is made of. Kinds the reply doesn't show are left out. */
export type ThreadItem = { id: string } & (
  | { type: "userMessage"; clientId: string | null }
  | { type: "agentMessage"; text: string }
  | { type: "reasoning"; summary: string[]; content: string[] }
  | { type: "commandExecution"; command: string; status: string; aggregatedOutput: string | null }
  | { type: "fileChange"; changes: FileChange[]; status: string }
  | {
      type: "mcpToolCall";
      server: string;
      tool: string;
      status: string;
      arguments: unknown;
      result: McpResult | null;
      error: { message: string } | null;
    }
  | { type: "webSearch"; query: string }
);

export type TurnError = { message: string; additionalDetails?: string | null };

type OfTurn = { threadId: string; turnId: string };

/** The notifications the runtime handles, by method. */
export type Notifications = {
  "turn/started": { threadId: string; turn: { id: string } };
  "turn/completed": { threadId: string; turn: { id: string; status: string; error: TurnError | null } };
  "turn/plan/updated": OfTurn & { plan: { step: string; status: string }[] };
  "item/started": OfTurn & { item: ThreadItem };
  "item/completed": OfTurn & { item: ThreadItem };
  "item/agentMessage/delta": OfTurn & { itemId: string; delta: string };
  "item/reasoning/summaryTextDelta": OfTurn & { itemId: string; delta: string; summaryIndex: number };
  /** One Codex retries itself (`willRetry`), or the one the turn then ends with. */
  error: OfTurn & { error: TurnError; willRetry: boolean };
  warning: { threadId: string | null; message: string };
  configWarning: { summary: string; details: string | null };
};

export type Notification = {
  [Method in keyof Notifications]: { method: Method; params: Notifications[Method] };
}[keyof Notifications];

/** The requests the runtime makes, by method: what they take and answer. */
type Requests = {
  initialize: [
    {
      clientInfo: { name: string; title: string; version: string };
      capabilities: { experimentalApi: boolean; requestAttestation: boolean; optOutNotificationMethods: string[] };
    },
    unknown,
  ];
  "account/login/start": [{ type: "apiKey"; apiKey: string }, unknown];
  "account/read": [{ refreshToken: boolean }, { account: unknown; requiresOpenaiAuth: boolean }];
  "thread/start": [ThreadParams, { thread: { id: string } }];
  "thread/resume": [ThreadParams & { threadId: string; excludeTurns: boolean }, { thread: { id: string } }];
  "turn/start": [{ threadId: string; input: UserInput[]; clientUserMessageId?: string }, { turn: { id: string } }];
  /** Refused when the turn has ended, or is one that takes no input. */
  "turn/steer": [
    { threadId: string; expectedTurnId: string; input: UserInput[]; clientUserMessageId: string },
    unknown,
  ];
  "turn/interrupt": [{ threadId: string; turnId: string }, unknown];
};

export type ThreadParams = {
  model: string;
  cwd: string;
  approvalPolicy: "never";
  /** Absent: the permissions in the configuration. */
  sandbox?: "danger-full-access";
  config: Record<string, string>;
};

type UserInput = { type: "text"; text: string; text_elements: [] };

export const textInput = (text: string): UserInput[] => [{ type: "text", text, text_elements: [] }];

type Answer = { resolve: (result: unknown) => void; reject: (err: Error) => void };

export class AppServer {
  readonly #child: ChildProcess;
  readonly #answers = new Map<number, Answer>();
  /** Settles when Codex has ended. */
  readonly #ended: Promise<void>;
  readonly #gone: Promise<never>;
  #lastId = 0;
  #stderr = "";
  #closing = false;

  /**
   * Start Codex. `onNotification` gets what it reports, in order; an error
   * it throws ends the run like Codex stopping does.
   */
  constructor(options: {
    file: string;
    env: NodeJS.ProcessEnv;
    /** Settings that go before those in config.toml, as TOML. */
    config: string[];
    onNotification: (notification: Notification) => void;
  }) {
    this.#child = spawn(options.file, ["app-server", ...options.config.flatMap((setting) => ["-c", setting])], {
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let fail!: (err: Error) => void;
    this.#gone = new Promise<never>((_, reject) => (fail = reject));
    // Whoever waits for something hears of it; without anybody it is no error.
    this.#gone.catch(() => {});
    const stop = (err: Error) => {
      fail(err);
      for (const { reject } of this.#answers.values()) reject(err);
      this.#answers.clear();
    };
    this.#ended = new Promise((resolve) => {
      this.#child.once("error", (err) => {
        stop(err);
        resolve();
      });
      // `close`: after the last line it wrote.
      this.#child.once("close", (code, signal) => {
        const why = this.#stderr.trim();
        stop(new Error(`Codex stopped with ${signal ? `signal ${signal}` : `code ${code}`}${why ? `: ${why}` : "."}`));
        resolve();
      });
    });
    // Writing to a Codex that is gone; `close` says so.
    this.#child.stdin!.on("error", () => {});
    this.#child.stderr!.on("data", (data) => {
      this.#stderr = (this.#stderr + data).slice(-STDERR_TAIL_CHARS);
    });
    createInterface({ input: this.#child.stdout!, crlfDelay: Infinity }).on("line", (line) => {
      try {
        this.#receive(line, options.onNotification);
      } catch (err) {
        stop(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Rejects when Codex stops, or its output can't be handled. */
  get gone(): Promise<never> {
    return this.#gone;
  }

  async initialize(): Promise<void> {
    await this.request("initialize", {
      clientInfo: { name: "apexbuild", title: "ApexBuild", version: "0.1.0" },
      capabilities: { experimentalApi: false, requestAttestation: false, optOutNotificationMethods: UNUSED_NOTIFICATIONS },
    });
    this.#send({ method: "initialized" });
  }

  request<Method extends keyof Requests>(method: Method, params: Requests[Method][0]): Promise<Requests[Method][1]> {
    const id = ++this.#lastId;
    const answer = new Promise<unknown>((resolve, reject) => {
      this.#answers.set(id, { resolve, reject });
      this.#send({ id, method, params });
    });
    return Promise.race([answer, this.#gone]);
  }

  /** End Codex, and with it what it still runs. Resolves once it has ended. */
  async close(): Promise<void> {
    if (!this.#closing) {
      this.#closing = true;
      this.#child.stdin!.end();
      const term = setTimeout(() => this.#child.kill("SIGTERM"), EXIT_TIMEOUT_MS);
      const kill = setTimeout(() => this.#child.kill("SIGKILL"), 2 * EXIT_TIMEOUT_MS);
      void this.#ended.then(() => {
        clearTimeout(term);
        clearTimeout(kill);
      });
    }
    await this.#ended;
  }

  #send(message: object) {
    if (this.#child.stdin!.writable) this.#child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  #receive(line: string, onNotification: (notification: Notification) => void) {
    if (!line.trim()) return;
    const message = JSON.parse(line) as {
      id?: number | string;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { message?: string };
    };
    if (message.method === undefined) {
      const answer = this.#answers.get(message.id as number);
      this.#answers.delete(message.id as number);
      if (message.error) answer?.reject(new Error(message.error.message ?? "Codex refused the request."));
      else answer?.resolve(message.result);
    } else if (message.id !== undefined) {
      // Codex asks for an approval or an answer. Nobody is there to give one,
      // and with approvals off it shouldn't; a refusal keeps the turn going.
      this.#send({ id: message.id, error: { code: -32601, message: `${message.method} isn't supported.` } });
    } else {
      onNotification(message as Notification);
    }
  }
}
