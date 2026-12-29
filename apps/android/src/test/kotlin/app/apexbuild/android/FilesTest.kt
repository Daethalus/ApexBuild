package app.apexbuild.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class FilesTest {
    @Test
    fun `the name in Content-Disposition is the real one`() {
        assertEquals("Größe 1+1.pdf", dispositionName("""attachment; filename="Gr__e 1+1.pdf"; filename*=UTF-8''Gr%C3%B6%C3%9Fe%201+1.pdf"""))
        assertNull(dispositionName("""attachment; filename="a.pdf""""))
        assertNull(dispositionName(null))
    }

    @Test
    fun `a file stays in Downloads`() {
        assertEquals("_.._etc_passwd", safeFileName("../../etc/passwd"))
        assertEquals("a_b.txt", safeFileName("a\nb.txt"))
        assertEquals("env", safeFileName(".env"))
        assertEquals("download", safeFileName(" .. "))
        assertEquals(120, safeFileName("x".repeat(300) + ".markdown").length)
        assertEquals("markdown", safeFileName("x".repeat(300) + ".markdown").substringAfterLast('.'))
    }
}
