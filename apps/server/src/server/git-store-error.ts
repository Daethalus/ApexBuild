// The error the git settings and runner stores throw, with the HTTP status
// for the route's response. Its own file so `git-store.ts` and
// `github-app-store.ts` can share it without importing each other.
export class GitStoreError extends Error {
  readonly status: number;
  
  constructor(
    message: string,
    status: number
  ) {
    super(message);
    this.status = status;
    this.name = "GitStoreError";
  }
}
