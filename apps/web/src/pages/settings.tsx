// The settings pages, of the account and of a workspace.
import { OrganizationSettings } from "@/components/organizations/organization-settings";
import { useParams } from "@/lib/navigation";

export { AccountSettings } from "@/components/settings/account-settings";
export { ApiKeysSettings } from "@/components/settings/api-keys-settings";
export { ArchivedSessionsSettings } from "@/components/settings/archived-sessions-settings";
export { ConnectorsSettings } from "@/components/connectors/connectors-settings";
export { DirectorSettings } from "@/components/settings/director-settings";
export { EnvironmentVariablesSettings } from "@/components/environment-variables/environment-variables-settings";
export { GitAccessSettings } from "@/components/git-access/git-access-settings";
export { GitHubAppSettings } from "@/components/github-app/github-app-settings";
export { ModelSecretsSettings } from "@/components/model-secrets/model-secrets-settings";
export { NotificationSettings } from "@/components/settings/notification-settings";
export { OrganizationsSettings } from "@/components/organizations/organizations-settings";
export { RegistrationSettings } from "@/components/registration/registration-settings";
export { RepositoriesSettings } from "@/components/repositories/repositories-settings";
export { WorkersScreen } from "@/components/workers/workers-screen";
export { WorkspaceGeneralSettings } from "@/components/workspaces/workspace-general-settings";
export { WorkspaceMembersSettings } from "@/components/workspaces/workspace-members-settings";

/**
 * `/settings/organizations/:id`: one of the user's organizations. The API
 * answers a 404 for one they aren't in, which the page shows.
 */
export function OrganizationPage() {
  return <OrganizationSettings organizationId={useParams<{ organization: string }>().organization} />;
}
