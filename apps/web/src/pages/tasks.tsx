import { NewTaskScreen } from "@/components/tasks/new-task-screen";
import { TaskDetail } from "@/components/tasks/task-detail";
import { TasksScreen } from "@/components/tasks/tasks-screen";
import { useParams } from "@/lib/navigation";

export { NewTaskScreen as NewTaskPage, TasksScreen as TasksPage };

export function TaskPage() {
  const { id } = useParams<{ id: string }>();
  // Keyed so moving between tasks resets the page.
  return <TaskDetail key={id} taskId={id} />;
}
