// The runner's file handling: where restored files go, what a failed download
// leaves behind, and which files `send_file` may send in each confinement.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import type { AssignedFile, FileAttachment } from "@apex/protocol/files";

import { missingFilesNote, resolveSendable, restoreFiles, restorePath, sendFileTool } from "../src/files.ts";
import { ReplyWriter } from "../src/output.ts";

const roots: string[] = [];
after(() => Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true }))));

async function tempDir() {
  const dir = await mkdtemp(path.join(tmpdir(), "apex-runner-files-"));
  roots.push(dir);
  return dir;
}

const assigned = (id: string, p: string): AssignedFile => ({
  id,
  name: path.basename(p),
  contentType: "text/plain",
  size: 5,
  path: p,
});

test("restorePath keeps files directly inside attachments/", () => {
  const workdir = path.resolve("/work");
  assert.equal(
    restorePath(workdir, { path: "attachments/report.pdf" }),
    path.join(workdir, "attachments", "report.pdf")
  );
  assert.equal(
    restorePath(workdir, { path: "attachments/report (2).pdf" }),
    path.join(workdir, "attachments", "report (2).pdf")
  );
  for (const bad of [
    "report.pdf",
    "attachments/",
    "attachments/../secret",
    "attachments/a/b.txt",
    "attachments/..",
    "/etc/passwd",
    "attachments/.hidden",
  ]) {
    assert.equal(restorePath(workdir, { path: bad }), null, bad);
  }
});

test("restoreFiles downloads files and skips the ones that fail", async () => {
  const workdir = await tempDir();
  const steps: string[] = [];
  const { restored, missing } = await restoreFiles({
    files: [assigned("a", "attachments/a.txt"), assigned("b", "attachments/b.txt"), assigned("c", "../c.txt")],
    workdir,
    backend: {
      async downloadFile(id, destination) {
        await writeFile(destination, "partial");
        if (id === "b") throw new Error("HTTP 404");
        await writeFile(destination, `file ${id}`);
        return 6;
      },
    },
    onStep: (step) => steps.push(step),
    log: () => {},
    signal: new AbortController().signal,
  });
  assert.deepEqual(restored.map((f) => f.id), ["a"]);
  assert.deepEqual(missing.map((f) => f.id), ["b", "c"]);
  assert.deepEqual(steps, ["Downloading 3 files"]);
  assert.equal(await readFile(path.join(workdir, "attachments", "a.txt"), "utf8"), "file a");
  // A failed download leaves nothing behind, not even its partial file.
  assert.deepEqual(await readdir(path.join(workdir, "attachments")), ["a.txt"]);
  assert.match(missingFilesNote(missing), /attachments\/b\.txt, \.\.\/c\.txt/);
  assert.equal(missingFilesNote([]), "");
});

test("restoreFiles does nothing for an assignment without files", async () => {
  const workdir = await tempDir();
  const steps: string[] = [];
  const { restored, missing } = await restoreFiles({
    files: [],
    workdir,
    backend: {
      async downloadFile() {
        throw new Error("nothing should be downloaded");
      },
    },
    onStep: (step) => steps.push(step),
    log: () => {},
    signal: new AbortController().signal,
  });
  assert.deepEqual([restored, missing], [[], []]);
  assert.deepEqual(steps, []);
  // Not even ./attachments/ is created before the agent starts.
  assert.deepEqual(await readdir(workdir), []);
});

test("send_file in workdir confinement only sends files inside the working directory", async () => {
  const workdir = await tempDir();
  const outside = await tempDir();
  await writeFile(path.join(workdir, "report.md"), "# Report");
  await mkdir(path.join(workdir, "out"));
  await writeFile(path.join(outside, "secret.txt"), "secret");
  await symlink(path.join(outside, "secret.txt"), path.join(workdir, "link.txt"));

  const inside = await resolveSendable(workdir, "report.md", "workdir");
  assert.equal(inside.ok, true);
  assert.equal(inside.ok && inside.size, 8);

  for (const target of [path.join(outside, "secret.txt"), "../" + path.basename(outside) + "/secret.txt", "link.txt"]) {
    const result = await resolveSendable(workdir, target, "workdir");
    assert.equal(result.ok, false, target);
  }
  const dir = await resolveSendable(workdir, "out", "workdir");
  assert.equal(dir.ok, false);
  assert.match(!dir.ok ? dir.error : "", /directory/);
  const missing = await resolveSendable(workdir, "nope.txt", "workdir");
  assert.match(!missing.ok ? missing.error : "", /no file/);

  // In a real sandbox the agent may send any file it can read.
  assert.equal((await resolveSendable(workdir, path.join(outside, "secret.txt"), "sandbox")).ok, true);
  assert.equal((await resolveSendable(workdir, "link.txt", "sandbox")).ok, true);
});

test("send_file uploads, attaches and reports", async () => {
  const workdir = await tempDir();
  await writeFile(path.join(workdir, "chart.png"), "png!");
  const uploads: { name: string; size: number; contentType: string }[] = [];
  const attached: FileAttachment[] = [];
  const tool = sendFileTool({
    workdir,
    confinement: "workdir",
    role: "manager",
    attach: (file) => attached.push(file),
    backend: {
      async uploadFile(file) {
        uploads.push({ name: file.name, size: file.size, contentType: file.contentType });
        if (file.name === "big.png") return { ok: false, error: "The file is larger than 50 MB." };
        return { ok: true, file: { id: "f1", name: file.name, contentType: file.contentType, size: file.size } };
      },
    },
  });
  const signal = new AbortController().signal;

  const sent = await tool.execute({ path: "chart.png", name: "Q3 chart.png" }, signal);
  assert.deepEqual(sent, { text: 'Sent "Q3 chart.png" (4 B). It is attached to your reply.', isError: false });
  assert.deepEqual(uploads, [{ name: "Q3 chart.png", size: 4, contentType: "image/png" }]);
  assert.deepEqual(attached.map((f) => f.id), ["f1"]);

  const refused = await tool.execute({ path: "chart.png", name: "big.png" }, signal);
  assert.equal(refused.isError, true);
  assert.match(refused.text, /larger than 50 MB/);
  assert.equal(attached.length, 1);

  assert.equal((await tool.execute({}, signal)).isError, true);
  assert.equal((await tool.execute({ path: "/etc/hostname" }, signal)).isError, true);
});

test("a worker's send_file says the file goes with its report", async () => {
  const workdir = await tempDir();
  await writeFile(path.join(workdir, "report.md"), "# Report");
  const tool = sendFileTool({
    workdir,
    confinement: "workdir",
    role: "worker",
    attach: () => {},
    backend: {
      async uploadFile(file) {
        return { ok: true, file: { id: "f1", name: file.name, contentType: file.contentType, size: file.size } };
      },
    },
  });
  const sent = await tool.execute({ path: "report.md" }, new AbortController().signal);
  assert.deepEqual(sent, {
    text: 'Sent "report.md" (8 B). It goes to your manager with your report.',
    isError: false,
  });
});

test("attach puts an uploaded file after the reply's message-start", () => {
  const events: { type: string; messageId?: string; fileId?: string }[] = [];
  const reply = new ReplyWriter((event) => events.push(event));
  reply.attach("f1");
  assert.equal(reply.started, true);
  assert.deepEqual(
    events.map((e) => e.type),
    ["message-start", "file-attached"]
  );
  assert.equal(events[1].messageId, reply.messageId);
  assert.equal(events[1].fileId, "f1");

  // A finished reply takes no more files, and starts no message for them.
  const late: { type: string }[] = [];
  const closed = new ReplyWriter((event) => late.push(event));
  closed.finish();
  closed.attach("f2");
  assert.deepEqual([closed.started, late], [false, []]);
});
