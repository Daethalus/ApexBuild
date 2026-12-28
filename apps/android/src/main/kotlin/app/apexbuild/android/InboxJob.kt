package app.apexbuild.android

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.util.Log
import android.webkit.CookieManager
import kotlin.concurrent.thread

/**
 * Looks into the inbox while the app is closed. In the open app its page does that, every half a
 * minute; Android soon stops the page of one in the background, and lets a job like this run about
 * every 15 minutes at most. Telling at once would need a push service between the server and the phone.
 */
internal class InboxJob : JobService() {
    @Volatile private var stopped = false

    override fun onStartJob(params: JobParameters): Boolean {
        val store = Store(this)
        val server = store.server
        if (server == null || !store.notify || !Notifications.allowed(this)) {
            cancel(this)
            return false
        }
        if (MainActivity.visible) return false
        val cookie = CookieManager.getInstance().getCookie(server)
        thread(name = "inbox") {
            val retry = !check(store, server, cookie)
            if (!stopped) jobFinished(params, retry)
        }
        return true
    }

    /** False when the server couldn't be asked. */
    private fun check(store: Store, server: String, cookie: String?): Boolean {
        val now = System.currentTimeMillis()
        val answer = try {
            get("$server/api/inbox", cookie)
        } catch (error: java.io.IOException) {
            Log.i(TAG, "The inbox could not be read: $error")
            return false
        }
        // Signed out. The page asks for the job again after the next sign-in.
        if (answer.status == 401) cancel(this)
        if (answer.status != 200) return true
        val ahead = if (answer.date > 0) answer.date - now else 0
        val items = try {
            news(parseInbox(answer.body), store.seenUntil + ahead, store.muted)
        } catch (error: org.json.JSONException) {
            Log.w(TAG, "The inbox could not be understood: $error")
            return true
        }
        // The user may have opened the app or changed the server in the meantime.
        if (stopped || MainActivity.visible || store.server != server) return true
        for (item in items) Notifications.show(this, notificationTag(item.id), item.title, item.text)
        store.seenUntil = now
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        stopped = true
        return true
    }

    companion object {
        private const val TAG = "InboxJob"
        private const val ID = 1
        private const val EVERY_MS = 15 * 60 * 1000L

        fun schedule(context: Context) {
            val scheduler = context.getSystemService(JobScheduler::class.java)
            // Scheduling it again would start its time again.
            if (scheduler.getPendingJob(ID) != null) return
            scheduler.schedule(
                JobInfo.Builder(ID, ComponentName(context, InboxJob::class.java))
                    .setPeriodic(EVERY_MS)
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .setPersisted(true)
                    .build(),
            )
        }

        fun cancel(context: Context) = context.getSystemService(JobScheduler::class.java).cancel(ID)
    }
}
