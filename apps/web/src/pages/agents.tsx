import { AgentEditor } from "@/components/agents/agent-editor";
import { useParams } from "@/lib/navigation";

export { AgentsScreen as AgentsPage } from "@/components/agents/agents-screen";

export function NewAgentPage() {
  return <AgentEditor agentId={null} />;
}

export function AgentPage() {
  const { id } = useParams<{ id: string }>();
  // Keyed so switching agents resets the form.
  return <AgentEditor agentId={id} key={id} />;
}
