// A git host on this machine: `git http-backend` behind HTTP Basic, with one
// repository, `acme/web.git`, whose default branch has a README.
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

export const GIT_TOKEN = "e2e-git-token";

export async function startGitServer() {
  const root = await mkdtemp(path.join(tmpdir(), "apex-e2e-git-"));
  const bare = path.join(root, "acme/web.git");
  const git = (...args: string[]) =>
    execFileSync("git", args, { encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  const seed = path.join(root, "seed");
  git("init", "-q", "--bare", "-b", "main", bare);
  git("-C", bare, "config", "http.receivepack", "true");
  // Clones without old files, as GitHub and GitLab allow them.
  git("-C", bare, "config", "uploadpack.allowFilter", "true");
  git("init", "-q", "-b", "main", seed);
  await writeFile(path.join(seed, "README.md"), "# Web\n");
  git("-C", seed, "add", ".");
  git("-C", seed, "-c", "user.name=Seed", "-c", "user.email=seed@example.com", "commit", "-qm", "First commit");
  git("-C", seed, "push", "-q", bare, "main");

  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://git");
    const [user, token] = Buffer.from((req.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString().split(":");
    if (token !== GIT_TOKEN) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"' }).end();
      return;
    }
    const backend = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        REQUEST_METHOD: req.method,
        PATH_INFO: decodeURIComponent(url.pathname),
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        CONTENT_LENGTH: req.headers["content-length"] ?? "",
        HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
        GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
        REMOTE_USER: user,
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    req.pipe(backend.stdin);
    backend.stdin.on("error", () => {});
    const chunks: Buffer[] = [];
    backend.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    backend.on("close", () => {
      // A CGI answer: headers, an empty line, the body.
      const answer = Buffer.concat(chunks);
      const end = answer.indexOf("\r\n\r\n");
      let status = 200;
      for (const line of answer.subarray(0, end).toString().split("\r\n")) {
        const colon = line.indexOf(":");
        const value = line.slice(colon + 1).trim();
        if (line.startsWith("Status:")) status = Number.parseInt(value, 10);
        else if (colon > 0) res.setHeader(line.slice(0, colon), value);
      }
      res.writeHead(status).end(answer.subarray(end + 4));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    host,
    url: `http://${host}/acme/web.git`,
    /** Run git in the hosted repository. */
    git: (...args: string[]) => git("-C", bare, ...args),
    /** Push a commit with these files to the default branch, or to a new one from it; gives its hash. */
    async commit(files: Record<string, string>, branch = "main") {
      if (branch !== "main") git("-C", seed, "checkout", "-q", "-B", branch, "main");
      for (const [name, text] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(seed, name)), { recursive: true });
        await writeFile(path.join(seed, name), text);
      }
      git("-C", seed, "add", ".");
      git("-C", seed, "-c", "user.name=Seed", "-c", "user.email=seed@example.com", "commit", "-qm", "Change");
      git("-C", seed, "push", "-q", bare, branch);
      const commit = git("-C", seed, "rev-parse", "HEAD");
      git("-C", seed, "checkout", "-q", "main");
      return commit;
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    },
  };
}
