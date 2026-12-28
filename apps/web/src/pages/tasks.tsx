import { MyTasksScreen } from "@/components/tasks/my-tasks-screen";
import { NewTaskScreen } from "@/components/tasks/new-task-screen";
import { TaskScreen } from "@/components/tasks/task-screen";
import { TasksScreen } from "@/components/tasks/tasks-screen";
import { useParams } from "@/lib/navigation";

export { MyTasksScreen as MyTasksPage, NewTaskScreen as NewTaskPage, TasksScreen as TasksPage };

export function TaskPage() {
  const { id } = useParams<{ id: string }>();
  // Keyed so moving between tasks resets the page.
  return <TaskScreen key={id} taskId={id} />;
}
