package app.apexbuild.android

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject

/**
 * A WebView on the server's web app, with the rules for where it may go. A [popup] is what the web
 * app opened in a new tab, a file for example. It shows only pages of the server and has no bridge.
 */
// MainActivity asks `problem` for the features first.
@SuppressLint("SetJavaScriptEnabled", "RequiresFeature")
internal class ServerPage(private val activity: Activity, private val server: String, private val popup: Boolean, private val host: Host) {
    interface Host {
        /** There is something to see. [away] is the host it is from, null for the server. */
        fun onShown(page: ServerPage, away: String?)

        fun onFailed(page: ServerPage, message: String)

        /** Its process is gone, or it has nothing to show: the page can't be used any more. */
        fun onGone(page: ServerPage)

        fun onMessage(message: JSONObject)

        fun openExternal(url: String)

        fun openPopup(transport: Message)

        fun refuseGoogle()

        fun chooseFiles(callback: ValueCallback<Array<Uri>>, multiple: Boolean, types: List<String>): Boolean

        fun download(url: String, disposition: String?, mime: String?)
    }

    val view = WebView(activity)

    /** Where the page is, or was before it failed. Only the server's own pages. */
    var url: String? = null
        private set

    private var failed = false

    // Read and written on the WebView's network thread too.
    @Volatile private var inFlow = false
    @Volatile private var startedAt: String? = null

    private var bridge: ScriptHandler? = null
    private var reply: JavaScriptReplyProxy? = null

    init {
        view.setBackgroundColor(activity.getColor(R.color.background))
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            setSupportMultipleWindows(true)
            userAgentString = namingPhone(userAgentString, Build.VERSION.RELEASE, Build.MODEL)
        }
        view.webViewClient = Client()
        view.webChromeClient = Chrome()
        view.setDownloadListener { url, _, disposition, mime, _ ->
            if (WebUrl.parse(url)?.origin == server) host.download(url, disposition, mime) else host.openExternal(url)
            // A tab that was only opened for the file.
            if (popup && this.url == null) host.onGone(this)
        }
        if (!popup) {
            WebViewCompat.addWebMessageListener(view, "apexAndroid", setOf(server)) { _, message, _, isMainFrame, proxy ->
                if (!isMainFrame) return@addWebMessageListener
                reply = proxy
                message.data?.let { host.onMessage(JSONObject(it)) }
            }
            setPermission(granted = Notifications.allowed(activity))
        }
    }

    fun load(url: String) {
        failed = false
        inFlow = false
        view.loadUrl(url)
    }

    /** For the page shown now and the next ones. */
    fun setPermission(granted: Boolean) {
        val value = if (granted) "granted" else "default"
        bridge?.remove()
        val script = activity.assets.open("bridge.js").bufferedReader().use { it.readText() }
        bridge = WebViewCompat.addDocumentStartJavaScript(view, script.replace("\"PERMISSION\"", "\"$value\""), setOf(server))
        send(JSONObject().put("type", "permission").put("value", value))
    }

    /** False when no page of the server has said anything yet: there is none to tell. */
    fun send(message: JSONObject): Boolean {
        val proxy = reply ?: return false
        proxy.postMessage(message.toString())
        return true
    }

    /**
     * The phone's back button: the web app closes what is open in front of its page (`apex-back` in
     * `apps/web/src/lib/mobile.ts`), else it is the page before. [leave] when there is none.
     */
    fun back(leave: () -> Unit) {
        var answered = false
        val go = { handled: Boolean ->
            if (!answered) {
                answered = true
                if (!handled) if (view.canGoBack()) view.goBack() else leave()
            }
        }
        if (failed || popup || WebUrl.parse(view.url.orEmpty())?.origin != server) return go(false)
        view.evaluateJavascript("!window.dispatchEvent(new CustomEvent('apex-back', { cancelable: true }))") { go(it == "true") }
        // A page that hangs mustn't hold the user.
        Handler(Looper.getMainLooper()).postDelayed({ go(false) }, 1000)
    }

    fun destroy() {
        reply = null
        view.stopLoading()
        view.destroy()
    }

    private fun fail(message: String) {
        failed = true
        host.onFailed(this, message)
    }

    private inner class Client : WebViewClient() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            if (request.isForMainFrame) {
                val url = request.url.toString()
                startedAt = url
                // A form the web app posts to GitHub. `shouldOverrideUrlLoading` only sees where it leads.
                if (request.method == "POST" && WebUrl.parse(url)?.let { startsFlow(it, server) } == true) inFlow = true
            }
            return null
        }

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (!request.isForMainFrame) return false
            val url = request.url.toString()
            val decision = decideNavigation(url, server, inFlow, startedAt.takeIf { request.isRedirect })
            if (decision == Decision.APP) return false
            if (decision == Decision.FLOW && !popup) {
                if (request.url.host == "accounts.google.com") {
                    host.refuseGoogle()
                    return true
                }
                inFlow = true
                return false
            }
            if (decision != Decision.BLOCK) host.openExternal(url)
            if (popup && this@ServerPage.url == null) host.onGone(this@ServerPage)
            return true
        }

        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
            if (WebUrl.parse(url)?.origin == server) inFlow = false
            // It is only in front of the page from now on, and draws nothing before. A download never gets here.
            if (popup) host.onShown(this@ServerPage, away = null)
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
            if (!failed && WebUrl.parse(url)?.origin == server) this@ServerPage.url = url
        }

        override fun onPageCommitVisible(view: WebView, url: String) {
            // Also called for the WebView's own page about an error.
            if (failed || popup) return
            val shown = WebUrl.parse(url) ?: return
            host.onShown(this@ServerPage, away = shown.host.takeIf { shown.origin != server })
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) fail(error.description.toString())
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            // A proxy in front of a server that is down. Other errors are pages of the server's own.
            if (request.isForMainFrame && response.statusCode in 502..504) {
                fail(activity.getString(R.string.answered, request.url.host, response.statusCode))
            }
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
            handler.cancel()
            // Not for one file from elsewhere in a page that works.
            val address = WebUrl.parse(error.url) ?: return
            if (address.origin == server || inFlow) fail(activity.getString(R.string.certificate, address.host))
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            host.onGone(this@ServerPage)
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
            if (!isUserGesture) return false
            host.openPopup(resultMsg)
            return true
        }

        override fun onCloseWindow(window: WebView) {
            if (popup) host.onGone(this@ServerPage)
        }

        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            val types = params.acceptTypes.flatMap { it.split(',') }.map(String::trim).filter(String::isNotEmpty)
            return host.chooseFiles(callback, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE, types)
        }
    }

    companion object {
        /** Whether this phone's WebView can't show the web app at all. */
        fun problem(activity: Activity): Boolean =
            WebViewCompat.getCurrentWebViewPackage(activity) == null ||
                !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
                !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT) ||
                isTooOld(WebSettings.getDefaultUserAgent(activity))
    }
}

/** The first Chromium with everything the web app calls: `Object.groupBy` came with 117, `URL.canParse` with 120. */
private const val OLDEST_CHROMIUM = 120

/** By its `User-Agent`: some phones have a WebView of their maker's, with other version numbers. */
internal fun isTooOld(agent: String): Boolean {
    val chromium = Regex("""Chrome/(\d+)""").find(agent)?.groupValues?.get(1)?.toIntOrNull() ?: return false
    return chromium < OLDEST_CHROMIUM
}

/**
 * A newer WebView calls every phone "K" in its `User-Agent`, as Chrome does. Its real name goes back
 * in: the desktop app lists a paired phone by it (`apps/server/src/server/devices.ts`).
 */
internal fun namingPhone(agent: String, release: String, model: String): String {
    val name = model.filter { it in ' '..'~' && it !in ";()" }.trim()
    return if (name.isEmpty()) agent else agent.replace("; Android 10; K;", "; Android $release; $name;")
}
