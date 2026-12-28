package app.apexbuild.android

import java.time.Instant
import java.time.format.DateTimeParseException
import org.json.JSONObject

internal data class InboxItem(val id: String, val kind: String, val title: String, val text: String, val at: Long, val unread: Boolean)

/** What `GET /api/inbox` answers (`apps/web/src/lib/inbox/types.ts`), oldest first. */
internal fun parseInbox(body: String): List<InboxItem> {
    val items = JSONObject(body).getJSONArray("items")
    return (0 until items.length()).map(items::getJSONObject).map { item ->
        InboxItem(
            id = item.getString("id"),
            kind = item.optString("kind"),
            title = item.optString("title"),
            // As the web app words it (`showInboxNotification`).
            text = listOf(item.optString("from"), item.optString("preview")).filter(String::isNotEmpty).joinToString(" · "),
            at = try {
                Instant.parse(item.getString("when")).toEpochMilli()
            } catch (_: DateTimeParseException) {
                0
            },
            unread = item.optBoolean("unread"),
        )
    }.sortedBy(InboxItem::at)
}

/** The items to tell about: those that arrived after [since], by the server's clock. */
internal fun news(items: List<InboxItem>, since: Long, muted: Set<String>): List<InboxItem> =
    items.filter { it.unread && it.at > since && it.kind !in muted }

private val ITEM_ID = Regex("^[A-Za-z0-9-]{1,64}$")
private const val TAG_PREFIX = "apex-inbox-"

/** The tag of an item's notification, the web app's own: whoever shows it second replaces the first. */
internal fun notificationTag(item: String) = "$TAG_PREFIX$item"

internal fun itemOfTag(tag: String): String? = tag.takeIf { it.startsWith(TAG_PREFIX) }?.removePrefix(TAG_PREFIX)?.takeIf(ITEM_ID::matches)

/** The page of an item (`inboxHref` in `apps/web/src/lib/workspaces/links.ts`). */
internal fun inboxPath(item: String) = "/inbox?item=$item"
