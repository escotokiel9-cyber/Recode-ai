package com.recodeai.android

import android.content.Context
import android.net.Uri

/**
 * Stores and validates the user-configured ReCode AI backend URL.
 * Never defaults to a hardcoded fake remote URL; if BuildConfig.DEFAULT_BACKEND_URL is empty
 * and no URL has been saved yet, MainActivity prompts the user to enter their real server URL.
 */
class ServerConfigStore(context: Context) {

    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    sealed class ValidationResult {
        data class Valid(val normalizedUrl: String) : ValidationResult()
        data class Invalid(val message: String) : ValidationResult()
    }

    fun getBackendUrl(): String? {
        val saved = prefs.getString(KEY_BACKEND_URL, null)?.trim()?.trimEnd('/')
        if (!saved.isNullOrEmpty()) return saved
        val builtIn = BuildConfig.DEFAULT_BACKEND_URL.trim().trimEnd('/')
        return builtIn.ifEmpty { null }
    }

    fun saveBackendUrl(raw: String): ValidationResult {
        val result = validate(raw)
        if (result is ValidationResult.Valid) {
            prefs.edit().putString(KEY_BACKEND_URL, result.normalizedUrl).apply()
        }
        return result
    }

    fun clearBackendUrl() {
        prefs.edit().remove(KEY_BACKEND_URL).apply()
    }

    fun isSameBackendOrigin(candidateUrl: String?): Boolean {
        val base = getBackendUrl() ?: return false
        if (candidateUrl.isNullOrBlank()) return false
        val baseUri = Uri.parse(base)
        val candUri = Uri.parse(candidateUrl)
        val baseScheme = baseUri.scheme?.lowercase() ?: return false
        val candScheme = candUri.scheme?.lowercase() ?: return false
        val baseHost = baseUri.host?.lowercase() ?: return false
        val candHost = candUri.host?.lowercase() ?: return false
        return baseScheme == candScheme &&
            baseHost == candHost &&
            effectivePort(baseUri) == effectivePort(candUri)
    }

    fun isAllowedDownloadUrl(candidateUrl: String?): Boolean {
        if (candidateUrl.isNullOrBlank()) return false
        if (isSameBackendOrigin(candidateUrl)) return true
        val uri = Uri.parse(candidateUrl)
        val scheme = uri.scheme?.lowercase()
        val host = uri.host?.lowercase() ?: return false
        // Allow HTTPS signed download URLs directly from Google Cloud Storage
        return scheme == "https" &&
            (host == "storage.googleapis.com" || host.endsWith(".storage.googleapis.com"))
    }

    fun resolveAgainstBackend(urlOrPath: String): String? {
        val trimmed = urlOrPath.trim()
        if (trimmed.isEmpty()) return null
        if (trimmed.startsWith("http://", ignoreCase = true) ||
            trimmed.startsWith("https://", ignoreCase = true)
        ) {
            return trimmed
        }
        val base = getBackendUrl() ?: return null
        return if (trimmed.startsWith("/")) "$base$trimmed" else "$base/$trimmed"
    }

    fun validate(raw: String): ValidationResult {
        val trimmed = raw.trim().trimEnd('/')
        if (trimmed.isEmpty()) {
            return ValidationResult.Invalid("Enter a backend URL to connect.")
        }
        val uri = runCatching { Uri.parse(trimmed) }.getOrNull()
            ?: return ValidationResult.Invalid("The entered URL could not be parsed.")

        val scheme = uri.scheme?.lowercase()
        val host = uri.host?.lowercase()
        if (scheme != "https" && scheme != "http") {
            return ValidationResult.Invalid("URL must start with https:// (or http:// for local development).")
        }
        if (host.isNullOrBlank()) {
            return ValidationResult.Invalid("URL must include a valid hostname or IP address.")
        }
        if (uri.userInfo != null) {
            return ValidationResult.Invalid("Embedded credentials in URLs are not allowed.")
        }
        if (scheme == "http") {
            if (!isLocalDevHost(host)) {
                return ValidationResult.Invalid("Cleartext http:// is only permitted for local development hosts. Use https:// for remote servers.")
            }
            if (!BuildConfig.ALLOW_LOCAL_CLEARTEXT) {
                return ValidationResult.Invalid("Release builds require https://. Use a debug build for local http:// servers.")
            }
        }
        val portPart = if (uri.port != -1) ":${uri.port}" else ""
        val pathPart = uri.encodedPath?.trimEnd('/').orEmpty()
        return ValidationResult.Valid("$scheme://$host$portPart$pathPart")
    }

    private fun effectivePort(uri: Uri): Int {
        if (uri.port != -1) return uri.port
        return if (uri.scheme.equals("https", ignoreCase = true)) 443 else 80
    }

    private fun isLocalDevHost(host: String): Boolean {
        if (host == "localhost" || host == "127.0.0.1" || host == "10.0.2.2" || host == "10.0.3.2") {
            return true
        }
        if (host.startsWith("192.168.") || host.startsWith("10.")) return true
        val match172 = Regex("^172\\.(\\d{1,3})\\.").find(host)
        if (match172 != null) {
            val second = match172.groupValues[1].toIntOrNull() ?: return false
            if (second in 16..31) return true
        }
        return false
    }

    companion object {
        private const val PREFS_NAME = "recode_ai_server_config"
        private const val KEY_BACKEND_URL = "backend_url"
    }
}
