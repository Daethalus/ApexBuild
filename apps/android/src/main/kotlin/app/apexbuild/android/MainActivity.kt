package app.apexbuild.android

import android.Manifest
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Message
import android.os.SystemClock
import android.provider.MediaStore
import android.util.Base64
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.MimeTypeMap
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebView
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.addCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.net.toUri
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isVisible
import java.io.IOException
import kotlin.concurrent.thread
import org.json.JSONArray
import org.json.JSONObject

/** The web app of the server the user connected to. The first start asks for one ([ConnectActivity]). */
internal class MainActivity : ComponentActivity(), ServerPage.Host {
    private lateinit var store: Store
    private lateinit var server: String
    private lateinit var pages: FrameLayout
    private var main: ServerPage? = null
    private var popup: ServerPage? = null

    /** Where the page was whose process ended, and when that was. */
    private var lastUrl: String? = null
    private var goneAt = -60_000L

    private var choosing: ValueCallback<Array<Uri>>? = null

    private val askForNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) { answerAsk() }

    private val pickFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val several = result.data?.clipData?.let { clip -> (0 until clip.itemCount).map { clip.getItemAt(it).uri } }
        val files = several ?: listOfNotNull(result.data?.data)
        choosing?.onReceiveValue(files.filter { it.scheme == "content" }.toTypedArray())
        choosing = null
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        store = Store(this)
        val chosen = store.server
        if (chosen == null) {
            startActivity(Intent(this, ConnectActivity::class.java))
            return finish()
        }
        server = chosen
        setContentView(R.layout.main)
        fitSystemBars(findViewById(R.id.root))
        pages = findViewById(R.id.pages)
        findViewById<View>(R.id.away_close).setOnClickListener { openMain("$server/") }
        findViewById<View>(R.id.retry).setOnClickListener { retry() }
        findViewById<View>(R.id.other_server).setOnClickListener { connect() }
        onBackPressedDispatcher.addCallback(this) { back() }

        if (ServerPage.problem(this)) {
            showProblem(getString(R.string.webview_title), getString(R.string.webview_text))
            // Updating it ends the app, so there is nothing to try again.
            findViewById<View>(R.id.retry).isVisible = false
            return
        }
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        val opened = intent.takeIf { savedInstanceState == null }?.let(::openedItem)
        openMain(opened?.let { "$server${inboxPath(it)}" } ?: savedInstanceState?.getString(STATE_URL) ?: "$server/")
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val tag = intent.getStringExtra(Notifications.EXTRA_TAG) ?: return
        val path = openedItem(intent)?.let(::inboxPath)
        closePopup()
        // The page that showed it knows what a click does.
        val told = !problemShown() && main?.send(JSONObject().put("type", "click").put("tag", tag).put("path", path)) == true
        if (!told && path != null) openMain("$server$path")
    }

    private fun openedItem(intent: Intent) = intent.getStringExtra(Notifications.EXTRA_TAG)?.let(::itemOfTag)

    override fun onStart() {
        super.onStart()
        visible = true
        // A server that didn't answer may do now, and the page's process may be gone.
        if (this::server.isInitialized && !ServerPage.problem(this) && (main == null || problemShown())) retry()
    }

    override fun onResume() {
        super.onResume()
        // It may have been changed in the phone's settings.
        main?.setPermission(Notifications.allowed(this))
    }

    override fun onStop() {
        super.onStop()
        visible = false
        store.seenUntil = System.currentTimeMillis()
        // The sign-in is only written to the disk now and then.
        CookieManager.getInstance().flush()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        main?.url?.let { outState.putString(STATE_URL, it) }
    }

    override fun onDestroy() {
        super.onDestroy()
        choosing?.onReceiveValue(null)
        popup?.destroy()
        main?.destroy()
    }

    // ---- What is shown --------------------------------------------------------

    private fun openMain(url: String) {
        closePopup()
        val page = main ?: ServerPage(this, server, popup = false, host = this).also {
            main = it
            pages.addView(it.view, 0, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        }
        // In front of the page: one that is hidden never says that there is something to see.
        findViewById<View>(R.id.loading).isVisible = page.view.url == null || problemShown()
        findViewById<View>(R.id.problem).isVisible = false
        page.load(url)
    }

    private fun retry() = openMain(main?.url ?: lastUrl ?: "$server/")

    private fun problemShown() = findViewById<View>(R.id.problem).isVisible

    private fun showProblem(title: String, text: String) {
        findViewById<TextView>(R.id.problem_title).text = title
        findViewById<TextView>(R.id.problem_text).text = text
        findViewById<View>(R.id.loading).isVisible = false
        findViewById<View>(R.id.away).isVisible = false
        findViewById<View>(R.id.problem).isVisible = true
    }

    private fun back() {
        val shown = popup
        when {
            shown != null -> shown.back { closePopup() }
            main == null || problemShown() -> moveTaskToBack(true)
            // As the desktop app's window goes to the tray: the page stays as it is.
            else -> main?.back { moveTaskToBack(true) }
        }
    }

    private fun closePopup() {
        val closed = popup ?: return
        popup = null
        pages.removeView(closed.view)
        // Not in a callback of its own.
        pages.post { closed.destroy() }
    }

    private fun connect() = startActivity(Intent(this, ConnectActivity::class.java))

    // ---- ServerPage.Host ------------------------------------------------------

    override fun onShown(page: ServerPage, away: String?) {
        if (page === popup) {
            if (page.view.parent == null) {
                pages.addView(page.view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
            }
            return
        }
        if (page !== main) return
        findViewById<View>(R.id.loading).isVisible = false
        findViewById<View>(R.id.problem).isVisible = false
        findViewById<View>(R.id.away).isVisible = away != null
        findViewById<TextView>(R.id.away_host).text = away
    }

    override fun onFailed(page: ServerPage, message: String) {
        if (page === popup) return closePopup()
        if (page === main) showProblem(getString(R.string.unreachable_title), "$server\n$message")
    }

    override fun onGone(page: ServerPage) {
        if (page === popup) return closePopup()
        if (page !== main) return
        lastUrl = page.url
        main = null
        pages.removeView(page.view)
        page.destroy()
        // Android needed the memory. The page comes back with the user (`onStart`).
        if (!visible) return
        // One that ends again right away would go on like that forever.
        val now = SystemClock.elapsedRealtime()
        val again = now - goneAt < 60_000
        goneAt = now
        if (again) showProblem(getString(R.string.gone_title), getString(R.string.gone_text)) else retry()
    }

    override fun openPopup(transport: Message) {
        closePopup()
        val page = ServerPage(this, server, popup = true, host = this)
        popup = page
        (transport.obj as WebView.WebViewTransport).webView = page.view
        transport.sendToTarget()
    }

    override fun openExternal(url: String) {
        val intent = Intent(if (url.startsWith("mailto:", ignoreCase = true)) Intent.ACTION_SENDTO else Intent.ACTION_VIEW, url.toUri())
        if (intent.action == Intent.ACTION_VIEW) intent.addCategory(Intent.CATEGORY_BROWSABLE)
        try {
            startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            toast(getString(R.string.no_app))
        }
    }

    override fun refuseGoogle() {
        AlertDialog.Builder(this).setTitle(R.string.google_title).setMessage(R.string.google_text).setPositiveButton(R.string.ok, null).show()
    }

    override fun onMessage(message: JSONObject) {
        when (message.optString("type")) {
            "connect" -> connect()
            "ask" -> ask()
            "notify" -> {
                Notifications.show(this, message.getString("tag"), message.getString("title"), message.getString("body"))
                store.seenUntil = System.currentTimeMillis()
            }
            "close" -> Notifications.close(this, message.getString("tag"))
            "follow" -> {
                val muted = message.optJSONArray("muted") ?: JSONArray()
                store.follow(message.optBoolean("enabled"), (0 until muted.length()).map(muted::getString).toSet())
                if (store.notify) InboxJob.schedule(this) else InboxJob.cancel(this)
            }
            "save" -> save(message.getString("name"), message.getString("mime"), message.getString("data"))
        }
    }

    // ---- Notifications ----------------------------------------------------------

    private fun ask() {
        if (Build.VERSION.SDK_INT >= 33 && !Notifications.allowed(this)) askForNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
        else answerAsk()
    }

    private fun answerAsk() {
        val granted = Notifications.allowed(this)
        main?.setPermission(granted)
        main?.send(JSONObject().put("type", "answer").put("value", if (granted) "granted" else "denied"))
    }

    // ---- Files --------------------------------------------------------------------

    override fun chooseFiles(callback: ValueCallback<Array<Uri>>, multiple: Boolean, types: List<String>): Boolean {
        choosing?.onReceiveValue(null)
        choosing = callback
        val mimes = types.map { if (it.startsWith(".")) MimeTypeMap.getSingleton().getMimeTypeFromExtension(it.drop(1).lowercase()) else it }
        val intent = Intent(Intent.ACTION_GET_CONTENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*")
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
        // With one Android doesn't know, any file can be picked; the page checks them.
        if (mimes.isNotEmpty() && null !in mimes) intent.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toTypedArray())
        try {
            pickFiles.launch(intent)
        } catch (_: ActivityNotFoundException) {
            choosing = null
            toast(getString(R.string.no_app))
            return false
        }
        return true
    }

    /** With the sign-in, which only the WebView has. */
    override fun download(url: String, disposition: String?, mime: String?) {
        val name = safeFileName(dispositionName(disposition) ?: URLUtil.guessFileName(url, disposition, mime))
        val request = DownloadManager.Request(url.toUri())
            .setTitle(name)
            .setMimeType(mime)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
        CookieManager.getInstance().getCookie(url)?.let { request.addRequestHeader("Cookie", it) }
        getSystemService(DownloadManager::class.java).enqueue(request)
        toast(getString(R.string.downloading, name))
    }

    private fun save(name: String, mime: String, data: String) {
        val file = safeFileName(name)
        thread(name = "save") {
            val saved = try {
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, file)
                    put(MediaStore.Downloads.MIME_TYPE, mime.substringBefore(';').ifEmpty { "application/octet-stream" })
                }
                val target = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: throw IOException("No place for it.")
                contentResolver.openOutputStream(target)?.use { it.write(Base64.decode(data, Base64.DEFAULT)) } != null
            } catch (_: IOException) {
                false
            } catch (_: IllegalArgumentException) {
                false
            }
            runOnUiThread { toast(if (saved) getString(R.string.saved, file) else getString(R.string.save_failed)) }
        }
    }

    private fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_SHORT).show()

    companion object {
        private const val STATE_URL = "url"

        /** Whether the user has the app in front of them. Its page then follows the inbox. */
        @Volatile internal var visible = false
            private set
    }
}

/** Draws behind the system bars, in the pages' color, and keeps the content out of them and of the keyboard. */
internal fun ComponentActivity.fitSystemBars(root: View) {
    val dark = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT)
    enableEdgeToEdge(dark, dark)
    ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
        val taken = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
        view.setPadding(taken.left, taken.top, taken.right, taken.bottom)
        WindowInsetsCompat.CONSUMED
    }
}
