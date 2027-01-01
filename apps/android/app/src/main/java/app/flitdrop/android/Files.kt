package app.flitdrop.android

import android.content.ContentResolver
import android.content.ContentValues
import android.content.Context
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.webkit.MimeTypeMap
import java.io.Closeable
import java.io.File
import java.io.IOException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** Part de la mémoire de l'app laissée aux tampons (de 48 Mo sur un petit téléphone à 512 Mo et plus). */
val bufferBudget: Long = Runtime.getRuntime().maxMemory() / 3

class ReadFailed(val code: String) : IOException(code)

data class Meta(val name: String, val mime: String, val modified: Long)

/** Un fichier partagé, lu par morceaux à n'importe quel endroit (donc plusieurs à la fois). */
class Source private constructor(private val pfd: ParcelFileDescriptor, val size: Long, private val temp: File?) : Closeable {

    fun read(buf: ByteArray, at: Long, len: Int) {
        var got = 0
        while (got < len) {
            val n = try {
                Os.pread(pfd.fileDescriptor, buf, got, len - got, at + got)
            } catch (e: ErrnoException) {
                throw ReadFailed("e_read")
            }
            if (n <= 0) throw ReadFailed("e_read")
            got += n
        }
    }

    override fun close() {
        runCatching { pfd.close() }
        temp?.delete()
    }

    companion object {
        /** Une autre app ne doit pas pouvoir nous faire envoyer nos propres fichiers privés. */
        fun acceptable(context: Context, uri: Uri): Boolean = uri.scheme == ContentResolver.SCHEME_CONTENT && uri.authority?.startsWith(context.packageName) != true

        fun meta(context: Context, uri: Uri): Meta {
            val cr = context.contentResolver
            val mime = runCatching { cr.getType(uri) }.getOrNull()?.takeIf { '*' !in it } ?: "application/octet-stream"
            var name = ""
            var modified = 0L
            runCatching {
                cr.query(uri, null, null, null, null)?.use { c ->
                    if (c.moveToFirst()) {
                        fun long(col: String) = c.getColumnIndex(col).let { if (it >= 0 && !c.isNull(it)) c.getLong(it) else 0L }
                        c.getColumnIndex(OpenableColumns.DISPLAY_NAME).let { if (it >= 0) name = c.getString(it).orEmpty() }
                        modified = long("datetaken").takeIf { it > 0 } ?: long("last_modified").takeIf { it > 0 } ?: (long("date_modified") * 1000)
                    }
                }
            }
            name = name.substringAfterLast('/').ifBlank { uri.lastPathSegment?.substringAfterLast('/')?.take(80).orEmpty() }.ifBlank { "Flitdrop" }
            if ('.' !in name) MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)?.let { name += ".$it" }
            // le sélecteur de photos d'Android cache le vrai nom et donne « 1000012.jpg »
            if (Regex("\\d+\\.\\w+").matches(name) && modified > 0 && (mime.startsWith("image/") || mime.startsWith("video/")))
                name = (if (mime.startsWith("image/")) "Photo " else "Video ") + SimpleDateFormat("yyyy-MM-dd HH.mm.ss", Locale.ROOT).format(Date(modified)) + "." + name.substringAfterLast('.')
            return Meta(name, mime, modified)
        }

        fun open(context: Context, uri: String?, path: String?): Source {
            if (path != null) return of(ParcelFileDescriptor.open(File(path), ParcelFileDescriptor.MODE_READ_ONLY), null)
            val u = Uri.parse(uri)
            val pfd = try {
                context.contentResolver.openFileDescriptor(u, "r")
            } catch (e: Exception) {
                null
            }
            if (pfd != null && regular(pfd)) return of(pfd, null)
            pfd?.close()
            // document créé à la volée par l'autre app (Drive, messagerie) : sa
            // taille n'est connue qu'une fois lu en entier
            val temp = File(File(context.cacheDir, "out").apply { mkdirs() }, randomToken())
            try {
                copyTo(context, u, temp)
            } catch (e: Exception) {
                temp.delete()
                throw ReadFailed(if (full(e)) "e_phone_full" else "e_read")
            }
            return of(ParcelFileDescriptor.open(temp, ParcelFileDescriptor.MODE_READ_ONLY), temp)
        }

        fun copyTo(context: Context, uri: Uri, to: File) {
            (context.contentResolver.openInputStream(uri) ?: throw IOException()).use { i -> to.outputStream().use { i.copyTo(it, 1 shl 16) } }
        }

        private fun of(pfd: ParcelFileDescriptor, temp: File?): Source {
            val s = Source(pfd, pfd.statSize, temp)
            if (s.size <= 0) {
                s.close()
                throw ReadFailed("e_empty")
            }
            return s
        }

        private fun regular(p: ParcelFileDescriptor) = p.statSize > 0 && runCatching { OsConstants.S_ISREG(Os.fstat(p.fileDescriptor).st_mode) }.getOrDefault(false)
    }
}

fun full(e: Throwable?): Boolean = generateSequence(e) { it.cause }.any { (it as? ErrnoException)?.errno == OsConstants.ENOSPC || it.message?.contains("ENOSPC") == true }

/**
 * Fichier en cours de réception. Photos et vidéos vont dans la galerie, le
 * reste dans Téléchargements/Flitdrop. Invisible des autres apps tant qu'il
 * n'est pas complet (Android 10 et plus).
 */
class Incoming private constructor(
    private val context: Context, private val pfd: ParcelFileDescriptor, private val pending: Uri?, private val part: File?, private val target: File?, private val mime: String,
) {
    fun write(buf: ByteArray, len: Int, at: Long) {
        var done = 0
        while (done < len) done += Os.pwrite(pfd.fileDescriptor, buf, done, len - done, at + done)
    }

    /** Terminé : le fichier devient visible. Rend de quoi l'ouvrir. */
    fun commit(): Uri {
        runCatching { Os.fsync(pfd.fileDescriptor) }
        pfd.close()
        if (pending != null) {
            context.contentResolver.update(pending, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
            return pending
        }
        val final = free(target!!)
        if (!part!!.renameTo(final)) throw IOException("rename")
        return scan(context, final, mime)
    }

    fun discard() {
        runCatching { pfd.close() }
        pending?.let { runCatching { context.contentResolver.delete(it, null, null) } }
        part?.delete()
    }

    companion object {
        fun create(context: Context, rawName: String, rawMime: String?): Incoming {
            val name = rawName.replace(Regex("[\\\\/:*?\"<>|\\x00-\\x1f]"), "_").trim('.', ' ').takeLast(120).ifBlank { "Flitdrop" }
            val mime = rawMime?.takeIf { '/' in it && it != "application/octet-stream" }
                ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"
            if (Build.VERSION.SDK_INT >= 29) {
                val media = when {
                    mime.startsWith("image/") -> MediaStore.Images.Media.EXTERNAL_CONTENT_URI to Environment.DIRECTORY_PICTURES
                    mime.startsWith("video/") -> MediaStore.Video.Media.EXTERNAL_CONTENT_URI to Environment.DIRECTORY_MOVIES
                    else -> null
                }
                // un format que la galerie refuse (RAW, SVG…) va dans Téléchargements
                for ((where, dir) in listOfNotNull(media, MediaStore.Downloads.EXTERNAL_CONTENT_URI to Environment.DIRECTORY_DOWNLOADS)) {
                    val uri = runCatching {
                        context.contentResolver.insert(where, ContentValues().apply {
                            put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                            put(MediaStore.MediaColumns.MIME_TYPE, mime)
                            put(MediaStore.MediaColumns.RELATIVE_PATH, "$dir/Flitdrop")
                            put(MediaStore.MediaColumns.IS_PENDING, 1)
                        })
                    }.getOrNull() ?: continue
                    val pfd = context.contentResolver.openFileDescriptor(uri, "rw") ?: continue
                    return Incoming(context, pfd, uri, null, null, mime)
                }
                throw IOException("MediaStore")
            }
            // Android 8 et 9 : dossier public, avec l'autorisation d'écrire
            val kind = if (mime.startsWith("image/") || mime.startsWith("video/")) Environment.DIRECTORY_PICTURES else Environment.DIRECTORY_DOWNLOADS
            @Suppress("DEPRECATION") val dir = File(Environment.getExternalStoragePublicDirectory(kind), "Flitdrop").apply { mkdirs() }
            val part = File(dir, ".${randomToken(6)}.part")
            val pfd = ParcelFileDescriptor.open(part, ParcelFileDescriptor.MODE_READ_WRITE or ParcelFileDescriptor.MODE_CREATE)
            return Incoming(context, pfd, null, part, File(dir, name), mime)
        }

        private fun free(f: File): File {
            if (!f.exists()) return f
            val dot = f.name.lastIndexOf('.').let { if (it <= 0) f.name.length else it }
            return generateSequence(2) { it + 1 }.map { File(f.parentFile, "${f.name.take(dot)} ($it)${f.name.drop(dot)}") }.first { !it.exists() }
        }

        private fun scan(context: Context, f: File, mime: String): Uri {
            val latch = java.util.concurrent.CountDownLatch(1)
            var uri: Uri? = null
            MediaScannerConnection.scanFile(context, arrayOf(f.path), arrayOf(mime)) { _, u -> uri = u; latch.countDown() }
            latch.await(10, java.util.concurrent.TimeUnit.SECONDS)
            return uri ?: Uri.EMPTY
        }
    }
}
