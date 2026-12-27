// Server settings: its registration (accounts and invite links) and its
// GitHub App. Every route behind these tools is for server
// admins, and the API answers 403 for anyone else; a key acts as its user, so
// a server admin's key can do exactly what the Server settings pages do.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { ApexInputError } from "../client.ts";
import type {
  GitHubAppInstallation,
  GitHubAppSummary,
  RegistrationInvite,
  ServerUser,
} from "../types.ts";
import { ok, resolveServerUser, runTool, type ToolContext, when } from "./common.ts";

function inviteLine(invite: RegistrationInvite): string {
  const creator = invite.createdBy
    ? `${invite.createdBy.name || invite.createdBy.email} <${invite.createdBy.email}>`
    : "a deleted account";
  return `- id ${invite.id} — created ${when(invite.createdAt)} · expires ${when(invite.expiresAt)} · by ${creator}`;
}

const label = (user: ServerUser): string => user.name.trim() || user.email;

function userLine(user: ServerUser): string {
  const signIn = [user.hasPassword ? "password" : null, ...user.providers].filter(Boolean).join(", ");
  return `- ${label(user)} <${user.email}> — ${
    user.serverAdmin ? "server admin" : "member"
  } · ${user.workspaceCount} workspace${user.workspaceCount === 1 ? "" : "s"} · joined ${when(
    user.createdAt
  )} · sign-in: ${signIn || "none"} · id ${user.id}`;
}

function appText(
  app: GitHubAppSummary | null,
  installations: GitHubAppInstallation[],
  installationsError: string | undefined
): string {
  if (!app) {
    return [
      "This server has no GitHub App.",
      "A server admin creates it in the browser at Settings → GitHub App (/settings/github-app): GitHub's manifest flow needs a browser, so it can't run over MCP.",
    ].join("\n");
  }
  return [
    `GitHub App: ${app.name} (${app.slug}) — owned by ${app.owner} (${app.ownerType}) · ${
      app.public ? "public" : "private"
    }`,
    `App page: ${app.appUrl}`,
    `GitHub settings: ${app.settingsUrl}`,
    `Install on another account: ${app.installUrl}`,
    "",
    installationsError
      ? `Installations couldn't be listed: ${installationsError}`
      : `Installations (${installations.length}):`,
    ...(installationsError
      ? []
      : installations.map(
          (installation) =>
            `- ${installation.account} (${installation.accountType}) — ${
              installation.repositorySelection === "all" ? "all repositories" : "selected repositories"
            }${installation.suspended ? " · suspended" : ""} · ${installation.users} ${
              installation.users === 1 ? "person" : "people"
            } connected · ${installation.manageUrl}`
        )),
    ...(installationsError || installations.length ? [] : ["- (none)"]),
  ].join("\n");
}

export function registerServerTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "list_registration_invites",
    {
      title: "List registration invites",
      description:
        "Server settings → Registration: whether public sign-up is open, and the invite links that still work. Existing links can't be shown again (only their hash is stored); revoke one and create a new link. Server admins only.",
      annotations: { readOnlyHint: true },
    },
    async () =>
      runTool(async () => {
        const { registrationOpen, invites } = await ctx.client.registrationInvites();
        return ok(
          [
            `Public registration: ${registrationOpen ? "open" : "closed"} (${
              registrationOpen
                ? "anyone can create an account"
                : "new accounts need an invite link"
            }).`,
            "",
            `Active invite links (${invites.length}):`,
            ...(invites.length ? invites.map(inviteLine) : ["- (none)"]),
          ].join("\n")
        );
      })
  );

  server.registerTool(
    "create_registration_invite",
    {
      title: "Create a registration invite",
      description:
        "Server settings → Registration: create a link that lets one person create an account while public registration is closed. The link is returned once: Apex stores only its hash. Server admins only.",
      inputSchema: {
        expires_in_days: z
          .number()
          .int()
          .min(1)
          .max(30)
          .optional()
          .describe("How long the link stays valid (1–30 days; default 7)."),
      },
    },
    async (args) =>
      runTool(async () => {
        const { invite, token } = await ctx.client.createRegistrationInvite(args.expires_in_days);
        const link = `${ctx.client.baseUrl}/invite/${token}`;
        return ok(
          [
            `Created a registration invite: ${link}`,
            `Valid until ${when(invite.expiresAt)}${
              args.expires_in_days ? ` (${args.expires_in_days} days)` : ""
            }. It works once.`,
            "Copy the link now: Apex stores only its hash, so it can't be shown again.",
            `Invite id: ${invite.id} (use it with revoke_registration_invite).`,
          ].join("\n")
        );
      })
  );

  server.registerTool(
    "revoke_registration_invite",
    {
      title: "Revoke a registration invite",
      description:
        "Revoke one registration invite link, so it stops working. Server admins only.",
      inputSchema: {
        invite: z.string().describe("The invite's id, from list_registration_invites or create_registration_invite."),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async (args) =>
      runTool(async () => {
        const invite = args.invite.trim();
        if (!invite) throw new ApexInputError("Pass the invite's id.");
        await ctx.client.revokeRegistrationInvite(invite);
        return ok(`Revoked invite ${invite}. Its link no longer works.`);
      })
  );

  server.registerTool(
    "list_server_users",
    {
      title: "List the server's accounts",
      description:
        "Server settings → Registration → Users: every account on this server, whether it is a server admin, and how many workspaces it can open. Server admins only.",
      annotations: { readOnlyHint: true },
    },
    async () =>
      runTool(async () => {
        const users = await ctx.client.serverUsers();
        const admins = users.filter((user) => user.serverAdmin).length;
        return ok(
          [
            `Accounts on this server: ${users.length} (${admins} server admin${admins === 1 ? "" : "s"}).`,
            ...(users.length ? users.map(userLine) : ["- (none)"]),
          ].join("\n")
        );
      })
  );

  server.registerTool(
    "set_server_admin",
    {
      title: "Make an account a server admin",
      description:
        "Grant or remove server admin on an account. Server admins can open Server settings, so this is a privilege change. Server admins only.",
      inputSchema: {
        user: z.string().describe("The account's id, email, or (unambiguous) name."),
        server_admin: z.boolean().describe("true makes it a server admin, false takes that away."),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async (args) =>
      runTool(async () => {
        const target = await resolveServerUser(ctx.client, args.user);
        const updated = await ctx.client.setServerAdmin(target.id, args.server_admin);
        const me = (await ctx.client.me()).user;
        const note =
          updated.id === me.id && !updated.serverAdmin
            ? "\nThis key's account just lost Server settings access; the other server tools now answer 403."
            : "";
        return ok(
          `${label(updated)} <${updated.email}> is now ${
            updated.serverAdmin ? "a server admin" : "no longer a server admin"
          }.${note}`
        );
      })
  );

  server.registerTool(
    "delete_server_user",
    {
      title: "Delete an account",
      description:
        "Delete an account from this server. Organizations where it is the only member are deleted with their workspaces; ones with other members get a new admin. Nobody can delete their own account, and the last server admin stays. Server admins only.",
      inputSchema: {
        user: z.string().describe("The account's id, email, or (unambiguous) name."),
      },
      annotations: { destructiveHint: true },
    },
    async (args) =>
      runTool(async () => {
        const target = await resolveServerUser(ctx.client, args.user);
        const summary = await ctx.client.deleteServerUser(target.id);
        const lines = [`Deleted ${label(target)} <${target.email}>.`];
        if (summary.deletedWorkspaces.length) {
          lines.push(
            `Deleted workspaces where it was the only member: ${summary.deletedWorkspaces
              .map((name) => `"${name}"`)
              .join(", ")}.`
          );
        }
        for (const promoted of summary.promotedAdmins) {
          lines.push(`${promoted.user} is now admin of "${promoted.organization}".`);
        }
        return ok(lines.join("\n"));
      })
  );

  server.registerTool(
    "get_github_app",
    {
      title: "Read the server's GitHub App",
      description:
        "Server settings → GitHub App: the one GitHub App this server's workspaces connect to GitHub with, its owner and links, and its installations. Creating the app needs a browser; this reads it. Server admins only.",
      annotations: { readOnlyHint: true },
    },
    async () =>
      runTool(async () => {
        const { user } = await ctx.client.me();
        if (!user.serverAdmin) {
          throw new ApexInputError(
            "Only server admins can read Server settings → GitHub App. Ask a server admin to check it."
          );
        }
        const data = await ctx.client.githubApp(true);
        return ok(appText(data.app, data.installations ?? [], data.installationsError));
      })
  );

  server.registerTool(
    "delete_github_app",
    {
      title: "Delete the server's GitHub App",
      description:
        "Delete the server's GitHub App: uninstall it everywhere and remove every workspace's GitHub connection. Repositories already added stay, without their GitHub access. Server admins only.",
      annotations: { destructiveHint: true },
    },
    async () =>
      runTool(async () => {
        const { connections } = await ctx.client.deleteGitHubApp();
        return ok(
          `Deleted the server's GitHub App${
            connections
              ? ` and removed ${connections} workspace connection${connections === 1 ? "" : "s"}`
              : ""
          }. Workspace admins can connect GitHub again after a server admin creates a new app in the browser.`
        );
      })
  );
}
