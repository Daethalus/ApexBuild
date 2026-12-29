package app.apexbuild.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ServerPageTest {
    private fun agent(phone: String) =
        "Mozilla/5.0 (Linux; $phone; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/161.0.0.0 Mobile Safari/537.36"

    @Test
    fun `the server learns the phone's name`() {
        assertEquals(agent("Android 17; Pixel 8"), namingPhone(agent("Android 10; K"), "17", "Pixel 8"))
        val named = agent("Android 16; Pixel 8 Build/BP1A.250505.005")
        assertEquals(named, namingPhone(named, "16", "Pixel 8"))
    }

    @Test
    fun `a name can't break the header`() {
        assertEquals(agent("Android 17; Phone 2 5G"), namingPhone(agent("Android 10; K"), "17", "Phone 2 (5G);\n"))
        assertEquals(agent("Android 10; K"), namingPhone(agent("Android 10; K"), "17", "手机"))
    }

    @Test
    fun `a WebView the web app breaks in is too old`() {
        assertFalse(isTooOld(agent("Android 16; Pixel 8")))
        assertTrue(isTooOld(agent("Android 14; Pixel 8").replace("Chrome/161", "Chrome/113")))
        assertFalse(isTooOld("Something else"))
    }
}
