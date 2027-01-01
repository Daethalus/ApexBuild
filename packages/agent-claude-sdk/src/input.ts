// What Claude Code reads during a turn: the prompt, then what the user sends
// while it works. The input stays open for that until the reply is done.
//
// Claude Code repeats each message in its output when it takes it up
// (`replay-user-messages`), which is how a message sent meanwhile is known to be read:
// in the same turn once the tool calls under way have ended, or in a turn
// of its own when Claude was just writing the end of its reply.
import { randomUUID } from "node:crypto";

import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

import type { SteeredText } from "@apex/agent";

/** The option that makes Claude Code repeat the messages it takes up. */
export const REPLAY_MESSAGES = { "replay-user-messages": null };

export class TurnInput {
  readonly #queue: SDKUserMessage[];
  #wake = () => {};
  #ended = false;
  /** Sent and not taken up yet: the message's id by the uuid it has at Claude Code. */
  readonly #waiting = new Map<string, string>();
  /** Taken up, but the model hasn't answered since. */
  #taken: string[] = [];

  constructor(prompt: string) {
    this.#queue = [userMessage(prompt)];
  }

  /** Whether a message waits for Claude Code to take it up. */
  get waiting() {
    return this.#waiting.size > 0;
  }

  /** Whether the model hasn't answered some message yet. */
  get unanswered() {
    return this.waiting || this.#taken.length > 0;
  }

  /** Send what the user wrote. Without effect once the input has ended. */
  push(message: SteeredText) {
    if (this.#ended) return;
    // `next`: after the tool calls under way. `now` would cut off what Claude is writing.
    const sent = { ...userMessage(message.text), priority: "next" as const, origin: { kind: "human" as const } };
    this.#waiting.set(sent.uuid, message.id);
    this.#queue.push(sent);
    this.#wake();
  }

  /** Note a message of Claude Code's that says it took one of ours up. */
  observe(message: SDKMessage) {
    if (message.type !== "user" || !message.uuid) return;
    const id = this.#waiting.get(message.uuid);
    if (id === undefined) return;
    this.#waiting.delete(message.uuid);
    this.#taken.push(id);
  }

  /** The model answers now: the ids of the messages it has read since the last time. */
  answered(): string[] {
    return this.#taken.splice(0);
  }

  /** Nothing more to read: Claude Code ends once it has nothing left to do. */
  end() {
    this.#ended = true;
    this.#wake();
  }

  async *messages(): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      for (let next = this.#queue.shift(); next; next = this.#queue.shift()) yield next;
      if (this.#ended) return;
      await new Promise<void>((resolve) => (this.#wake = resolve));
    }
  }
}

const userMessage = (text: string) => ({
  type: "user" as const,
  message: { role: "user" as const, content: text },
  parent_tool_use_id: null,
  uuid: randomUUID(),
});
