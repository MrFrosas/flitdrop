package app.flitdrop.android

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

/** Ouvre un fichier reçu dans l'app de la personne. */
fun viewIntent(w: Work): Intent? {
    if (w.uri == null) return w.text?.trim()?.takeIf { w.kind == Kind.Link }?.let { Intent(Intent.ACTION_VIEW, Uri.parse(it)) }
    return Intent(Intent.ACTION_VIEW).setDataAndType(Uri.parse(w.uri), w.mime ?: "*/*").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
}

fun copy(context: Context, text: String) {
    context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Flitdrop", text))
    // Android 13 et plus montre déjà « Copié »
    if (Build.VERSION.SDK_INT < 33) Toast.makeText(context, R.string.copied, Toast.LENGTH_SHORT).show()
}

class Notifs(private val app: App) {
    private val nm = NotificationManagerCompat.from(app)

    init {
        val m = app.getSystemService(NotificationManager::class.java)
        fun ch(id: String, name: Int, importance: Int) = m.createNotificationChannel(NotificationChannel(id, app.words.getString(name), importance).apply { setShowBadge(importance > 2) })
        ch(WORK, R.string.n_ch_work, NotificationManager.IMPORTANCE_LOW)
        ch(GOT, R.string.n_ch_got, NotificationManager.IMPORTANCE_DEFAULT)
        ch(READY, R.string.n_ch_ready, NotificationManager.IMPORTANCE_MIN)
    }

    private fun base(ch: String) = NotificationCompat.Builder(app, ch).setSmallIcon(R.drawable.ic_stat).setColor(0xFF1458F5.toInt())
        .setContentIntent(PendingIntent.getActivity(app, 0, Intent(app, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE))

    /** Une seule notification pour tout ce qui est en route dans un sens. */
    fun progress(live: List<Work>): Notification {
        val w = live.firstOrNull()
        val bytes = live.sumOf { it.bytes }
        val total = live.sumOf { it.total }
        val b = base(WORK).setOngoing(true).setOnlyAlertOnce(true).setSilent(true).setCategory(Notification.CATEGORY_PROGRESS)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .addAction(0, app.words.getString(R.string.cancel), action(ActionReceiver.CANCEL, 1))
        if (w == null) return b.setContentTitle(app.words.getString(R.string.app_name)).setProgress(0, 0, true).build()
        b.setContentTitle(app.words.getString(if (w.incoming) R.string.n_receiving else R.string.n_sending, w.computer))
        val waiting = live.all { it.phase == Phase.Waiting }
        val parts = listOfNotNull(
            live.sumOf { it.count }.takeIf { it > 1 }?.let { app.words.getString(R.string.of_count, minOf(it, live.sumOf { x -> x.done } + 1), it) } ?: w.title,
            left(app.words, w.copy(bytes = bytes, total = total, rate = live.sumOf { it.rate })),
        )
        b.setContentText(if (waiting) app.words.getString(R.string.st_wait, w.computer) else parts.joinToString(" · "))
        val pct = if (total > 0) (bytes * 100 / total).toInt().coerceIn(0, 100) else 0
        b.setProgress(100, pct, waiting || total <= 0)
        if (!waiting) b.setRequestPromotedOngoing(true).setShortCriticalText("$pct%")
        return b.build()
    }

    fun ready(): Notification = base(READY).setOngoing(true).setSilent(true).setContentTitle(app.words.getString(R.string.n_ready)).setContentText(app.words.getString(R.string.n_ready_sub)).build()

    /** Fin d'un envoi : discret si tout est arrivé, clair sinon. Rien si l'app est à l'écran. */
    fun sent(w: Work) {
        if (app.visible.value || !w.phase.let { it == Phase.Done || it == Phase.Failed || it == Phase.Limit || it == Phase.Paused }) return
        val ok = w.phase == Phase.Done
        val b = base(if (ok) WORK else GOT).setAutoCancel(true)
            .setContentTitle(if (ok) app.words.getString(R.string.sheet_done, w.computer) else app.words.getString(R.string.n_stopped))
        val why = when (w.phase) {
            Phase.Done -> w.title
            Phase.Limit -> app.words.getString(R.string.st_limit)
            Phase.Paused -> app.words.getString(R.string.e_unreachable)
            else -> phrase(app.words, w.error)
        }
        b.setContentText(why).setStyle(NotificationCompat.BigTextStyle().bigText(why))
        if (ok) b.setTimeoutAfter(60_000)
        post(w.id.hashCode(), b.build())
    }

    /** « Reçu, ouvrir » : toucher ouvre le fichier ; un texte se copie. */
    fun received(w: Work) {
        if (app.visible.value) return
        val id = w.id.hashCode()
        val b = base(GOT).setAutoCancel(true).setGroup("got")
        if (w.text != null) {
            b.setContentTitle(app.words.getString(R.string.n_got_text, w.computer)).setContentText(w.text.take(200)).setStyle(NotificationCompat.BigTextStyle().bigText(w.text.take(1000)))
            val copy = action(ActionReceiver.COPY, id) { putExtra("text", w.text.take(100_000)).putExtra("id", id) }
            b.addAction(0, app.words.getString(R.string.copy), copy)
        } else b.setContentTitle(app.words.getString(R.string.n_got)).setContentText(w.title)
        viewIntent(w)?.let { b.setContentIntent(PendingIntent.getActivity(app, id, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)) }
        post(id, b.build())
        post(GROUP, base(GOT).setGroup("got").setGroupSummary(true).setAutoCancel(true).setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN).build())
    }

    fun update(id: Int, n: Notification) = post(id, n)
    fun dismiss(id: Int) = nm.cancel(id)

    private fun post(id: Int, n: Notification) {
        if (Build.VERSION.SDK_INT < 33 || app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) runCatching { nm.notify(id, n) }
    }

    private fun action(name: String, code: Int, more: Intent.() -> Unit = {}): PendingIntent =
        PendingIntent.getBroadcast(app, code, Intent(app, ActionReceiver::class.java).setAction(name).apply(more), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    companion object {
        const val SENDING = 1
        const val RECEIVING = 2
        private const val GROUP = 3
        private const val WORK = "work"
        private const val GOT = "got"
        private const val READY = "ready"
    }
}

/** « encore 2 min », quand on peut le dire. */
fun left(context: Context, w: Work): String? = when (val s = w.secondsLeft) {
    in 0..4 -> null
    in 5..59 -> context.getString(R.string.left_secs, (s / 5 * 5).toInt())
    in 60..36_000 -> context.getString(R.string.left_mins, ((s + 30) / 60).toInt())
    else -> null
}

private val PHRASES = mapOf(
    "e_code" to R.string.e_code, "e_tries" to R.string.e_tries, "e_old" to R.string.e_old, "e_refused" to R.string.e_refused, "e_too_big" to R.string.e_too_big,
    "e_disk" to R.string.e_disk, "e_disk_denied" to R.string.e_disk_denied, "e_phone_full" to R.string.e_phone_full, "e_read" to R.string.e_read, "e_empty" to R.string.e_empty,
    "e_gone" to R.string.e_gone, "e_save" to R.string.e_save, "e_unreachable" to R.string.e_unreachable, "removed" to R.string.removed,
)

fun phrase(context: Context, key: String?): String = context.getString(PHRASES[key] ?: R.string.e_generic)
