// Organizations (docs/architecture.md §5.7): they own the workspaces, and
// people are added to them. Over HTTP.
import "./helpers/env.ts";
import { startTestServer } from "./helpers/server.mjs";
import { sql } from "./helpers/sql.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, test } from "node:test";

const options = { timeout: 60_000 };
let baseUrl;

before(async () => {
  ({ baseUrl } = await startTestServer());
});

async function api(path, { as, method = "GET", body, status = 200 } = {}) {
  const response = await fetch(new URL(`/api${path}`, baseUrl), {
    method,
    headers: { "Content-Type": "application/json", ...(as && { Cookie: as.cookie }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const data = response.status === 204 ? undefined : await response.json();
  assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
  return data;
}

async function signUp(name) {
  const email = `org-${randomUUID()}@example.com`;
  const response = await fetch(new URL("/api/auth/register", baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "test-password-123", name }),
  });
  assert.equal(response.status, 201);
  const cookie = response.headers.getSetCookie()[0].split(";")[0];
  const { user } = await response.json();
  return { cookie, id: user.id, name, email };
}

const organizationsOf = async (as) => (await api("/organizations", { as })).organizations;
const workspacesOf = async (as) => (await api("/workspaces", { as })).workspaces;
const slugsOf = async (as) => (await workspacesOf(as)).map((workspace) => workspace.slug).sort();
const createOrganization = async (as, name) =>
  (await api("/organizations", { as, method: "POST", body: { name }, status: 201 })).organization;
const createWorkspace = async (as, organizationId, status = 201) =>
  (
    await api("/workspaces", {
      as,
      method: "POST",
      body: { name: `Org test ${randomUUID().slice(0, 8)}`, ...(organizationId && { organizationId }) },
      status,
    })
  ).workspace;
const addMember = (as, organizationId, person, role, status = 201) =>
  api(`/organizations/${organizationId}/members`, {
    as,
    method: "POST",
    body: { userId: person.id, ...(role && { role }) },
    status,
  });

test("a new account gets an organization with its name, where its workspaces go", options, async () => {
  const ada = await signUp("Ada Lovelace");
  const [own, ...rest] = await organizationsOf(ada);
  assert.deepEqual(rest, []);
  assert.equal(own.name, "Ada Lovelace");
  assert.deepEqual(
    { role: own.role, personal: own.personal, members: own.members, workspaces: own.workspaces },
    { role: "admin", personal: true, members: 1, workspaces: 0 }
  );

  const workspace = await createWorkspace(ada);
  assert.deepEqual(workspace.organization, { id: own.id, name: "Ada Lovelace" });
  assert.equal(workspace.role, "admin");
  assert.equal((await organizationsOf(ada))[0].workspaces, 1);
  await api(`/organizations/${own.id}`, { as: ada, method: "DELETE", status: 409 });
});

test("people added to an organization open all its workspaces, now and later", options, async () => {
  const [admin, member] = [await signUp("Org admin"), await signUp("Org member")];
  const organization = await createOrganization(admin, "Shared");
  const [one, two] = [
    await createWorkspace(admin, organization.id),
    await createWorkspace(admin, organization.id),
  ];
  const { users } = await api(`/organizations/${organization.id}/users?query=${member.email}`, { as: admin });
  assert.deepEqual(users.map((user) => user.id), [member.id]);

  const added = await addMember(admin, organization.id, member);
  assert.equal(added.member.role, "member");
  assert.deepEqual(await slugsOf(member), [one.slug, two.slug].sort());
  await addMember(admin, organization.id, member, "member", 409);
  assert.deepEqual(
    (await api(`/organizations/${organization.id}/users?query=${member.email}`, { as: admin })).users,
    []
  );

  const three = await createWorkspace(admin, organization.id);
  assert.deepEqual(await slugsOf(member), [one.slug, two.slug, three.slug].sort());
  await api(`/workspaces/${three.slug}/tasks`, { as: member });

  // Members use the workspaces; admins manage the organization.
  await addMember(member, organization.id, member, "admin", 403);
  await createWorkspace(member, organization.id, 403);
  await api(`/organizations/${organization.id}`, { as: member, method: "PATCH", body: { name: "Mine" }, status: 403 });
  await api(`/workspaces/${one.slug}`, { as: member, method: "PATCH", body: { name: "Mine" }, status: 403 });
  const seen = await api(`/organizations/${organization.id}`, { as: member });
  assert.deepEqual([seen.organization.role, seen.members.length, seen.workspaces.length], ["member", 2, 3]);

  // A role holds in every workspace, and removing someone takes them all.
  const path = `/organizations/${organization.id}/members/${member.id}`;
  await api(path, { as: admin, method: "PATCH", body: { role: "admin" } });
  assert.deepEqual(
    (await workspacesOf(member)).map((workspace) => workspace.role),
    ["admin", "admin", "admin"]
  );
  await createWorkspace(member, organization.id);
  await api(path, { as: admin, method: "DELETE", status: 204 });
  assert.deepEqual(await slugsOf(member), []);
  await api(`/workspaces/${one.slug}/tasks`, { as: member, status: 404 });
  // To someone who isn't in it, it doesn't exist.
  await api(`/organizations/${organization.id}`, { as: member, status: 404 });
});

test("an organization keeps an admin, and is deleted only when empty", options, async () => {
  const [admin, other] = [await signUp("Last admin"), await signUp("Other admin")];
  const organization = await createOrganization(admin, "  Two\n words ");
  assert.equal(organization.name, "Two words");
  const own = `/organizations/${organization.id}/members/${admin.id}`;
  await api(own, { as: admin, method: "DELETE", status: 409 });
  await api(own, { as: admin, method: "PATCH", body: { role: "member" }, status: 409 });
  await addMember(admin, organization.id, other, "admin");
  await api(own, { as: admin, method: "DELETE", status: 204 });

  const workspace = await createWorkspace(other, organization.id);
  await api(`/organizations/${organization.id}`, { as: other, method: "DELETE", status: 409 });
  const [home] = await organizationsOf(other);
  await api(`/workspaces/${workspace.slug}`, {
    as: other,
    method: "PATCH",
    body: { organizationId: home.id },
  });
  await api(`/organizations/${organization.id}`, { as: other, method: "DELETE", status: 204 });
  assert.deepEqual(await slugsOf(other), [workspace.slug]);
  for (const name of ["", "   ", "x".repeat(81), 7]) {
    await api("/organizations", { as: other, method: "POST", body: { name }, status: 400 });
  }
});

test("moving a workspace changes who can open it", options, async () => {
  const [owner, before, afterwards] = [await signUp("Mover"), await signUp("Before"), await signUp("After")];
  const [from, to] = [await createOrganization(owner, "From"), await createOrganization(owner, "To")];
  await addMember(owner, from.id, before, "admin");
  await addMember(owner, to.id, afterwards);
  const workspace = await createWorkspace(owner, from.id);
  const move = (as, organizationId, status = 200) =>
    api(`/workspaces/${workspace.slug}`, { as, method: "PATCH", body: { organizationId }, status });

  // Whoever moves it administers both: the others can't take it, or push it.
  await move(before, to.id, 404);
  await move(afterwards, from.id, 404);
  await move(owner, randomUUID(), 404);

  const { workspace: moved } = await move(owner, to.id);
  assert.equal(moved.organization.name, "To");
  assert.deepEqual(
    [await slugsOf(owner), await slugsOf(before), await slugsOf(afterwards)],
    [[workspace.slug], [], [workspace.slug]]
  );
});

test("an account that left its own organization gets another", options, async () => {
  const [leaver, heir] = [await signUp("Leaver"), await signUp("Heir")];
  const [own] = await organizationsOf(leaver);
  const workspace = await createWorkspace(leaver);
  await addMember(leaver, own.id, heir, "admin");
  await api(`/organizations/${own.id}/members/${leaver.id}`, { as: heir, method: "DELETE", status: 204 });
  assert.deepEqual(await slugsOf(leaver), []);
  assert.deepEqual(await slugsOf(heir), [workspace.slug]);

  const [next] = await organizationsOf(leaver);
  assert.notEqual(next.id, own.id);
  assert.deepEqual([next.name, next.personal], ["Leaver", true]);
  assert.equal((await createWorkspace(leaver)).organization.id, next.id);
});

