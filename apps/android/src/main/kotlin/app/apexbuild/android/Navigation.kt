package app.apexbuild.android

/** Where a page may go. The desktop app has the same rules (`apps/desktop/src/main/navigation.ts`). */
internal enum class Decision {
    /** The server's own page: go, and any flow is over. */
    APP,

    /** Part of a sign-in the server started: go, and stay in the app until it returns. Its callback needs the app's cookies. */
    FLOW,

    /** Open in the phone's browser, or the app the link belongs to. */
    EXTERNAL,
    BLOCK,
}

private val GITHUB_PATHS = listOf(
    Regex("^/login/oauth/authorize$"),
    Regex("^/settings/apps/new$"),
    Regex("^/organizations/[^/]+/settings/apps/new$"),
    Regex("^/apps/[^/]+/installations/new(/.*)?$"),
)

/** An authorization request that comes back to this server, or one of GitHub's App pages. */
internal fun startsFlow(url: WebUrl, server: String): Boolean {
    if (url.parameter("redirect_uri")?.let(WebUrl::parse)?.origin == server) return true
    return url.origin == "https://github.com" && GITHUB_PATHS.any { it.matches(url.path) }
}

/**
 * [server] is the server's origin, [inFlow] whether the page is away in a sign-in already.
 * [redirectedFrom] is, for a redirect, the address the navigation started with.
 */
internal fun decideNavigation(url: String, server: String, inFlow: Boolean, redirectedFrom: String? = null): Decision {
    // An invitation's link to write an email.
    if (url.startsWith("mailto:", ignoreCase = true)) return Decision.EXTERNAL
    val target = WebUrl.parse(url) ?: return Decision.BLOCK
    if (target.origin == server) return Decision.APP
    if (target.scheme != "https") return if (inFlow) Decision.BLOCK else Decision.EXTERNAL
    if (inFlow || startsFlow(target, server)) return Decision.FLOW
    // One of the server's API routes redirected elsewhere: it started something.
    val from = redirectedFrom?.let(WebUrl::parse)
    if (from?.origin == server && from.path.startsWith("/api/")) return Decision.FLOW
    return Decision.EXTERNAL
}
