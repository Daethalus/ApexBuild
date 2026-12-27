import type { TaskLabel } from "@apex/protocol/tasks";

import type { ListedTask } from "./task-meta";
import type { Assignee, CurrentUser } from "./task-pickers";

/** Something a menu offers, which may still have to be loaded. */
export type Choices<T> = {
  /** `null` until loaded. */
  list: T[] | null;
  /** They couldn't be loaded. */
  failed?: boolean;
  /** The menu opens: load them unless they are. */
  onOpen?: () => void;
};

/**
 * What the cards and rows of a list know besides their tasks, and what their
 * menus offer: the members and labels of the task's own workspace.
 */
export type TaskOptions = {
  currentUser: CurrentUser;
  /** Every label a listed task may have. */
  labelsById: Map<string, TaskLabel>;
  labels: (task: ListedTask) => Choices<TaskLabel>;
  members: (task: ListedTask) => Choices<Assignee>;
  /** Open "Manage labels", where the list is of one workspace. */
  onManageLabels?: () => void;
};
