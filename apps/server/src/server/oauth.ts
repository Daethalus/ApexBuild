// GitHub and Google OAuth (authorization-code flow, confidential clients).
// Config comes from the environment; a provider without a client id/secret is
// reported as unavailable instead of failing at the provider.
import { AuthError } from "./auth-store.ts";
import { isLocalMode } from "./config.ts";
import { type OAuthProvider } from "../lib/auth/types.ts";

type ProviderConfig = { clientId: string; clientSecret: string };

const env = (name: string) => process.env[name]?.trim() || "";

function configFor(provider: OAuthProvider): ProviderConfig | null {
  if (provider === "github") {
    const clientId = env("GITHUB_CLIENT_ID");
    const clientSecret = env("GITHUB_CLIENT_SECRET");
    return clientId && clientSecret ? { clientId, clientSecret } : null;
  }
  const clientId = env("GOOGLE_CLIENT_ID");
  const clientSecret = env("GOOGLE_CLIENT_SECRET");
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

/** Never in `local` mode, which signs in by itself and other devices by pairing (docs/architecture.md §5.9). */
export function oauthConfigured(provider: OAuthProvider): boolean {
  return !isLocalMode() && configFor(provider) !== null;
}

export function configuredOAuthProviders(): OAuthProvider[] {
  return (["github", "google"] as const).filter(oauthConfigured);
}

/** The origin the provider should send the browser back to. */
export function appOrigin(request: Request): string {
  const configured = env("APEX_PUBLIC_URL");
  return configured ? configured.replace(/\/$/, "") : new URL(request.url).origin;
}

export function oauthRedirectUri(provider: OAuthProvider, request: Request): string {
  return `${appOrigin(request)}/api/auth/oauth/${provider}/callback`;
}

export function authorizeUrl(provider: OAuthProvider, request: Request, state: string): string {
  const config = configFor(provider);
  if (!config) throw new AuthError(`${providerLabel(provider)} sign-in is not configured`, 503);
  const redirectUri = oauthRedirectUri(provider, request);
  if (provider === "github") {
    const url = new URL("https://github.com/login/oauth/authorize");
    url.searchParams.set("client_id", config.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("scope", "read:user user:email");
    url.searchParams.set("state", state);
    url.searchParams.set("allow_signup", "true");
    return url.toString();
  }
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", state);
  url.searchParams.set("prompt", "select_account");
  return url.toString();
}

export function providerLabel(provider: OAuthProvider): string {
  return provider === "github" ? "GitHub" : "Google";
}

export type OAuthProfile = {
  providerAccountId: string;
  email: string;
  name: string;
  avatarUrl: string | null;
};

const timeout = () => AbortSignal.timeout(15_000);

async function json<T>(response: Response, what: string): Promise<T> {
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new AuthError(`${what} failed (${response.status})${text ? `: ${text.slice(0, 200)}` : ""}`, 502);
  }
  return (await response.json()) as T;
}

type GitHubUser = {
  id: number;
  login: string;
  name: string | null;
  email: string | null;
  avatar_url: string | null;
};

type GitHubEmail = { email: string; primary: boolean; verified: boolean };

async function githubProfile(code: string, redirectUri: string, config: ProviderConfig): Promise<OAuthProfile> {
  const token = await json<{ access_token?: string; error_description?: string }>(
    await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        redirect_uri: redirectUri,
      }),
      signal: timeout(),
    }),
    "GitHub sign-in"
  );
  if (!token.access_token) {
    throw new AuthError(token.error_description || "GitHub did not return an access token", 502);
  }
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token.access_token}`,
    "User-Agent": "ApexBuild",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const user = await json<GitHubUser>(
    await fetch("https://api.github.com/user", { headers, signal: timeout() }),
    "Reading the GitHub account"
  );
  const emails = await json<GitHubEmail[]>(
    await fetch("https://api.github.com/user/emails", { headers, signal: timeout() }),
    "Reading the GitHub email addresses"
  );
  const verified =
    emails.find((item) => item.primary && item.verified) ??
    emails.find((item) => item.verified);
  const email = verified?.email?.trim().toLowerCase() || user.email?.trim().toLowerCase() || "";
  if (!email) {
    throw new AuthError("GitHub did not share a verified email address", 400);
  }
  return {
    providerAccountId: String(user.id),
    email,
    name: (user.name || user.login || "").trim(),
    avatarUrl: user.avatar_url || null,
  };
}

type GoogleUser = {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
};

async function googleProfile(code: string, redirectUri: string, config: ProviderConfig): Promise<OAuthProfile> {
  const token = await json<{ access_token?: string; error_description?: string }>(
    await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
      signal: timeout(),
    }),
    "Google sign-in"
  );
  if (!token.access_token) {
    throw new AuthError(token.error_description || "Google did not return an access token", 502);
  }
  const user = await json<GoogleUser>(
    await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { Authorization: `Bearer ${token.access_token}` },
      signal: timeout(),
    }),
    "Reading the Google account"
  );
  if (!user.sub) throw new AuthError("Google did not return an account id", 502);
  const email = user.email?.trim().toLowerCase() || "";
  if (!email || !user.email_verified) {
    throw new AuthError("Google did not share a verified email address", 400);
  }
  return {
    providerAccountId: user.sub,
    email,
    name: (user.name || "").trim(),
    avatarUrl: user.picture || null,
  };
}

/** Exchange the callback code for the provider profile. Throws `AuthError`. */
export async function exchangeOAuthCode(
  provider: OAuthProvider,
  code: string,
  redirectUri: string
): Promise<OAuthProfile> {
  const config = configFor(provider);
  if (!config) throw new AuthError(`${providerLabel(provider)} sign-in is not configured`, 503);
  try {
    return provider === "github"
      ? await githubProfile(code, redirectUri, config)
      : await googleProfile(code, redirectUri, config);
  } catch (error) {
    if (error instanceof AuthError) throw error;
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new AuthError(`${providerLabel(provider)} did not respond in time`, 504);
    }
    throw new AuthError(
      `Could not reach ${providerLabel(provider)}: ${error instanceof Error ? error.message : "unknown error"}`,
      502
    );
  }
}
