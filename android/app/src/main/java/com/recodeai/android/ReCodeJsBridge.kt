package com.recodeai.android

import android.os.Build
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Secure JavaScript-to-Kotlin bridge exposed to the React UI as `window.ReCodeNative`.
 *
 * Every sensitive call verifies on the main thread that the WebView's currently loaded URL
 * matches the configured ReCode AI backend origin before executing any native operation.
 */
class ReCodeJsBridge(
    private val webView: WebView,
    private val configStore: ServerConfigStore,
    private val localStorage: LocalDeviceStorage,
    private val onDownloadRequested: (url: String, filename: String?, mimeType: String?) -> Boolean,
    private val onOpenServerSettings: () -> Unit,
    private val onShowToast: (String) -> Unit,
    private val onShareText: (title: String, text: String) -> Unit
) {

    private val mainHandler = Handler(Looper.getMainLooper())

    private fun isTrustedCallerOrigin(): Boolean {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return configStore.isSameBackendOrigin(webView.url)
        }
        val holder = java.util.concurrent.atomic.AtomicBoolean(false)
        val latch = CountDownLatch(1)
        mainHandler.post {
            try {
                holder.set(configStore.isSameBackendOrigin(webView.url))
            } finally {
                latch.countDown()
            }
        }
        if (!latch.await(500, TimeUnit.MILLISECONDS)) {
            return false
        }
        return holder.get()
    }

    @JavascriptInterface
    fun getAppInfo(): String {
        if (!isTrustedCallerOrigin()) return "{}"
        return JSONObject().apply {
            put("platform", "android")
            put("bridgeVersion", BRIDGE_VERSION)
            put("appVersion", BuildConfig.VERSION_NAME)
            put("versionCode", BuildConfig.VERSION_CODE)
            put("androidApi", Build.VERSION.SDK_INT)
            put("debug", BuildConfig.DEBUG)
        }.toString()
    }

    @JavascriptInterface
    fun getBackendUrl(): String {
        if (!isTrustedCallerOrigin()) return ""
        return configStore.getBackendUrl().orEmpty()
    }

    @JavascriptInterface
    fun downloadFile(url: String?, filename: String?, mimeType: String?): Boolean {
        if (!isTrustedCallerOrigin()) return false
        val safeUrl = url?.trim()?.take(MAX_URL_LENGTH) ?: return false
        if (safeUrl.isEmpty()) return false
        val safeName = filename?.trim()?.take(128)
        val safeMime = mimeType?.trim()?.take(100)
        mainHandler.post {
            onDownloadRequested(safeUrl, safeName, safeMime)
        }
        return true
    }

    @JavascriptInterface
    fun openServerSettings() {
        if (!isTrustedCallerOrigin()) return
        mainHandler.post { onOpenServerSettings() }
    }

    @JavascriptInterface
    fun showToast(message: String?) {
        if (!isTrustedCallerOrigin()) return
        val clean = message?.trim()?.take(MAX_TOAST_LENGTH) ?: return
        if (clean.isEmpty()) return
        mainHandler.post { onShowToast(clean) }
    }

    @JavascriptInterface
    fun shareText(title: String?, text: String?) {
        if (!isTrustedCallerOrigin()) return
        val cleanText = text?.trim()?.take(MAX_SHARE_LENGTH) ?: return
        if (cleanText.isEmpty()) return
        val cleanTitle = title?.trim()?.take(120).orEmpty().ifEmpty { "ReCode AI" }
        mainHandler.post { onShareText(cleanTitle, cleanText) }
    }

    @JavascriptInterface
    fun getStorageStats(): String {
        if (!isTrustedCallerOrigin()) return "{}"
        return localStorage.getStats().toJson().toString()
    }

    @JavascriptInterface
    fun checkStorageForUpload(fileSizeBytes: Long, estimatedExtractedBytes: Long): String {
        if (!isTrustedCallerOrigin()) {
            return JSONObject().apply {
                put("ok", false)
                put("reason", "Untrusted origin.")
            }.toString()
        }
        return localStorage.checkSpaceForUpload(fileSizeBytes, estimatedExtractedBytes).toJson().toString()
    }

    @JavascriptInterface
    fun listLocalProjects(): String {
        if (!isTrustedCallerOrigin()) return "[]"
        return localStorage.listLocalProjects().toString()
    }

    @JavascriptInterface
    fun clearTempCache(): String {
        if (!isTrustedCallerOrigin()) return "{}"
        return localStorage.clearTemporaryCacheOnly().toString()
    }

    companion object {
        const val JS_OBJECT_NAME = "ReCodeNative"
        const val BRIDGE_VERSION = 1
        private const val MAX_URL_LENGTH = 4096
        private const val MAX_TOAST_LENGTH = 200
        private const val MAX_SHARE_LENGTH = 16_384
    }
}
