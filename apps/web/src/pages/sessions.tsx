import { ChatScreen } from "@/components/chat/chat-screen";
import { useParams } from "@/lib/navigation";

export { AllSessionsScreen as AllSessionsPage } from "@/components/sessions/all-sessions-screen";

export function NewSessionPage() {
  return <ChatScreen chatId={null} />;
}

export function SessionPage() {
  const { id } = useParams<{ id: string }>();
  // Keyed so switching sessions resets the conversation state.
  return <ChatScreen chatId={id} key={id} />;
}
