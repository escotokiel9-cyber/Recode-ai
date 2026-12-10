package com.recodeai.android

import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslError
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient

/**
 * Security-hardened WebViewClient that keeps navigation inside the configured ReCode AI origin,
 * opens external HTTPS links in the system browser, cancels untrusted SSL certificates,
 * and forwards main-frame loading/error states to MainActivity.
 */
class ReCodeWebViewClient(
    private val configStore: ServerConfigStore,
    private val onPageStartedCb: (String) -> Unit,
    private val onPageFinishedCb: (String) -> Unit,
    private val onLoadErrorCb: (title: String, detail: String) -> Unit,
    private val onExternalLinkCb: (Intent) -> Unit
) : WebViewClient() {

    private var mainFrameFailed = false

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        val url = request.url?.toString() ?: return true
        val scheme = request.url?.scheme?.lowercase() ?: return true

        // Block dangerous schemes (file://, javascript:, content:// navigation, intent://)
        if (scheme != "http" && scheme != "https") {
            return true
        }

        // Allow same-origin navigation inside WebView
        if (configStore.isSameBackendOrigin(url)) {
            return false
        }

        // Open main-frame external HTTPS URLs safely outside WebView so the JS bridge is never exposed
        if (request.isForMainFrame && scheme == "https") {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                addCategory(Intent.CATEGORY_BROWSABLE)
            }
            onExternalLinkCb(intent)
        }
        return true
    }

    override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
        super.onPageStarted(view, url, favicon)
        mainFrameFailed = false
        onPageStartedCb(url.orEmpty())
    }

    override fun onPageFinished(view: WebView, url: String?) {
        super.onPageFinished(view, url)
        if (!mainFrameFailed) {
            onPageFinishedCb(url.orEmpty())
        }
    }

    override fun onReceivedError(
        view: WebView,
        request: WebResourceRequest,
        error: WebResourceError
    ) {
        super.onReceivedError(view, request, error)
        if (!request.isForMainFrame) return
        mainFrameFailed = true
        val description = error.description?.toString()?.takeIf { it.isNotBlank() }
            ?: "Unable to reach the ReCode AI backend server."
        onLoadErrorCb(
            "Connection Failed (${error.errorCode})",
            "$description\n\nVerify that your backend server is running and reachable from this device."
        )
    }

    override fun onReceivedHttpError(
        view: WebView,
        request: WebResourceRequest,
        errorResponse: WebResourceResponse
    ) {
        super.onReceivedHttpError(view, request, errorResponse)
        if (!request.isForMainFrame) return
        val status = errorResponse.statusCode
        if (status >= 500 || status == 404 || status == 403) {
            mainFrameFailed = true
            val reason = errorResponse.reasonPhrase?.takeIf { it.isNotBlank() } ?: "Server error"
            onLoadErrorCb(
                "Server Returned HTTP $status",
                "$reason while loading ${request.url?.host ?: "backend"}. Check server status or update the configured URL."
            )
        }
    }

    override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
        // Fail closed — never bypass TLS certificate errors automatically.
        handler.cancel()
        mainFrameFailed = true
        onLoadErrorCb(
            "TLS Certificate Error",
            "The backend server's HTTPS certificate could not be verified (code ${error.primaryError}). Connection aborted for safety."
        )
    }
}
