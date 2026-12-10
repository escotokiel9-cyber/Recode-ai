package com.recodeai.android

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import androidx.activity.result.ActivityResult

/**
 * Integrates native Android Storage Access Framework (ACTION_OPEN_DOCUMENT) with the existing
 * React <input type="file"> element for selecting APK, ZIP, JAR, DEX, SO, and binary files.
 * Guarantees pending ValueCallback instances are always resolved to avoid freezing future picks.
 */
class ReCodeWebChromeClient(
    private val launchFilePicker: (Intent) -> Unit,
    private val onProgressChangedCb: (Int) -> Unit
) : WebChromeClient() {

    private var pendingCallback: ValueCallback<Array<Uri>>? = null

    override fun onProgressChanged(view: WebView?, newProgress: Int) {
        super.onProgressChanged(view, newProgress)
        onProgressChangedCb(newProgress.coerceIn(0, 100))
    }

    override fun onShowFileChooser(
        webView: WebView?,
        filePathCallback: ValueCallback<Array<Uri>>?,
        fileChooserParams: FileChooserParams?
    ): Boolean {
        // Cancel any stale callback before opening a new picker session
        cancelPending()
        if (filePathCallback == null) return false
        pendingCallback = filePathCallback

        val allowMultiple = fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            // Use "*/*" base type so Android never disables .apk / .dex / .so / .class files
            // whose MIME mapping varies across OEM file managers.
            type = "*/*"
            putExtra(Intent.EXTRA_MIME_TYPES, SUPPORTED_MIME_TYPES)
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, allowMultiple)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }

        return try {
            launchFilePicker(intent)
            true
        } catch (_: Exception) {
            cancelPending()
            false
        }
    }

    fun handlePickerResult(result: ActivityResult) {
        val callback = pendingCallback ?: return
        pendingCallback = null

        if (result.resultCode != Activity.RESULT_OK || result.data == null) {
            callback.onReceiveValue(null)
            return
        }

        val data = result.data!!
        val uris = mutableListOf<Uri>()

        val clipData = data.clipData
        if (clipData != null && clipData.itemCount > 0) {
            for (i in 0 until clipData.itemCount) {
                clipData.getItemAt(i)?.uri?.let { uris.add(it) }
            }
        } else {
            data.data?.let { uris.add(it) }
        }

        callback.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }

    fun cancelPending() {
        pendingCallback?.onReceiveValue(null)
        pendingCallback = null
    }

    companion object {
        private val SUPPORTED_MIME_TYPES = arrayOf(
            "application/vnd.android.package-archive", // .apk
            "application/zip",                         // .zip
            "application/x-zip-compressed",
            "application/java-archive",                // .jar
            "application/octet-stream",                // .dex, .so, .class, raw binaries
            "text/xml",                                // .xml
            "application/xml",
            "text/plain",                              // .java, .kt, .txt, reports
            "*/*"                                      // fallback for OEM providers
        )
    }
}
