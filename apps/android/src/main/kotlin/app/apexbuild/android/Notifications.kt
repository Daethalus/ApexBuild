package app.apexbuild.android

import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

internal object Notifications {
    private const val CHANNEL = "inbox"
    private const val ID = 1
    private const val MAX_TEXT = 1000

    /** The tag of the notification that was opened, in the intent it starts the app with. */
    const val EXTRA_TAG = "tag"

    fun allowed(context: Context) = NotificationManagerCompat.from(context).areNotificationsEnabled()

    @SuppressLint("MissingPermission") // `allowed` asks for it too.
    fun show(context: Context, tag: String, title: String, text: String) {
        val manager = NotificationManagerCompat.from(context)
        if (!manager.areNotificationsEnabled()) return
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, context.getString(R.string.inbox_channel), NotificationManager.IMPORTANCE_HIGH).apply {
                description = context.getString(R.string.inbox_channel_text)
            },
        )
        val open = Intent(context, MainActivity::class.java)
            // Two intents that only differ in an extra are one to Android.
            .setAction("open:$tag")
            .putExtra(EXTRA_TAG, tag)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val body = text.take(MAX_TEXT)
        val notification = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title.take(MAX_TEXT))
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
            .setAutoCancel(true)
            // The page and InboxJob may both find the same item.
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .build()
        manager.notify(tag, ID, notification)
    }

    fun close(context: Context, tag: String) = NotificationManagerCompat.from(context).cancel(tag, ID)

    fun closeAll(context: Context) = NotificationManagerCompat.from(context).cancelAll()
}
