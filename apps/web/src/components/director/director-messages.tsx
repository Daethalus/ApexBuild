// How a director conversation renders (docs/directors.md §7). Directors have
// no workspace, so nothing here links into one: tool results are shown as they
// came (plain text/JSON), and the only workspace names are whatever the
// director wrote in its Markdown reply. The chat's own renderer
// (`components/chat/conversation-messages.tsx`) builds workspace links for
// platform tools and subagent reports, which a director session never has.
//
// One tool result is a card of its own: a destructive `github_api` call
// that waits for the user's confirmation (docs/github-app.md §8.3). Its Confirm button
// sends "confirm <code>" as the user's message; the backend accepts the call
// only after such a message from the user.
import { CheckIcon, CopyIcon } from "lucide-react";
import { useState } from "react";

import {
  Message,
  MessageAction,
  MessageActions,
  MessageContent,
  MessageResponse,
  MessageToolbar,
} from "@/components/ai-elements/message";
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from "@/components/ai-elements/reasoning";
import {
  Tool,
  ToolContent,
  ToolHeader,
  ToolInput,
  ToolOutput,
} from "@/components/ai-elements/tool";
import { confirmationRequestOf, ToolConfirmationCard } from "@/components/chat/tool-confirmation";
import { blocksOf } from "@/lib/sessions/reducer";
import { confirmedCodes } from "@apex/protocol/director";
import type { ChatBlock, ChatMessage } from "@apex/protocol/sessions";

type Confirming = {
  /** Sends the reply that confirms a code; absent while the chat can't send. */
  onConfirm?: (reply: string) => void;
};

export function DirectorMessages({ messages, onConfirm }: { messages: ChatMessage[] } & Confirming) {
  // The codes the user confirmed after each message, for its cards.
  const confirmedAfter: ReadonlySet<string>[] = [];
  let later = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    confirmedAfter[i] = later;
    const message = messages[i];
    const codes = message.role === "user" ? confirmedCodes(message.versions[0] ?? "") : null;
    if (codes) later = new Set([...later, ...codes]);
  }

  return messages.map((message, i) =>
    message.role === "user" ? (
      <Message from="user" key={message.id}>
        {message.versions[0] && <MessageContent>{message.versions[0]}</MessageContent>}
      </Message>
    ) : (
      <DirectorReply
        confirmed={confirmedAfter[i]}
        key={message.id}
        message={message}
        onConfirm={onConfirm}
      />
    )
  );
}

function DirectorReply({
  message,
  confirmed,
  onConfirm,
}: { message: ChatMessage; confirmed: ReadonlySet<string> } & Confirming) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message.versions[0] ?? "");
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable (e.g. insecure context); nothing to do.
    }
  };

  // Thinking, tool calls and answer text, in the order the director produced
  // them (`blocksOf` also arranges replies stored before blocks existed).
  const blocks = blocksOf(message);

  return (
    <Message from="assistant">
      <MessageContent className="w-full">
        {blocks.map((block, i) => (
          <ReplyBlock
            block={block}
            confirmed={confirmed}
            isAnimating={!!message.streaming && i === blocks.length - 1}
            key={block.id}
            onConfirm={onConfirm}
          />
        ))}
      </MessageContent>

      {!message.streaming && (
        <MessageToolbar className="mt-0">
          <MessageActions>
            <MessageAction label="Copy" onClick={copy} tooltip="Copy">
              {copied ? <CheckIcon className="size-4" /> : <CopyIcon className="size-4" />}
            </MessageAction>
          </MessageActions>
        </MessageToolbar>
      )}
    </Message>
  );
}

function ReplyBlock({
  block,
  isAnimating,
  confirmed,
  onConfirm,
}: { block: ChatBlock; isAnimating: boolean; confirmed: ReadonlySet<string> } & Confirming) {
  switch (block.type) {
    case "reasoning":
      return (
        <Reasoning duration={block.duration} isStreaming={block.streaming}>
          <ReasoningTrigger />
          <ReasoningContent>{block.text}</ReasoningContent>
        </Reasoning>
      );

    case "tool": {
      const request = confirmationRequestOf(block.output);
      if (request) {
        return (
          <ToolConfirmationCard
            confirmed={confirmed.has(request.code)}
            expiredText="This confirmation expired. Ask the director again if it is still needed."
            heading="Confirm a GitHub call"
            onConfirm={onConfirm}
            request={request}
          />
        );
      }
      return (
        <Tool>
          <ToolHeader state={block.state} type={`tool-${block.name}`} />
          <ToolContent>
            <ToolInput input={block.input} />
            <ToolOutput errorText={block.errorText} output={block.output} />
          </ToolContent>
        </Tool>
      );
    }

    case "text":
      return <MessageResponse isAnimating={isAnimating}>{block.text}</MessageResponse>;
  }
}
