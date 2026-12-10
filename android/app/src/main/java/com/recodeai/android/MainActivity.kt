package com.recodeai.android

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebSettings
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.google.android.material.snackbar.Snackbar
import com.google.android.material.textfield.TextInputEditText
import com.google.android.material.textfield.TextInputLayout
import com.recodeai.android.databinding.ActivityMainBinding

class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding
    private lateinit var configStore: ServerConfigStore
    private lateinit var localStorage: LocalDeviceStorage
    private lateinit var downloadHandler: NativeDownloadHandler
    private lateinit var chromeClient: ReCodeWebChromeClient

    private data class PendingDownloadRequest(
        val rawUrl: String,
        val userAgent: String?,
        val contentDisposition: String?,
        val mimeType: String?,
        val suggestedFilename: String?
    )

    private var pendingDownload: PendingDownloadRequest? = null

    private val filePickerLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        chromeClient.handlePickerResult(result)
    }

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { /* Optional notification permission — downloads still work without it */ }

    private val storagePermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        val pending = pendingDownload
        pendingDownload = null
        if (pending == null) return@registerForActivityResult
        if (granted) {
            downloadHandler.enqueueDownload(
                rawUrl = pending.rawUrl,
                userAgent = pending.userAgent,
                contentDisposition = pending.contentDisposition,
                mimeType = pending.mimeType,
                suggestedFilename = pending.suggestedFilename
            )
        } else {
            showSnackbar(getString(R.string.error_storage_permission_denied))
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        applySystemBarInsets()

        configStore = ServerConfigStore(this)
        localStorage = LocalDeviceStorage(this)
        downloadHandler = NativeDownloadHandler(
            context = this,
            configStore = configStore,
            onStatusMessage = { msg -> showSnackbar(msg) }
        )
        downloadHandler.register()

        configureWebView()
        wireNativeControls()
        registerBackNavigation()
        requestOptionalNotificationPermission()

        if (savedInstanceState != null && configStore.getBackendUrl() != null) {
            binding.webView.restoreState(savedInstanceState)
            showWebViewState()
        } else {
            val backendUrl = configStore.getBackendUrl()
            if (backendUrl != null) {
                loadBackend(backendUrl)
            } else {
                showSetupState()
            }
        }
    }

    private fun applySystemBarInsets() {
        ViewCompat.setOnApplyWindowInsetsListener(binding.root) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true)
        }

        val webView = binding.webView
        webView.setBackgroundColor(ContextCompat.getColor(this, R.color.recode_bg))

        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            // Hardened file access: allow content:// URIs for SAF file uploads only
            allowContentAccess = true
            allowFileAccess = false
            @Suppress("DEPRECATION")
            allowFileAccessFromFileURLs = false
            @Suppress("DEPRECATION")
            allowUniversalAccessFromFileURLs = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            mediaPlaybackRequiresUserGesture = true
            cacheMode = WebSettings.LOAD_DEFAULT
            loadWithOverviewMode = true
            useWideViewPort = true
            builtInZoomControls = false
            displayZoomControls = false
            userAgentString = "$userAgentString ReCodeAI-Android/${BuildConfig.VERSION_NAME}"
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                safeBrowsingEnabled = true
            }
        }

        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(webView, false)
        }

        chromeClient = ReCodeWebChromeClient(
            launchFilePicker = { intent -> filePickerLauncher.launch(intent) },
            onProgressChangedCb = { progress ->
                binding.progressBar.progress = progress
                binding.progressBar.visibility = if (progress in 1..99) View.VISIBLE else View.GONE
            }
        )
        webView.webChromeClient = chromeClient

        webView.webViewClient = ReCodeWebViewClient(
            configStore = configStore,
            onPageStartedCb = {
                binding.errorOverlay.visibility = View.GONE
                binding.setupOverlay.visibility = View.GONE
                binding.progressBar.visibility = View.VISIBLE
            },
            onPageFinishedCb = {
                binding.loadingOverlay.visibility = View.GONE
                binding.progressBar.visibility = View.GONE
                binding.webView.visibility = View.VISIBLE
            },
            onLoadErrorCb = { title, detail ->
                showErrorState(title, detail)
            },
            onExternalLinkCb = { intent ->
                runCatching { startActivity(intent) }
                    .onFailure { showSnackbar("No browser available to open external link.") }
            }
        )

        webView.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            startDownloadWithPermissionCheck(
                rawUrl = url,
                userAgent = userAgent,
                contentDisposition = contentDisposition,
                mimeType = mimeType
            )
        }

        val bridge = ReCodeJsBridge(
            webView = webView,
            configStore = configStore,
            localStorage = localStorage,
            onDownloadRequested = { url, filename, mimeType ->
                startDownloadWithPermissionCheck(
                    rawUrl = url,
                    userAgent = webView.settings.userAgentString,
                    mimeType = mimeType,
                    suggestedFilename = filename
                )
            },
            onOpenServerSettings = { showServerUrlDialog() },
            onShowToast = { msg -> Toast.makeText(this, msg, Toast.LENGTH_SHORT).show() },
            onShareText = { title, text ->
                val share = Intent(Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    putExtra(Intent.EXTRA_SUBJECT, title)
                    putExtra(Intent.EXTRA_TEXT, text)
                }
                startActivity(Intent.createChooser(share, title))
            }
        )
        webView.addJavascriptInterface(bridge, ReCodeJsBridge.JS_OBJECT_NAME)
    }

    private fun wireNativeControls() {
        binding.btnConnect.setOnClickListener {
            val entered = binding.inputSetupUrl.text?.toString().orEmpty()
            when (val res = configStore.saveBackendUrl(entered)) {
                is ServerConfigStore.ValidationResult.Valid -> {
                    binding.layoutSetupUrl.error = null
                    loadBackend(res.normalizedUrl)
                }
                is ServerConfigStore.ValidationResult.Invalid -> {
                    binding.layoutSetupUrl.error = res.message
                }
            }
        }

        binding.btnRetry.setOnClickListener {
            val url = configStore.getBackendUrl()
            if (url != null) {
                loadBackend(url)
            } else {
                showSetupState()
            }
        }

        binding.btnConfigureServer.setOnClickListener {
            showServerUrlDialog()
        }
    }

    private fun registerBackNavigation() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (binding.webView.visibility == View.VISIBLE && binding.webView.canGoBack()) {
                    binding.webView.goBack()
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })
    }

    private fun loadBackend(url: String) {
        if (!isNetworkAvailable()) {
            showErrorState(
                getString(R.string.error_offline_title),
                getString(R.string.error_offline_detail)
            )
            return
        }
        binding.setupOverlay.visibility = View.GONE
        binding.errorOverlay.visibility = View.GONE
        binding.loadingOverlay.visibility = View.VISIBLE
        binding.loadingSubtitle.text = url
        binding.progressBar.visibility = View.VISIBLE
        binding.webView.loadUrl(url)
    }

    private fun showSetupState() {
        binding.webView.visibility = View.GONE
        binding.loadingOverlay.visibility = View.GONE
        binding.errorOverlay.visibility = View.GONE
        binding.progressBar.visibility = View.GONE
        binding.setupOverlay.visibility = View.VISIBLE
        binding.inputSetupUrl.setText(configStore.getBackendUrl().orEmpty())
    }

    private fun showWebViewState() {
        binding.setupOverlay.visibility = View.GONE
        binding.errorOverlay.visibility = View.GONE
        binding.loadingOverlay.visibility = View.GONE
        binding.webView.visibility = View.VISIBLE
    }

    private fun showErrorState(title: String, detail: String) {
        binding.loadingOverlay.visibility = View.GONE
        binding.progressBar.visibility = View.GONE
        binding.webView.visibility = View.GONE
        binding.setupOverlay.visibility = View.GONE
        binding.errorTitle.text = title
        binding.errorDetail.text = detail
        binding.errorUrlLabel.text = configStore.getBackendUrl().orEmpty()
        binding.errorOverlay.visibility = View.VISIBLE
    }

    private fun showServerUrlDialog() {
        val dialogView = layoutInflater.inflate(R.layout.dialog_server_url, null)
        val inputLayout = dialogView.findViewById<TextInputLayout>(R.id.dialogUrlLayout)
        val editText = dialogView.findViewById<TextInputEditText>(R.id.dialogUrlInput)
        editText.setText(configStore.getBackendUrl().orEmpty())

        val dialog = AlertDialog.Builder(this, R.style.ThemeOverlay_ReCodeAI_Dialog)
            .setTitle(R.string.dialog_server_title)
            .setView(dialogView)
            .setPositiveButton(R.string.action_save_and_connect, null)
            .setNegativeButton(android.R.string.cancel, null)
            .setNeutralButton(R.string.action_clear) { _, _ ->
                configStore.clearBackendUrl()
                binding.webView.stopLoading()
                binding.webView.loadUrl("about:blank")
                showSetupState()
            }
            .create()

        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val entered = editText.text?.toString().orEmpty()
                when (val res = configStore.saveBackendUrl(entered)) {
                    is ServerConfigStore.ValidationResult.Valid -> {
                        inputLayout.error = null
                        dialog.dismiss()
                        loadBackend(res.normalizedUrl)
                    }
                    is ServerConfigStore.ValidationResult.Invalid -> {
                        inputLayout.error = res.message
                    }
                }
            }
        }
        dialog.show()
    }

    private fun isNetworkAvailable(): Boolean {
        val cm = getSystemService(CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return false
        val network = cm.activeNetwork ?: return false
        val caps = cm.getNetworkCapabilities(network) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }

    private fun requestOptionalNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }

    private fun startDownloadWithPermissionCheck(
        rawUrl: String,
        userAgent: String? = null,
        contentDisposition: String? = null,
        mimeType: String? = null,
        suggestedFilename: String? = null
    ): Boolean {
        if (!downloadHandler.hasLegacyStorageWritePermission()) {
            pendingDownload = PendingDownloadRequest(
                rawUrl = rawUrl,
                userAgent = userAgent,
                contentDisposition = contentDisposition,
                mimeType = mimeType,
                suggestedFilename = suggestedFilename
            )
            storagePermissionLauncher.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE)
            return true
        }
        return downloadHandler.enqueueDownload(
            rawUrl = rawUrl,
            userAgent = userAgent,
            contentDisposition = contentDisposition,
            mimeType = mimeType,
            suggestedFilename = suggestedFilename
        )
    }

    private fun showSnackbar(message: String) {
        Snackbar.make(binding.root, message, Snackbar.LENGTH_LONG).show()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        binding.webView.saveState(outState)
    }

    override fun onResume() {
        super.onResume()
        binding.webView.onResume()
        binding.webView.resumeTimers()
    }

    override fun onPause() {
        binding.webView.onPause()
        binding.webView.pauseTimers()
        super.onPause()
    }

    override fun onDestroy() {
        chromeClient.cancelPending()
        downloadHandler.unregister()
        // Properly detach and destroy WebView to prevent activity context leaks
        binding.webView.apply {
            stopLoading()
            removeJavascriptInterface(ReCodeJsBridge.JS_OBJECT_NAME)
            (parent as? ViewGroup)?.removeView(this)
            removeAllViews()
            destroy()
        }
        super.onDestroy()
    }
}
