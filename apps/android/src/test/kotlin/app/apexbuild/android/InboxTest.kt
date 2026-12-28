package app.apexbuild.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class InboxTest {
    private fun item(id: String, second: Int, kind: String = "done", unread: Boolean = true) =
        """{"id":"$id","kind":"$kind","title":"T $id","from":"Lead","preview":"","body":"b","when":"2026-12-28T10:00:${"%02d".format(second)}.500Z","unread":$unread,"workspace":{}}"""

    private val at = { second: Int -> java.time.Instant.parse("2026-12-28T10:00:00.500Z").toEpochMilli() + second * 1000L }

    @Test
    fun `only what arrived since then is news, oldest first`() {
        val items = parseInbox("""{"items":[${item("c", 30)},${item("b", 20)},${item("r", 25, unread = false)},${item("a", 10)}],"unread":3,"counts":{}}""")
        assertEquals(listOf("a", "b", "r", "c"), items.map(InboxItem::id))
        assertEquals(listOf("b", "c"), news(items, at(10), emptySet()).map(InboxItem::id))
        assertEquals(emptyList<InboxItem>(), news(items, at(30), emptySet()))
    }

    @Test
    fun `a kind the user turned off isn't`() {
        val items = parseInbox("""{"items":[${item("a", 10, kind = "failure")},${item("b", 11)}]}""")
        assertEquals(listOf("b"), news(items, 0, setOf("failure")).map(InboxItem::id))
    }

    @Test
    fun `an item reads as in the web app`() {
        assertEquals("Lead", parseInbox("""{"items":[${item("a", 10)}]}""").single().text)
    }

    @Test
    fun `a notification's tag names its item, and nothing else`() {
        assertEquals("0fbfb0b6-2719", itemOfTag(notificationTag("0fbfb0b6-2719")))
        assertNull(itemOfTag("page-1"))
        assertNull(itemOfTag("apex-inbox-../../x"))
        assertNull(itemOfTag("apex-inbox-a&b=c"))
    }
}
