package com.silverline.uberdashboard

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import org.json.JSONObject
import java.time.LocalDate
import java.time.format.DateTimeFormatter

class MainActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private var filePathCallback: ValueCallback<Array<Uri>>? = null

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
            WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
        } else null

        callback.onReceiveValue(uris)
        filePathCallback = null
        uris?.firstOrNull()?.let(::runReceiptOcr)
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
                view.evaluateJavascript(
                    "if(!window.__uberBackfillLoaded){window.__uberBackfillLoaded=true;var s=document.createElement('script');s.src='backfill.js';document.body.appendChild(s);}",
                    null
                )
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = filePathCallback
                return try {
                    val intent = fileChooserParams?.createIntent()
                        ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                            type = "image/*"
                            addCategory(Intent.CATEGORY_OPENABLE)
                        }
                    fileChooserLauncher.launch(intent)
                    true
                } catch (_: Exception) {
                    this@MainActivity.filePathCallback?.onReceiveValue(null)
                    this@MainActivity.filePathCallback = null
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
            webView.loadUrl("https://appassets.androidplatform.net/assets/index.html")
        } else {
            webView.restoreState(savedInstanceState)
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        webView.saveState(outState)
        super.onSaveInstanceState(outState)
    }
}
