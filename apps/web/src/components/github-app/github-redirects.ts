// Browser helpers for the GitHub App's round trips through github.com.
import type { GitHubAppManifestForm } from "@apex/protocol/git";

/** GitHub only takes a manifest as a form the browser posts, so build one and submit it. */
export function postManifest({ action, manifest }: GitHubAppManifestForm): void {
  if (!action.startsWith("https://github.com/")) throw new Error("Unexpected GitHub URL.");
  const form = document.createElement("form");
  form.method = "POST";
  form.action = action;
  const field = document.createElement("input");
  field.type = "hidden";
  field.name = "manifest";
  field.value = manifest;
  form.append(field);
  document.body.append(form);
  form.submit();
}

/**
 * Read, and remove from the address bar, what a route left in the URL when
 * GitHub sent the user back (e.g. `?githubError=`), so a reload doesn't show
 * it again.
 */
export function takeSearchParams<const K extends string>(names: readonly K[]): Record<K, string | null> {
  const params = new URLSearchParams(window.location.search);
  const values = Object.fromEntries(names.map((name) => [name, params.get(name)])) as Record<K, string | null>;
  if (names.some((name) => params.has(name))) {
    for (const name of names) params.delete(name);
    const query = params.toString();
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
  }
  return values;
}
