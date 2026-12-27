import { WorkflowRunsScreen } from "@/components/workflows/workflow-runs-screen";
import { useParams } from "@/lib/navigation";

export { WorkflowsScreen as WorkflowsPage } from "@/components/workflows/workflows-screen";

export function WorkflowRunsPage() {
  const { id } = useParams<{ id: string }>();
  // Keyed so switching workflows resets the polling state.
  return <WorkflowRunsScreen key={id} workflowId={id} />;
}
