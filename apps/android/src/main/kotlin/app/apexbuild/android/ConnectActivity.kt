package app.apexbuild.android

import android.app.AlertDialog
import android.content.Intent
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.core.view.isVisible
import kotlin.concurrent.thread

/** Asks for the server, as the desktop app's dialog does (`apps/desktop/src/pages/connect.html`). */
internal class ConnectActivity : ComponentActivity() {
    private lateinit var store: Store
    private lateinit var input: EditText
    private lateinit var error: TextView
    private lateinit var submit: Button

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        store = Store(this)
        setContentView(R.layout.connect)
        fitSystemBars(findViewById(R.id.root))
        input = findViewById(R.id.url)
        error = findViewById(R.id.error)
        submit = findViewById(R.id.submit)

        if (savedInstanceState == null) input.setText(store.server)
        input.setOnEditorActionListener { _, action, _ ->
            (action == EditorInfo.IME_ACTION_GO).also { if (it) submit() }
        }
        submit.setOnClickListener { submit() }
        findViewById<View>(R.id.cancel).apply {
            isVisible = store.server != null
            setOnClickListener { finish() }
        }
        val recent = findViewById<ViewGroup>(R.id.recent)
        recent.isVisible = store.recent.isNotEmpty()
        for (origin in store.recent) {
            val button = LayoutInflater.from(this).inflate(R.layout.recent_server, recent, false) as Button
            button.text = origin
            button.setOnClickListener {
                input.setText(origin)
                submit()
            }
            recent.addView(button)
        }
    }

    private fun submit() {
        if (!submit.isEnabled) return
        error.text = null
        when (val typed = readServerUrl(input.text.toString())) {
            is Typed.Wrong -> error.text = typed.error
            is Typed.Address -> {
                val url = typed.url
                val known = url.origin in store.recent || url.host == "localhost" || url.host == "127.0.0.1"
                if (url.scheme == "https" || known || isTailnetHost(url.host)) connect(url.origin) else confirmInsecure(url)
            }
        }
    }

    private fun confirmInsecure(url: WebUrl) {
        AlertDialog.Builder(this)
            .setTitle(R.string.insecure_title)
            .setMessage(getString(R.string.insecure_text, url.origin))
            .setPositiveButton(R.string.connect_anyway) { _, _ -> connect(url.origin) }
            .setNegativeButton(R.string.cancel, null)
            .show()
    }

    /** Checks that an ApexBuild server answers there, then opens it. */
    private fun connect(origin: String) {
        submit.isEnabled = false
        submit.setText(R.string.connecting)
        thread(name = "connect") {
            val probe = probeServer(origin)
            runOnUiThread {
                if (isDestroyed || isFinishing) return@runOnUiThread
                submit.isEnabled = true
                submit.setText(R.string.connect)
                when (probe) {
                    is Probe.Failed -> error.text = probe.error
                    is Probe.Found -> open(probe.origin)
                }
            }
        }
    }

    private fun open(origin: String) {
        if (origin != store.server) {
            InboxJob.cancel(this)
            Notifications.closeAll(this)
            store.connect(origin)
        }
        // A new page, also when it is the same server: this is how one leaves a page that doesn't work.
        startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
    }
}
