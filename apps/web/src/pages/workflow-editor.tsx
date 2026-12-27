// Pages with the graph canvas (React Flow), in a chunk of their own.
import { WorkflowEditorScreen } from "@/components/workflows/workflow-editor-screen";
import { WorkflowRunDetailScreen } from "@/components/workflows/workflow-run-detail-screen";
import { useParams } from "@/lib/navigation";

export function WorkflowPage() {
  const { id } = useParams<{ id: string }>();
  // Keyed so switching workflows resets the editor.
  return <WorkflowEditorScreen key={id} workflowId={id} />;
}

export function WorkflowRunPage() {
  const { id, runId } = useParams<{ id: string; runId: string }>();
  // Keyed so switching runs resets the polling state.
  return <WorkflowRunDetailScreen key={runId} runId={runId} workflowId={id} />;
}
