package app.apexbuild.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebUrlTest {
    private fun origin(input: String) = (readServerUrl(input) as Typed.Address).url.origin

    private fun error(input: String) = (readServerUrl(input) as Typed.Wrong).error

    @Test
    fun `an address without a scheme is https, or http for an IP address in the local network`() {
        assertEquals("https://apex.example.com", origin(" apex.example.com "))
        assertEquals("https://apex.example.com:8443", origin("apex.example.com:8443/tasks?x=1"))
        assertEquals("http://192.168.1.20:3000", origin("192.168.1.20:3000"))
        assertEquals("http://localhost:3000", origin("localhost:3000"))
        assertEquals("http://[::1]:3000", origin("[::1]:3000"))
        assertEquals("https://8.8.8.8", origin("8.8.8.8"))
        assertEquals("https://nas.local", origin("nas.local"))
    }

    @Test
    fun `an origin is written as Chromium does`() {
        assertEquals("https://apex.example.com", origin("HTTPS://Apex.Example.com:443/"))
        assertEquals("http://10.0.0.2", origin("http://10.0.0.2:80"))
        assertEquals("https://xn--bcher-kva.example", origin("https://bücher.example"))
    }

    @Test
    fun `plain http is only for the user's own network`() {
        for (host in listOf("192.168.0.9", "10.1.2.3", "172.16.0.1", "172.31.9.9", "100.101.1.2", "127.0.0.1", "169.254.3.4", "nas", "nas.local", "apex.lan", "[fd12:3456::1]", "[fe80::1]")) {
            assertEquals("http://$host:3000", origin("http://$host:3000"))
        }
        for (host in listOf("apex.example.com", "8.8.8.8", "172.32.0.1", "100.128.0.1", "192.169.0.1", "local.example.com", "nas.local.example.com", "[2001:db8::1]")) {
            assertEquals(host, "Use https. Plain http only works for a server in your own network.", error("http://$host:3000"))
        }
    }

    @Test
    fun `Tailscale's addresses are told from others`() {
        for (host in listOf("100.64.0.1", "100.101.1.2", "100.127.255.254")) assertEquals(host, true, isTailnetHost(host))
        for (host in listOf("100.63.0.1", "100.128.0.1", "192.168.0.9", "laptop.tail1234.ts.net", "laptop")) assertEquals(host, false, isTailnetHost(host))
    }

    @Test
    fun `what isn't an address says so`() {
        assertEquals("Enter the server’s URL.", error("  "))
        assertEquals("Use an https:// URL.", error("ftp://apex.example.com"))
        assertEquals("Leave the user name and password out of the URL.", error("https://me:secret@apex.example.com"))
        for (input in listOf("https://", "https://a b", "https://apex.example.com:99999", "https://-", "https://10.1", "https://192.168.1.300")) {
            assertEquals(input, "That is not a valid URL.", error(input))
        }
    }

    @Test
    fun `addresses Chromium leaves as they are can be read`() {
        val url = WebUrl.parse("https://github.com/login?a={x|y}&redirect_uri=https%3A%2F%2Fapex.example.com%2Fcb%3Fq%3D1#top")!!
        assertEquals("https://github.com", url.origin)
        assertEquals("/login", url.path)
        assertEquals("https://apex.example.com/cb?q=1", url.parameter("redirect_uri"))
        assertNull(url.parameter("uri"))
        assertEquals("/", WebUrl.parse("https://apex.example.com?x")!!.path)
    }

    @Test
    fun `an address that only looks like the server's has another origin`() {
        val server = "https://apex.example.com"
        for (url in listOf("https://apex.example.com.evil.test/", "https://evil.test/https://apex.example.com", "https://apex.example.com:444/", "http://apex.example.com/")) {
            assertFalse(url, WebUrl.parse(url)?.origin == server)
        }
        assertNull(WebUrl.parse("https://apex.example.com@evil.test/"))
        assertNull(WebUrl.parse("javascript:alert(1)//https://apex.example.com"))
        assertNull(WebUrl.parse("intent://apex.example.com#Intent;end"))
    }

    @Test
    fun `private names end where a name does`() {
        assertTrue(isPrivateHost("nas.home.arpa"))
        assertFalse(isPrivateHost("notlocal.com"))
        assertFalse(isPrivateHost("fd12.example.com"))
    }
}
