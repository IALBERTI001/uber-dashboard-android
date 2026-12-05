package com.silverline.uberdashboard

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.provider.Settings
import android.view.View
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import org.json.JSONObject
import java.io.File
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class MainActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var pendingCameraUri: Uri? = null
    private var pendingChooserIsImage = false
    private var pendingSave: PendingSave? = null

    private lateinit var updater: AppUpdater
    private val background = Executors.newSingleThreadExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())
    private var splashHidden = false
    private var pageLoaded = false
    private var startupCheckDone = false
    private var pendingInstallApk: File? = null
    private var updateDialogShowing = false

    private data class PendingSave(val content: String, val statusElementId: String, val label: String)

    data class ReceiptSuggestions(
        val merchant: String?,
        val amount: Double?,
        val date: String?
    )

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = filePathCallback ?: return@registerForActivityResult
        val uris = if (result.resultCode == Activity.RESULT_OK) {
            val parsed = WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
            parsed ?: pendingCameraUri?.let { arrayOf(it) }
        } else null

        callback.onReceiveValue(uris)
        filePathCallback = null
        val receiptUri = uris?.firstOrNull()
        val wasImageChooser = pendingChooserIsImage
        pendingCameraUri = null
        pendingChooserIsImage = false
        // Only receipt photos go through OCR; backup (.json) and CSV picks must not.
        if (wasImageChooser) receiptUri?.let(::runReceiptOcr)
    }

    private val saveDocumentLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val pending = pendingSave
        pendingSave = null
        val uri = result.data?.data
        if (pending == null) return@registerForActivityResult
        if (result.resultCode != Activity.RESULT_OK || uri == null) {
            setWebText(pending.statusElementId, "${pending.label} was not saved.")
            return@registerForActivityResult
        }
        try {
            contentResolver.openOutputStream(uri)?.use { stream ->
                stream.write(pending.content.toByteArray(Charsets.UTF_8))
            } ?: throw IllegalStateException("could not open file")
            setWebText(pending.statusElementId, "${pending.label} saved successfully.")
        } catch (error: Exception) {
            setWebText(pending.statusElementId, "${pending.label} could not be saved: ${error.message ?: "unknown error"}")
        }
    }

    private fun launchSave(fileName: String, mimeType: String, content: String, statusElementId: String, label: String) {
        runOnUiThread {
            pendingSave = PendingSave(content, statusElementId, label)
            val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = mimeType
                putExtra(Intent.EXTRA_TITLE, fileName)
            }
            try {
                saveDocumentLauncher.launch(intent)
            } catch (error: Exception) {
                pendingSave = null
                setWebText(statusElementId, "No app is available to save files on this phone.")
            }
        }
    }

    inner class BackupBridge {
        @JavascriptInterface
        fun saveBackup(json: String) {
            val date = LocalDate.now().format(DateTimeFormatter.ISO_LOCAL_DATE)
            launchSave("UberDashboard_Backup_$date.json", "application/json", json, "backupMsg", "Backup")
        }
    }

    inner class FilesBridge {
        @JavascriptInterface
        fun saveText(fileName: String, mimeType: String, content: String, statusElementId: String) {
            val safeName = fileName.replace(Regex("[^A-Za-z0-9._ -]"), "_").take(80).ifBlank { "UberDashboard.txt" }
            val safeMime = if (mimeType.matches(Regex("^[a-z]+/[a-z0-9.+-]+$"))) mimeType else "text/plain"
            launchSave(safeName, safeMime, content, statusElementId, "File")
        }
    }

    inner class UpdatesBridge {
        @JavascriptInterface
        fun versionName(): String = BuildConfig.VERSION_NAME

        @JavascriptInterface
        fun checkNow() {
            runOnUiThread { checkForUpdates(manual = true) }
        }
    }

    /** Floating bubble: shift state shared with [ShiftBubbleService]. */
    inner class OverlayBridge {
        @JavascriptInterface
        fun sync(json: String) {
            ShiftState.sync(this@MainActivity, json)
            ShiftBubbleService.refresh(this@MainActivity)
        }

        @JavascriptInterface
        fun state(): String = ShiftState.toJson(this@MainActivity)

        @JavascriptInterface
        fun hasPermission(): Boolean = ShiftState.canDraw(this@MainActivity)

        @JavascriptInterface
        fun isEnabled(): Boolean = ShiftState.enabled(this@MainActivity)

        @JavascriptInterface
        fun setEnabled(on: Boolean) {
            ShiftState.setEnabled(this@MainActivity, on)
            ShiftBubbleService.refresh(this@MainActivity)
        }

        @JavascriptInterface
        fun clearEndRequest() = ShiftState.setEndRequested(this@MainActivity, false)

        @JavascriptInterface
        fun requestPermission() {
            runOnUiThread {
                try {
                    startActivity(
                        Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName"))
                    )
                } catch (_: Exception) {
                    startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION))
                }
            }
        }
    }

    /** Sets textContent of an element in the dashboard page. Element ids are restricted to plain names. */
    private fun setWebText(elementId: String, message: String) {
        if (!elementId.matches(Regex("^[A-Za-z0-9_]{1,40}$"))) return
        val safeMessage = JSONObject.quote(message)
        webView.post {
            webView.evaluateJavascript(
                "var m=document.getElementById('$elementId'); if(m) m.textContent=$safeMessage;",
                null
            )
        }
    }

    private fun buildCameraChooser(fileChooserParams: WebChromeClient.FileChooserParams?): Intent {
        val galleryIntent = fileChooserParams?.createIntent()
            ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                type = "image/*"
                addCategory(Intent.CATEGORY_OPENABLE)
            }

        val cameraDir = File(cacheDir, "receipt_camera").apply { mkdirs() }
        val cameraFile = File.createTempFile("receipt_", ".jpg", cameraDir)
        val cameraUri = FileProvider.getUriForFile(
            this,
            "$packageName.fileprovider",
            cameraFile
        )
        pendingCameraUri = cameraUri

        val cameraIntent = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
            putExtra(MediaStore.EXTRA_OUTPUT, cameraUri)
            addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }

        return Intent.createChooser(galleryIntent, "Receipt photo").apply {
            putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(cameraIntent))
        }
    }

    private fun acceptsImages(params: WebChromeClient.FileChooserParams?): Boolean {
        val types = params?.acceptTypes?.filter { it.isNotBlank() }.orEmpty()
        return types.isEmpty() || types.any { it.startsWith("image/") || it == "image/*" }
    }

    private fun runReceiptOcr(uri: Uri) {
        try {
            val image = InputImage.fromFilePath(this, uri)
            val recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)
            recognizer.process(image)
                .addOnSuccessListener { result ->
                    val suggestions = parseReceipt(result.text)
                    applyReceiptSuggestions(suggestions, result.text)
                }
                .addOnFailureListener { error ->
                    sendOcrError(error.message ?: "Receipt scan failed")
                }
        } catch (error: Exception) {
            sendOcrError(error.message ?: "Receipt scan failed")
        }
    }

    private fun parseReceipt(text: String): ReceiptSuggestions {
        val lines = text.lines().map { it.trim() }.filter { it.isNotBlank() }
        return ReceiptSuggestions(findMerchant(lines), findTotal(lines), findDate(lines))
    }

    private fun findMerchant(lines: List<String>): String? {
        val rejectWords = listOf(
            "receipt", "invoice", "transaction", "thank you", "welcome", "subtotal",
            "total", "tax", "change", "cash", "credit", "debit", "visa", "mastercard",
            "amex", "discover", "date", "time", "terminal", "auth", "approved"
        )
        val phoneRegex = Regex(".*\\d{3}[-.) ]+\\d{3}[- ]+\\d{4}.*")
        val mostlyNumbers = Regex("^[\\d .:/#-]+$")
        return lines.take(10).firstOrNull { line ->
            val lower = line.lowercase()
            line.length in 2..60 &&
                !rejectWords.any { lower.contains(it) } &&
                !phoneRegex.matches(line) &&
                !mostlyNumbers.matches(line) &&
                line.any { it.isLetter() }
        }
    }

    private fun findTotal(lines: List<String>): Double? {
        val moneyRegex = Regex("(?<!\\d)(?:\\$\\s*)?(\\d{1,5}(?:,\\d{3})*\\.\\d{2})(?!\\d)")
        val priorityWords = listOf("grand total", "amount due", "balance due", "total due", "total")
        for (keyword in priorityWords) {
            val candidates = lines.filter {
                val lower = it.lowercase()
                lower.contains(keyword) && !lower.contains("subtotal")
            }
            for (line in candidates.asReversed()) {
                val values = moneyRegex.findAll(line).mapNotNull {
                    it.groupValues[1].replace(",", "").toDoubleOrNull()
                }.filter { it in 0.01..10000.0 }.toList()
                if (values.isNotEmpty()) return values.last()
            }
        }
        val allValues = lines.flatMap { line ->
            moneyRegex.findAll(line).mapNotNull {
                it.groupValues[1].replace(",", "").toDoubleOrNull()
            }.filter { it in 0.01..10000.0 }.toList()
        }
        return allValues.maxOrNull()
    }

    private fun findDate(lines: List<String>): String? {
        val dateRegexes = listOf(
            Regex("\\b(20\\d{2})[-/](\\d{1,2})[-/](\\d{1,2})\\b"),
            Regex("\\b(\\d{1,2})[/-](\\d{1,2})[/-](20\\d{2})\\b"),
            Regex("\\b(\\d{1,2})[/-](\\d{1,2})[/-](\\d{2})\\b")
        )
        for (line in lines) {
            dateRegexes[0].find(line)?.let { m ->
                return validDate(m.groupValues[1].toIntOrNull(), m.groupValues[2].toIntOrNull(), m.groupValues[3].toIntOrNull())
            }
            dateRegexes[1].find(line)?.let { m ->
                return validDate(m.groupValues[3].toIntOrNull(), m.groupValues[1].toIntOrNull(), m.groupValues[2].toIntOrNull())
            }
            dateRegexes[2].find(line)?.let { m ->
                val yy = m.groupValues[3].toIntOrNull()
                val year = yy?.let { if (it >= 70) 1900 + it else 2000 + it }
                return validDate(year, m.groupValues[1].toIntOrNull(), m.groupValues[2].toIntOrNull())
            }
        }
        return null
    }

    private fun validDate(year: Int?, month: Int?, day: Int?): String? {
        if (year == null || month == null || day == null) return null
        return try {
            LocalDate.of(year, month, day).format(DateTimeFormatter.ISO_LOCAL_DATE)
        } catch (_: Exception) {
            null
        }
    }

    private fun applyReceiptSuggestions(suggestions: ReceiptSuggestions, rawText: String) {
        val merchant = JSONObject.quote(suggestions.merchant ?: "")
        val date = JSONObject.quote(suggestions.date ?: "")
        val amount = suggestions.amount?.toString() ?: ""
        val raw = JSONObject.quote(rawText.take(12000))
        val found = listOfNotNull(
            suggestions.merchant?.let { "merchant" },
            suggestions.amount?.let { "amount" },
            suggestions.date?.let { "date" }
        ).joinToString(", ")
        val message = JSONObject.quote(
            if (found.isBlank()) "Receipt scanned. Please enter merchant, date and amount manually."
            else "Receipt scanned locally. Suggested: $found. Please confirm before saving."
        )
        val js = """
            (function(){
              var vendor=document.getElementById('expVendor');
              var amount=document.getElementById('expAmount');
              var date=document.getElementById('expDate');
              var msg=document.getElementById('expMsg');
              if(vendor && $merchant && !vendor.value) vendor.value=$merchant;
              if(amount && '$amount' && !amount.value) amount.value='$amount';
              if(date && $date) date.value=$date;
              window.receiptOcrText=$raw;
              if(msg) msg.textContent=$message;
            })();
        """.trimIndent()
        webView.post { webView.evaluateJavascript(js, null) }
    }

    private fun sendOcrError(error: String) {
        val message = JSONObject.quote("Receipt photo saved, but OCR could not read it: $error")
        webView.post {
            webView.evaluateJavascript(
                "var m=document.getElementById('expMsg'); if(m) m.textContent=$message;",
                null
            )
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        webView = findViewById(R.id.dashboardWebView)
        updater = AppUpdater(this)

        applySystemBarInsets()
        findViewById<TextView>(R.id.splashVersion).text = "v${BuildConfig.VERSION_NAME}"
        clearWebCacheAfterAppUpdate()
        updater.cleanOldDownloads()

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView.webViewClient = object : WebViewClientCompat() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: android.webkit.WebResourceRequest
            ) = assetLoader.shouldInterceptRequest(request.url)

            override fun onPageFinished(view: WebView, url: String) {
                super.onPageFinished(view, url)
                val versionLabel = JSONObject.quote("v${BuildConfig.VERSION_NAME} PREMIUM")
                view.evaluateJavascript(
                    "if(!window.__uberDataSafetyLoaded){window.__uberDataSafetyLoaded=true;var s=document.createElement('script');s.src='data-safety.js';document.body.appendChild(s);} var v=document.querySelector('.version'); if(v) v.textContent=$versionLabel;",
                    null
                )
                pageLoaded = true
                maybeHideSplash()
            }
        }

        webView.addJavascriptInterface(BackupBridge(), "AndroidBackup")
        webView.addJavascriptInterface(FilesBridge(), "AndroidFiles")
        webView.addJavascriptInterface(UpdatesBridge(), "AndroidUpdates")
        webView.addJavascriptInterface(OverlayBridge(), "AndroidOverlay")

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = filePathCallback
                return try {
                    val isImage = acceptsImages(fileChooserParams)
                    val intent = if (isImage) {
                        buildCameraChooser(fileChooserParams)
                    } else {
                        pendingCameraUri = null
                        // Backups (.json) and CSV files often show up with generic MIME types,
                        // so let the user pick any file; the page validates the contents.
                        Intent(Intent.ACTION_GET_CONTENT).apply {
                            type = "*/*"
                            addCategory(Intent.CATEGORY_OPENABLE)
                        }
                    }
                    pendingChooserIsImage = isImage
                    fileChooserLauncher.launch(intent)
                    true
                } catch (_: Exception) {
                    this@MainActivity.filePathCallback?.onReceiveValue(null)
                    this@MainActivity.filePathCallback = null
                    pendingCameraUri = null
                    pendingChooserIsImage = false
                    false
                }
            }
        }

        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            cacheMode = WebSettings.LOAD_DEFAULT
            allowFileAccess = false
            allowContentAccess = true
        }

        if (savedInstanceState == null) {
            // Keep this exact address: the saved records live in storage tied to it.
            webView.loadUrl("https://appassets.androidplatform.net/assets/index.html")
        } else {
            webView.restoreState(savedInstanceState)
            pageLoaded = true
        }

        if (savedInstanceState == null) {
            setSplashStatus("Checking for updates…")
            checkForUpdates(manual = false)
            // Never hold the dashboard hostage to a slow network.
            mainHandler.postDelayed({
                startupCheckDone = true
                maybeHideSplash()
            }, STARTUP_CHECK_TIMEOUT_MS)
        } else {
            startupCheckDone = true
            maybeHideSplash()
        }
    }

    override fun onResume() {
        super.onResume()
        // Hide the bubble while the dashboard is open, and pick up trips tapped on it (or an End request).
        ShiftBubbleService.appVisible = true
        ShiftBubbleService.refresh(this)
        if (pageLoaded) webView.evaluateJavascript("window.udOverlayChanged&&window.udOverlayChanged()", null)
        // Returning from the "Install unknown apps" settings screen.
        val apk = pendingInstallApk
        if (apk != null && updater.canInstallPackages()) {
            pendingInstallApk = null
            launchInstaller(apk)
        }
    }

    override fun onPause() {
        ShiftBubbleService.appVisible = false
        ShiftBubbleService.refresh(this)
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        webView.saveState(outState)
        super.onSaveInstanceState(outState)
    }

    override fun onDestroy() {
        background.shutdownNow()
        mainHandler.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    // ---------- loading screen ----------

    private fun setSplashStatus(text: String) {
        if (!splashHidden) findViewById<TextView>(R.id.splashStatus).text = text
    }

    private fun maybeHideSplash() {
        if (splashHidden || !pageLoaded || !startupCheckDone) return
        splashHidden = true
        val splash = findViewById<View>(R.id.splashOverlay)
        splash.animate().alpha(0f).setDuration(220).withEndAction { splash.visibility = View.GONE }.start()
    }

    private fun applySystemBarInsets() {
        // Android 15+ draws apps edge-to-edge; pad the content so nothing hides under the
        // status bar, navigation bar, camera cutout or keyboard.
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val root = findViewById<View>(R.id.rootLayout)
        WindowInsetsControllerCompat(window, root).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime()
            )
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
    }

    /** After an update, drop cached page files so the new version's screens load. Records are untouched. */
    private fun clearWebCacheAfterAppUpdate() {
        val prefs = getSharedPreferences("app_state", MODE_PRIVATE)
        val last = prefs.getLong("lastRunVersionCode", -1L)
        val current = BuildConfig.VERSION_CODE.toLong()
        if (last != current) {
            webView.clearCache(false)
            prefs.edit().putLong("lastRunVersionCode", current).apply()
        }
    }

    // ---------- updates ----------

    private fun alive() = !isFinishing && !isDestroyed

    private fun checkForUpdates(manual: Boolean) {
        if (manual) setWebText("updateMsg", "Checking for updates…")
        background.execute {
            val result = updater.check()
            mainHandler.post {
                if (!alive()) return@post
                if (!manual) {
                    startupCheckDone = true
                    maybeHideSplash()
                }
                when (result) {
                    is AppUpdater.CheckResult.Available -> {
                        if (manual) setWebText("updateMsg", "Version ${result.info.versionName} is available.")
                        showUpdateAvailable(result.info)
                    }
                    is AppUpdater.CheckResult.UpToDate ->
                        if (manual) setWebText("updateMsg", "You're on the latest version (v${BuildConfig.VERSION_NAME}).")
                    is AppUpdater.CheckResult.Failed ->
                        if (manual) setWebText("updateMsg", "Couldn't check for updates: ${result.reason}")
                }
            }
        }
    }

    private fun showUpdateAvailable(info: AppUpdater.UpdateInfo) {
        if (updateDialogShowing) return
        updateDialogShowing = true
        val notes = if (info.notes.isNotBlank()) "\n\nWhat's new:\n${info.notes}" else ""
        AlertDialog.Builder(this)
            .setTitle("Update available")
            .setMessage(
                "Version ${info.versionName} is ready (you have ${BuildConfig.VERSION_NAME}).$notes\n\n" +
                    "Your driving records, goals, expenses and receipts stay on this phone. Updating does not erase them."
            )
            .setPositiveButton("Update now") { _, _ -> startDownload(info) }
            .setNegativeButton("Later", null)
            .setOnDismissListener { updateDialogShowing = false }
            .show()
    }

    private fun startDownload(info: AppUpdater.UpdateInfo) {
        val cancelled = AtomicBoolean(false)
        val pad = (20 * resources.displayMetrics.density).toInt()
        val progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            isIndeterminate = true
        }
        val label = TextView(this).apply {
            text = "Starting download…"
            setPadding(0, pad / 2, 0, 0)
        }
        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, 0)
            addView(progressBar)
            addView(label)
        }
        val dialog = AlertDialog.Builder(this)
            .setTitle("Downloading v${info.versionName}")
            .setView(content)
            .setCancelable(false)
            .setNegativeButton("Cancel") { _, _ -> cancelled.set(true) }
            .show()

        background.execute {
            try {
                val apk = updater.download(info, isCancelled = { cancelled.get() }) { percent ->
                    mainHandler.post {
                        if (percent < 0) {
                            progressBar.isIndeterminate = true
                            label.text = "Downloading…"
                        } else {
                            progressBar.isIndeterminate = false
                            progressBar.progress = percent
                            label.text = "Downloading… $percent%"
                        }
                    }
                }
                mainHandler.post { if (alive()) label.text = "Checking the download…" }
                updater.verify(apk)
                mainHandler.post {
                    if (!alive()) return@post
                    dialog.dismiss()
                    installWhenAllowed(apk)
                }
            } catch (error: Exception) {
                mainHandler.post {
                    if (!alive()) return@post
                    dialog.dismiss()
                    if (cancelled.get()) return@post
                    AlertDialog.Builder(this)
                        .setTitle("Update not installed")
                        .setMessage(
                            (error.message ?: "The update could not be downloaded.") +
                                "\n\nYour data has not been changed."
                        )
                        .setPositiveButton("OK", null)
                        .show()
                }
            }
        }
    }

    private fun installWhenAllowed(apk: File) {
        if (updater.canInstallPackages()) {
            launchInstaller(apk)
            return
        }
        AlertDialog.Builder(this)
            .setTitle("One-time permission")
            .setMessage(
                "To install updates, Android needs you to allow Uber Dashboard to install apps.\n\n" +
                    "On the next screen, turn on \"Allow from this source\", then press Back."
            )
            .setPositiveButton("Open settings") { _, _ ->
                pendingInstallApk = apk
                try {
                    startActivity(updater.unknownSourcesSettingsIntent())
                } catch (_: Exception) {
                    pendingInstallApk = null
                    launchInstaller(apk)
                }
            }
            .setNegativeButton("Not now", null)
            .show()
    }

    private fun launchInstaller(apk: File) {
        try {
            startActivity(updater.installIntent(apk))
        } catch (error: Exception) {
            AlertDialog.Builder(this)
                .setTitle("Update not installed")
                .setMessage("Android's installer could not be opened: ${error.message ?: "unknown error"}")
                .setPositiveButton("OK", null)
                .show()
        }
    }

    companion object {
        private const val STARTUP_CHECK_TIMEOUT_MS = 6000L
    }
}
