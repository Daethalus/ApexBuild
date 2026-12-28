// Links the server writes, in tool results, inbox items and escalations. A
// session or task is named by its id alone, never with its workspace.

/** The page of any session: a chat, a director session, a task's conversation, a transcript. */
export const sessionHref = (id: string): string => `/sessions/${id}`;

/** A task's page. */
export const taskHref = (id: string): string => `/tasks/${id}`;
