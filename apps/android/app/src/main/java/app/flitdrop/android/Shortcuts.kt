package app.flitdrop.android

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Shader
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat

fun artOf(platform: String): Int = when (platform) {
    "mac" -> R.drawable.art_mac
    "linux" -> R.drawable.art_linux
    else -> R.drawable.art_windows
}

/** Partage direct : les ordinateurs reliés dans la rangée du haut du menu Partager. */
object Shortcuts {
    private const val CATEGORY = "app.flitdrop.android.COMPUTER"

    fun publish(context: Context, computers: List<Computer>) {
        runCatching {
            ShortcutManagerCompat.setDynamicShortcuts(context, computers.take(4).mapIndexed { i, c ->
                ShortcutInfoCompat.Builder(context, c.id).setShortLabel(c.label).setLongLabel(c.label).setRank(i).setLongLived(true)
                    .setCategories(setOf(CATEGORY)).setIcon(icon(context, c.platform))
                    .setIntent(Intent(context, MainActivity::class.java).setAction(Intent.ACTION_VIEW).putExtra("computer", c.id)).build()
            })
            ShortcutManagerCompat.getShortcuts(context, ShortcutManagerCompat.FLAG_MATCH_CACHED or ShortcutManagerCompat.FLAG_MATCH_PINNED)
                .map { it.id }.filter { id -> computers.none { it.id == id } }.let { if (it.isNotEmpty()) ShortcutManagerCompat.removeLongLivedShortcuts(context, it) }
        }
    }

    fun used(context: Context, id: String) { runCatching { ShortcutManagerCompat.reportShortcutUsed(context, id) } }

    private fun icon(context: Context, platform: String): IconCompat {
        val n = 324
        val bmp = Bitmap.createBitmap(n, n, Bitmap.Config.ARGB_8888)
        val c = Canvas(bmp)
        c.drawPaint(Paint().apply { shader = LinearGradient(0f, 0f, n * .4f, n.toFloat(), 0xFF1553D8.toInt(), 0xFF0A2188.toInt(), Shader.TileMode.CLAMP) })
        val art = BitmapFactory.decodeResource(context.resources, artOf(platform))
        c.drawBitmap(art, null, RectF(n * .24f, n * .24f, n * .76f, n * .76f), Paint(Paint.FILTER_BITMAP_FLAG))
        return IconCompat.createWithAdaptiveBitmap(bmp)
    }
}
