package com.recodeai.android

import android.Manifest
import android.app.DownloadManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.webkit.CookieManager
import android.webkit.URLUtil
import androidx.core.content.ContextCompat

/**
 * Handles native Android file downloads for reconstructed ZIP bundles, reports, and single files
 * using DownloadManager so large downloads run reliably in the background with system progress
 * notifications and resume support.
 */
class NativeDownloadHandler(
    private val context: Context,
    private val configStore: ServerConfigStore,
    private val onStatusMessage: (String) -> Unit
) {

    private val activeDownloadIds = mutableSetOf<Long>()
    private var receiverRegistered = false

    private val completionReceiver = object : BroadcastReceiver() {
        override fun onReceive(ctx: Context?, intent: Intent?) {
            if (intent?.action != DownloadManager.ACTION_DOWNLOAD_COMPLETE) return
            val id = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1L)
            if (id == -1L || !activeDownloadIds.remove(id)) return

            val dm = context.getSystemService(Context.DOWNLOAD_SERVICE) as? DownloadManager ?: return
            val query = DownloadManager.Query().setFilterById(id)
            dm.query(query)?.use { cursor ->
                if (!cursor.moveToFirst()) return
                val statusIdx = cursor.getColumnIndex(DownloadManager.COLUMN_STATUS)
                val titleIdx = cursor.getColumnIndex(DownloadManager.COLUMN_TITLE)
                val status = if (statusIdx >= 0) cursor.getInt(statusIdx) else -1
                val title = if (titleIdx >= 0) cursor.getString(titleIdx) else "Export"
                when (status) {
                    DownloadManager.STATUS_SUCCESSFUL ->
                        onStatusMessage("Saved to Downloads: $title")
                    DownloadManager.STATUS_FAILED ->
                        onStatusMessage("Download failed: $title")
                }
            }
        }
    }

    fun register() {
        if (receiverRegistered) return
        val filter = IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE)
        ContextCompat.registerReceiver(
            context,
            completionReceiver,
            filter,
            ContextCompat.RECEIVER_NOT_EXPORTED
        )
        receiverRegistered = true
    }

    fun unregister() {
        if (!receiverRegistered) return
        runCatching { context.unregisterReceiver(completionReceiver) }
        receiverRegistered = false
    }

    fun hasLegacyStorageWritePermission(): Boolean =
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ||
            ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.WRITE_EXTERNAL_STORAGE
            ) == PackageManager.PERMISSION_GRANTED

    fun enqueueDownload(
        rawUrl: String,
        userAgent: String? = null,
        contentDisposition: String? = null,
        mimeType: String? = null,
        suggestedFilename: String? = null
    ): Boolean {
        if (!hasLegacyStorageWritePermission()) {
            onStatusMessage("Storage permission is required to save downloads on Android 8-9.")
            return false
        }

        val resolvedUrl = configStore.resolveAgainstBackend(rawUrl)
        if (resolvedUrl == null || !configStore.isAllowedDownloadUrl(resolvedUrl)) {
            onStatusMessage("Blocked download from untrusted origin.")
            return false
        }

        val dm = context.getSystemService(Context.DOWNLOAD_SERVICE) as? DownloadManager
        if (dm == null) {
            onStatusMessage("Android DownloadManager is unavailable on this device.")
            return false
        }

        val guessed = suggestedFilename?.takeIf { it.isNotBlank() }
            ?: URLUtil.guessFileName(resolvedUrl, contentDisposition, mimeType)
        val safeFilename = sanitizeFilename(guessed)
        val safeMime = mimeType?.takeIf { it.isNotBlank() } ?: inferMimeType(safeFilename)

        return try {
            val request = DownloadManager.Request(Uri.parse(resolvedUrl)).apply {
                setTitle(safeFilename)
                setDescription("ReCode AI export")
                setMimeType(safeMime)
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                setAllowedOverMetered(true)
                setAllowedOverRoaming(true)

                // Forward session cookies only to same-origin backend URLs (never leak cookies to GCS)
                if (configStore.isSameBackendOrigin(resolvedUrl)) {
                    val cookies = CookieManager.getInstance().getCookie(resolvedUrl)
                    if (!cookies.isNullOrBlank()) {
                        addRequestHeader("Cookie", cookies)
                    }
                }
                if (!userAgent.isNullOrBlank()) {
                    addRequestHeader("User-Agent", userAgent)
                }

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "ReCodeAI/$safeFilename")
                } else {
                    setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, safeFilename)
                }
            }

            val downloadId = dm.enqueue(request)
            activeDownloadIds.add(downloadId)
            onStatusMessage("Downloading $safeFilename…")
            true
        } catch (err: SecurityException) {
            onStatusMessage("Storage permission denied while starting download: ${err.message ?: "access denied"}")
            false
        } catch (err: Exception) {
            onStatusMessage("Unable to start download: ${err.message ?: "unexpected error"}")
            false
        }
    }

    private fun sanitizeFilename(raw: String): String {
        val base = raw.substringAfterLast('/').substringAfterLast('\\').trim()
        val cleaned = base.replace(Regex("[^a-zA-Z0-9._-]"), "_").trim('.')
        return cleaned.ifEmpty { "recode_export.zip" }.take(128)
    }

    private fun inferMimeType(filename: String): String = when {
        filename.endsWith(".zip", ignoreCase = true) -> "application/zip"
        filename.endsWith(".apk", ignoreCase = true) -> "application/vnd.android.package-archive"
        filename.endsWith(".json", ignoreCase = true) -> "application/json"
        filename.endsWith(".md", ignoreCase = true) -> "text/markdown"
        filename.endsWith(".xml", ignoreCase = true) -> "application/xml"
        filename.endsWith(".txt", ignoreCase = true) -> "text/plain"
        else -> "application/octet-stream"
    }
}
