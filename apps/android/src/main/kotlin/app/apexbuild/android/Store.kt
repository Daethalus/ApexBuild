package app.apexbuild.android

import android.content.Context
import androidx.core.content.edit

/** The app's own few settings. The sign-in is a cookie of the WebView. */
internal class Store(context: Context) {
    private val preferences = context.applicationContext.getSharedPreferences("apexbuild", Context.MODE_PRIVATE)

    /** The origin of the server the app shows. */
    val server: String? get() = preferences.getString("server", null)

    /** Origins of servers connected to, newest first. */
    val recent: List<String> get() = preferences.getString("recent", null)?.split('\n').orEmpty()

    /** What the server's page last said about notifications (`followInbox` in assets/bridge.js). */
    val notify: Boolean get() = preferences.getBoolean("notify", false)
    val muted: Set<String> get() = preferences.getStringSet("muted", null).orEmpty()

    /** Until when, by the phone's clock, the user knows what is in the inbox. */
    var seenUntil: Long
        get() = preferences.getLong("seenUntil", 0)
        set(value) = preferences.edit { putLong("seenUntil", value) }

    fun connect(origin: String) {
        val servers = listOf(origin) + recent.filter { it != origin }
        preferences.edit {
            putString("server", origin)
            putString("recent", servers.take(MAX_RECENT).joinToString("\n"))
            // Its page says what it wants.
            remove("notify")
            remove("muted")
        }
    }

    fun follow(enabled: Boolean, muted: Set<String>) = preferences.edit {
        putBoolean("notify", enabled)
        putStringSet("muted", muted)
    }

    private companion object {
        const val MAX_RECENT = 5
    }
}
