package app.apexbuild.android

import org.junit.Assert.assertEquals
import org.junit.Test

class NavigationTest {
    private val server = "https://apex.example.com"
    private val callback = "https%3A%2F%2Fapex.example.com%2Fapi%2Fauth%2Foauth%2Fgithub%2Fcallback"

    private fun decide(url: String, inFlow: Boolean = false, from: String? = null) = decideNavigation(url, server, inFlow, from)

    @Test
    fun `the server's own pages stay in the app`() {
        assertEquals(Decision.APP, decide("$server/tasks"))
        assertEquals(Decision.APP, decide("$server/api/auth/oauth/github/callback?code=1", inFlow = true))
    }

    @Test
    fun `links leave it`() {
        assertEquals(Decision.EXTERNAL, decide("https://github.com/acme/app/pull/4"))
        assertEquals(Decision.EXTERNAL, decide("http://example.com/"))
        assertEquals(Decision.EXTERNAL, decide("https://apex.example.com.evil.test/"))
        assertEquals(Decision.EXTERNAL, decide("mailto:?subject=Join"))
    }

    @Test
    fun `a sign-in that comes back to the server stays, with the pages it goes through`() {
        assertEquals(Decision.FLOW, decide("https://github.com/login/oauth/authorize?client_id=1&redirect_uri=$callback"))
        assertEquals(Decision.FLOW, decide("https://login.example.org/authorize?redirect_uri=$callback"))
        assertEquals(Decision.EXTERNAL, decide("https://login.example.org/authorize?redirect_uri=https%3A%2F%2Fevil.test"))
        assertEquals(Decision.FLOW, decide("https://github.com/sessions/two-factor", inFlow = true))
        assertEquals(Decision.BLOCK, decide("http://github.com/", inFlow = true))
    }

    @Test
    fun `GitHub's App pages are such a sign-in`() {
        assertEquals(Decision.FLOW, decide("https://github.com/settings/apps/new?state=1"))
        assertEquals(Decision.FLOW, decide("https://github.com/organizations/acme/settings/apps/new"))
        assertEquals(Decision.FLOW, decide("https://github.com/apps/apexbuild/installations/new"))
        assertEquals(Decision.EXTERNAL, decide("https://github.com/settings/installations/1"))
        assertEquals(Decision.EXTERNAL, decide("https://github.com:444/settings/apps/new"))
    }

    @Test
    fun `a redirect from an API route started something`() {
        assertEquals(Decision.FLOW, decide("https://mcp.example.org/authorize", from = "$server/api/connectors/oauth/start"))
        assertEquals(Decision.EXTERNAL, decide("https://mcp.example.org/authorize", from = "$server/tasks"))
        assertEquals(Decision.EXTERNAL, decide("https://mcp.example.org/authorize", from = "https://evil.test/api/x"))
    }

    @Test
    fun `other schemes go nowhere`() {
        for (url in listOf("intent://x#Intent;end", "file:///sdcard/x", "content://x/y", "javascript:alert(1)", "tel:112", "data:text/html,x", "about:blank")) {
            assertEquals(url, Decision.BLOCK, decide(url))
            assertEquals(url, Decision.BLOCK, decide(url, inFlow = true))
        }
    }
}
