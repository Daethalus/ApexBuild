package app.apexbuild.android

import java.net.ConnectException
import java.net.UnknownHostException
import org.junit.Assert.assertEquals
import org.junit.Test

class ProbeTest {
    private fun ok(body: String) = Answer(200, null, body, 0)

    private fun redirect(to: String) = Answer(302, to, "", 0)

    private val server = ok("""{"mode":"server","canRegister":true,"providers":[]}""")

    private fun probe(origin: String, vararg answers: Pair<String, Answer>) = probeServer(origin) { url ->
        answers.toMap()[url] ?: throw ConnectException("refused: $url")
    }

    @Test
    fun `an ApexBuild server is found`() {
        assertEquals(Probe.Found("https://a.test"), probe("https://a.test", "https://a.test/api/auth/options" to server))
    }

    @Test
    fun `one that redirects is used at its final address`() {
        assertEquals(
            Probe.Found("https://www.a.test"),
            probe(
                "http://a.test",
                "http://a.test/api/auth/options" to redirect("https://a.test/api/auth/options"),
                "https://a.test/api/auth/options" to redirect("https://www.a.test/api/auth/options"),
                "https://www.a.test/api/auth/options" to server,
            ),
        )
    }

    @Test
    fun `but not at any other page, over http again, or around in circles`() {
        for (to in listOf("https://a.test/login", "http://192.168.1.2/api/auth/options", "/api/auth/options", "ftp://a.test/api/auth/options")) {
            assertEquals(
                to,
                Probe.Failed("https://a.test redirects to an address that can’t be used."),
                probe("https://a.test", "https://a.test/api/auth/options" to redirect(to)),
            )
        }
    }

    @Test
    fun `a computer's desktop app is a server once it takes other devices`() {
        val origin = "http://100.101.1.2:47800"
        assertEquals(Probe.Found(origin), probe(origin, "$origin/api/auth/options" to ok("""{"mode":"local","pairing":true}""")))
    }

    @Test
    fun `anything else says what it is`() {
        val url = "https://a.test/api/auth/options"
        assertEquals(Probe.Failed("https://a.test answered 404. Is it an ApexBuild server?"), probe("https://a.test", url to Answer(404, null, "", 0)))
        for (body in listOf("<html>", "[]", "{}", """{"mode":1}""", "")) {
            assertEquals(body, Probe.Failed("https://a.test is not an ApexBuild server."), probe("https://a.test", url to ok(body)))
        }
        assertEquals(
            Probe.Failed("https://a.test is a desktop app that doesn’t let other devices connect. Allow it there under Settings → This computer."),
            probe("https://a.test", url to ok("""{"mode":"local"}""")),
        )
        assertEquals(Probe.Failed("Could not reach https://a.test: nothing answers at that address and port."), probe("https://a.test"))
        assertEquals(
            Probe.Failed("Could not reach https://a.test: there is no server with that name, or the phone is offline."),
            probeServer("https://a.test") { throw UnknownHostException("a.test") },
        )
    }
}
