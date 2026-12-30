// The settings pages, of the account and of the server.
import { OrganizationSettings } from "@/components/organizations/organization-settings";
import { WorkerSettingsScreen } from "@/components/workers/worker-settings-screen";
import { useParams } from "@/lib/navigation";

export { AccountSettings } from "@/components/settings/account-settings";
export { ApiKeysSettings } from "@/components/settings/api-keys-settings";
export { ArchivedSessionsSettings } from "@/components/settings/archived-sessions-settings";
export { DirectorSettings } from "@/components/settings/director-settings";
export { GitAccessSettings } from "@/components/git-access/git-access-settings";
export { GitHubAppSettings } from "@/components/github-app/github-app-settings";
export { ModelSecretsSettings } from "@/components/model-secrets/model-secrets-settings";
export { NotificationSettings } from "@/components/settings/notification-settings";
export { OrganizationsSettings } from "@/components/organizations/organizations-settings";
export { RegistrationSettings } from "@/components/registration/registration-settings";
export { UpdatesSettings } from "@/components/updates/updates-settings";
export { WorkersPage } from "@/components/workers/workers-page";

/**
 * `/settings/organizations/:id`: one of the user's organizations. The API
 * answers a 404 for one they aren't in, which the page shows.
 */
export function OrganizationPage() {
  return <OrganizationSettings organizationId={useParams<{ organization: string }>().organization} />;
}

/** `/settings/workers/:worker`: how one worker runs agents. */
export function WorkerPage() {
  return <WorkerSettingsScreen id={useParams<{ worker: string }>().worker} />;
}
