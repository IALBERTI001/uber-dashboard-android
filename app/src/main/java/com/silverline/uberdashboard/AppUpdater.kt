package com.silverline.uberdashboard

import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * Checks GitHub Releases for a newer signed APK, downloads it, verifies it, and hands it to
 * Android's package installer.
 *
 * Why app data survives an update: Android keeps an app's private storage (including the
 * WebView IndexedDB that holds every driving day, expense and receipt) when a new APK is
 * installed over the old one, as long as the package name is the same, the version code is
 * higher, and the APK is signed with the same key. [verify] enforces all three before the
 * installer is ever opened, so an APK that would force an uninstall (and wipe data) is refused.
 */
class AppUpdater(private val context: Context) {

    data class UpdateInfo(
        val versionCode: Long,
        val versionName: String,
        val apkUrl: String,
        val sha256: String?,
        val notes: String
    )

    sealed class CheckResult {
        data class Available(val info: UpdateInfo) : CheckResult()
        object UpToDate : CheckResult()
        data class Failed(val reason: String) : CheckResult()
    }

    class UpdateException(message: String) : Exception(message)

    private val updatesDir: File get() = File(context.cacheDir, "updates").apply { mkdirs() }

    val installedVersionCode: Long
        get() = BuildConfig.VERSION_CODE.toLong()

    /** Blocking. Call from a background thread. */
    fun check(timeoutMs: Int = 6000): CheckResult {
        return try {
            val text = httpGetText(BuildConfig.UPDATE_MANIFEST_URL, timeoutMs, 64 * 1024)
            val json = JSONObject(text)
            val info = UpdateInfo(
                versionCode = json.getLong("versionCode"),
                versionName = json.optString("versionName", json.getLong("versionCode").toString()),
                apkUrl = json.getString("apkUrl"),
                sha256 = json.optString("sha256").takeIf { it.matches(Regex("^[0-9a-fA-F]{64}$")) },
                notes = json.optString("notes").trim().take(1500)
            )
            if (!info.apkUrl.startsWith(TRUSTED_APK_PREFIX)) {
                return CheckResult.Failed("Update link did not point to the official release page.")
            }
            if (info.versionCode > installedVersionCode) CheckResult.Available(info) else CheckResult.UpToDate
        } catch (error: Exception) {
            CheckResult.Failed(error.message ?: "No connection")
        }
    }

    /** Blocking. Downloads the APK, reporting progress 0..100 (or -1 when the size is unknown). */
    fun download(info: UpdateInfo, isCancelled: () -> Boolean, onProgress: (Int) -> Unit): File {
        cleanOldDownloads(keepVersion = info.versionCode)
        val target = File(updatesDir, "UberDashboard-${info.versionCode}.apk")
        val partial = File(updatesDir, "UberDashboard-${info.versionCode}.apk.part")
        val digest = MessageDigest.getInstance("SHA-256")

        val connection = open(info.apkUrl, 15000)
        try {
            val total = connection.contentLengthLong
            connection.inputStream.use { input ->
                partial.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    var done = 0L
                    var lastPercent = -2
                    while (true) {
                        if (isCancelled()) throw UpdateException("Download cancelled.")
                        val read = input.read(buffer)
                        if (read < 0) break
                        output.write(buffer, 0, read)
                        digest.update(buffer, 0, read)
                        done += read
                        val percent = if (total > 0) ((done * 100) / total).toInt() else -1
                        if (percent != lastPercent) {
                            lastPercent = percent
                            onProgress(percent)
                        }
                    }
                }
            }
        } catch (error: Exception) {
            partial.delete()
            throw error
        } finally {
            connection.disconnect()
        }

        val actual = digest.digest().joinToString("") { "%02x".format(it) }
        if (info.sha256 != null && !actual.equals(info.sha256, ignoreCase = true)) {
            partial.delete()
            throw UpdateException("The download was damaged (checksum mismatch). Please try again.")
        }
        target.delete()
        if (!partial.renameTo(target)) throw UpdateException("Could not save the downloaded update.")
        return target
    }

    /** Throws [UpdateException] with a plain-language reason if installing would not be a safe in-place update. */
    fun verify(apk: File) {
        val pm = context.packageManager
        val archive = archiveInfo(pm, apk.absolutePath)
            ?: throw UpdateException("The downloaded file is not a valid app package.")
        if (archive.packageName != context.packageName) {
            throw UpdateException("The downloaded file is a different app.")
        }
        if (versionCodeOf(archive) <= installedVersionCode) {
            throw UpdateException("The downloaded version is not newer than the one installed.")
        }
        val installed = installedInfo(pm)
        val newSigners = signerDigests(archive)
        val currentSigners = signerDigests(installed)
        if (newSigners.isEmpty() || newSigners != currentSigners) {
            throw UpdateException(
                "This update is signed with a different key than the app on your phone, so Android " +
                    "would make you uninstall first, which erases your data. Nothing was changed. " +
                    "Create a backup on the Data tab, then reinstall from the download page and restore it."
            )
        }
    }

    fun canInstallPackages(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.O || context.packageManager.canRequestPackageInstalls()

    fun unknownSourcesSettingsIntent(): Intent =
        Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))

    fun installIntent(apk: File): Intent {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apk)
        return Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
    }

    /** Removes downloaded installers once the app has been updated past them. */
    fun cleanOldDownloads(keepVersion: Long = -1) {
        updatesDir.listFiles()?.forEach { file ->
            val code = Regex("UberDashboard-(\\d+)\\.apk").find(file.name)?.groupValues?.get(1)?.toLongOrNull()
            if (code == null || code != keepVersion || code <= installedVersionCode) file.delete()
        }
    }

    private fun httpGetText(url: String, timeoutMs: Int, maxBytes: Int): String {
        val connection = open(url, timeoutMs)
        try {
            val bytes = connection.inputStream.use { input ->
                val out = java.io.ByteArrayOutputStream()
                val buffer = ByteArray(8192)
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    out.write(buffer, 0, read)
                    if (out.size() > maxBytes) throw IOException("Update info too large")
                }
                out.toByteArray()
            }
            return String(bytes, Charsets.UTF_8)
        } finally {
            connection.disconnect()
        }
    }

    /** Opens an HTTPS GET, following redirects (GitHub release downloads redirect to its CDN). */
    private fun open(url: String, timeoutMs: Int): HttpURLConnection {
        var current = URL(url)
        repeat(6) {
            if (current.protocol != "https") throw IOException("Refusing non-HTTPS update link")
            val connection = (current.openConnection() as HttpURLConnection).apply {
                connectTimeout = timeoutMs
                readTimeout = timeoutMs
                instanceFollowRedirects = false
                useCaches = false
                setRequestProperty("User-Agent", "UberDashboard-Android/${BuildConfig.VERSION_NAME}")
                setRequestProperty("Cache-Control", "no-cache")
            }
            val code = connection.responseCode
            if (code in 300..399) {
                val location = connection.getHeaderField("Location")
                connection.disconnect()
                if (location.isNullOrBlank()) throw IOException("Broken redirect")
                current = URL(current, location)
                return@repeat
            }
            if (code == 404) {
                connection.disconnect()
                throw IOException("No published release found yet")
            }
            if (code !in 200..299) {
                connection.disconnect()
                throw IOException("Server returned $code")
            }
            return connection
        }
        throw IOException("Too many redirects")
    }

    @Suppress("DEPRECATION")
    private fun archiveInfo(pm: PackageManager, path: String): PackageInfo? {
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES
        } else {
            PackageManager.GET_SIGNATURES
        }
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageArchiveInfo(path, PackageManager.PackageInfoFlags.of(flags.toLong()))
        } else {
            pm.getPackageArchiveInfo(path, flags)
        }
    }

    @Suppress("DEPRECATION")
    private fun installedInfo(pm: PackageManager): PackageInfo {
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES
        } else {
            PackageManager.GET_SIGNATURES
        }
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageInfo(context.packageName, PackageManager.PackageInfoFlags.of(flags.toLong()))
        } else {
            pm.getPackageInfo(context.packageName, flags)
        }
    }

    @Suppress("DEPRECATION")
    private fun signerDigests(info: PackageInfo): Set<String> {
        val signatures = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val signing = info.signingInfo ?: return emptySet()
            if (signing.hasMultipleSigners()) signing.apkContentsSigners else signing.signingCertificateHistory
        } else {
            info.signatures
        } ?: return emptySet()
        val sha = MessageDigest.getInstance("SHA-256")
        return signatures.map { sig -> sha.digest(sig.toByteArray()).joinToString("") { "%02x".format(it) } }.toSet()
    }

    @Suppress("DEPRECATION")
    private fun versionCodeOf(info: PackageInfo): Long =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.longVersionCode else info.versionCode.toLong()

    companion object {
        const val TRUSTED_APK_PREFIX =
            "https://github.com/IALBERTI001/uber-dashboard-android/releases/download/"
    }
}
