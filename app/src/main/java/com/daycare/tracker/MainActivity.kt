package com.daycare.tracker

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.WindowInsets
import android.view.WindowManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import kotlin.concurrent.thread

/**
 * Hosts the web app from bundled assets. The only native features are a narrow message listener (export/import through
 * the system file picker, and the Wi-Fi sync relay in [WifiSync]); there is no general JavaScript bridge. The page itself
 * has no network access: only WifiSync opens sockets, and only to a trusted phone on the local network.
 */
class MainActivity : Activity() {
    private lateinit var web: WebView
    private var reply: JavaScriptReplyProxy? = null
    private var pendingExport: String? = null
    private lateinit var sync: WifiSync

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
        web = WebView(this)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true // localStorage holds the ledger
            allowFileAccess = false
            allowContentAccess = false
            blockNetworkLoads = true
        }
        web.webViewClient = object : WebViewClient() {
            // Serve bundled assets only; anything else is rejected.
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse =
                loader.shouldInterceptRequest(request.url)
                    ?: WebResourceResponse("text/plain", "utf-8", 404, "Blocked", emptyMap(), ByteArrayInputStream(ByteArray(0)))

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) =
                !request.url.toString().startsWith("$ORIGIN/") // block external navigation
        }
        sync = WifiSync(applicationContext, { on -> runOnUiThread { if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) } }) { o ->
            runOnUiThread { reply?.postMessage(o.toString()) }
        }
        val transfer = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
        if (transfer) {
            WebViewCompat.addWebMessageListener(web, "AndroidHost", setOf(ORIGIN)) { _, message, sourceOrigin, isMainFrame, proxy ->
                if (isMainFrame && sourceOrigin.toString() == ORIGIN) onWebMessage(message.data, proxy)
            }
        }
        // The system bars are the only inset handling: the container is padded, the page adds none.
        // (WebView ignores its own padding for fixed elements, so padding goes on the parent.)
        val frame = FrameLayout(this)
        frame.addView(web, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        frame.setOnApplyWindowInsetsListener { v, insets ->
            if (Build.VERSION.SDK_INT >= 30) {
                val b = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
                v.setPadding(b.left, b.top, b.right, b.bottom)
            } else {
                @Suppress("DEPRECATION")
                v.setPadding(insets.systemWindowInsetLeft, insets.systemWindowInsetTop, insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
            }
            insets
        }
        setContentView(frame)
        web.loadUrl("$ORIGIN/assets/index.html" + if (transfer) "" else "?nohost=1") // page explains that file transfer is unavailable
    }

    override fun onResume() {
        super.onResume()
        web.onResume()
        sync.start()
        web.evaluateJavascript("window.dispatchEvent(new Event('app-resume'))", null) // re-check today's date
    }

    // A pause is often brief (notification shade, a system dialog), so sessions survive it. Discovery, listening and transfers
    // run only while the app is visible: they stop here, when it no longer is.
    override fun onStop() {
        sync.stop()
        web.onPause()
        super.onStop()
    }

    @Deprecated("Predictive back is disabled in the manifest, so this stays in use")
    override fun onBackPressed() {
        web.evaluateJavascript("window.daycareBack ? window.daycareBack() : false") { if (it != "true") finish() }
    }

    // ---- narrow protocol: {action:"export",name,text} and {action:"import"}; replies are {type:"exported"|"imported",...} ----
    private fun onWebMessage(data: String?, proxy: JavaScriptReplyProxy) {
        reply = proxy
        val m = runCatching { JSONObject(data ?: "") }.getOrNull() ?: return
        when (m.optString("action")) {
            "export" -> {
                val name = m.optString("name")
                val text = m.optString("text")
                if (!NAME.matches(name) || text.toByteArray().size > MAX_FILE) return send("exported", "error" to "Invalid export request.")
                pendingExport = text
                startActivityForResult(
                    Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                        .setType("application/json").putExtra(Intent.EXTRA_TITLE, name), EXPORT)
            }
            "import" -> startActivityForResult(
                Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*"), IMPORT)
            "appSettings" -> startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
            else -> sync.handle(m)
        }
    }

    private fun send(type: String, vararg fields: Pair<String, Any>) {
        val o = JSONObject().put("type", type)
        fields.forEach { o.put(it.first, it.second) }
        reply?.postMessage(o.toString())
    }

    @Deprecated("A plain Activity keeps the wrapper free of extra libraries")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        val uri = data?.data
        when (requestCode) {
            EXPORT -> {
                val text = pendingExport
                pendingExport = null
                if (resultCode != RESULT_OK || uri == null || text == null) return send("exported", "ok" to false, "error" to "cancel")
                thread {
                    val err = runCatching { contentResolver.openOutputStream(uri, "wt")!!.use { it.write(text.toByteArray()) } }.exceptionOrNull()
                    runOnUiThread { if (err == null) send("exported", "ok" to true) else send("exported", "ok" to false, "error" to (err.message ?: "Write failed.")) }
                }
            }
            IMPORT -> {
                if (resultCode != RESULT_OK || uri == null) return send("imported", "error" to "cancel")
                thread {
                    val result = runCatching { read(uri) }
                    runOnUiThread {
                        result.onSuccess { send("imported", "text" to it) }
                            .onFailure { send("imported", "error" to (it.message ?: "Could not read the file.")) }
                    }
                }
            }
        }
    }

    private fun read(uri: Uri): String {
        val out = ByteArrayOutputStream()
        contentResolver.openInputStream(uri)!!.use { input ->
            val buf = ByteArray(8192)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                out.write(buf, 0, n)
                if (out.size() > MAX_FILE) error("File is too large.")
            }
        }
        return out.toString("UTF-8")
    }

    private companion object {
        const val ORIGIN = "https://appassets.androidplatform.net" // keep stable: localStorage is tied to this origin
        const val EXPORT = 1
        const val IMPORT = 2
        const val MAX_FILE = 5 * 1024 * 1024
        val NAME = Regex("[A-Za-z0-9._-]{1,80}\\.json")
    }
}
