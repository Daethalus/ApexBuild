/** A refusal of the workspace's image, with the answer's status. */
export class WorkspaceImageError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
    this.name = "WorkspaceImageError";
  }
}
