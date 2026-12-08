package com.duet.remote

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.SocketTimeoutException
import java.net.URL
import java.security.MessageDigest
import java.security.cert.X509Certificate
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

/**
 * Duet Remote: pairs with Duet on a PC on the same network, then shows Duet's phone page.
 *
 * Duet serves HTTPS with a certificate it made for itself. While pairing, the app records the certificate it sees and
 * proves it to Duet (HMAC of the fingerprint, keyed with the one-time code), so a machine in the middle can't pair in
 * Duet's place. From then on only that certificate is accepted (pinned). The device token lives in the app's private
 * storage and is given to the web view as an HttpOnly cookie.
 */
class MainActivity : Activity() {
    private val bg = Color.parseColor("#14171B")
    private val panel = Color.parseColor("#1C2026")
    private val fg = Color.parseColor("#E6E8EB")
    private val dim = Color.parseColor("#8C95A1")
    private val accent = Color.parseColor("#7AA2FF")

    private var web: WebView? = null
    private val prefs by lazy { getSharedPreferences("duet", MODE_PRIVATE) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = panel
        window.navigationBarColor = panel
        if (prefs.getString("token", null) != null) showWeb() else showPair(null)
    }

    // ---------------------------------------------------------------- pairing screen
    private fun label(s: String, size: Float = 15f, color: Int = dim, bold: Boolean = false) = TextView(this).apply {
        this.text = s; textSize = size; setTextColor(color); if (bold) typeface = Typeface.DEFAULT_BOLD
        setPadding(0, dp(6), 0, dp(6))
    }

    private fun field(hint: String, value: String = "", type: Int = InputType.TYPE_CLASS_TEXT) = EditText(this).apply {
        this.hint = hint; setText(value); inputType = type; setTextColor(fg); setHintTextColor(dim)
        setBackgroundColor(panel); setPadding(dp(14), dp(12), dp(14), dp(12)); textSize = 17f
    }

    private fun button(s: String, primary: Boolean = true, onClick: () -> Unit) = Button(this).apply {
        this.text = s; isAllCaps = false; textSize = 16f
        setTextColor(if (primary) Color.parseColor("#0B1020") else fg)
        setBackgroundColor(if (primary) accent else panel)
        setOnClickListener { onClick() }
    }

    private fun showPair(message: String?) {
        web?.destroy(); web = null
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(22), dp(36), dp(22), dp(22)); setBackgroundColor(bg) }
        val gap = { v: View -> col.addView(v, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(10) }) }

        gap(label("Duet Remote", 26f, fg, true))
        gap(label("On your PC, open Duet → Settings → Phone, turn on remote control and press \"Pair a phone\". Your phone and the PC must be on the same Wi-Fi."))

        val status = label(message ?: "", 15f, if (message != null) Color.parseColor("#EF6B6B") else dim)
        val host = field("PC address, e.g. 192.168.1.20", prefs.getString("host", "") ?: "", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
        val port = field("Port", prefs.getInt("port", 8766).toString(), InputType.TYPE_CLASS_NUMBER)
        val found = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }

        gap(button("Find Duet on this Wi-Fi", primary = false) {
            status.text = "Looking…"; status.setTextColor(dim); found.removeAllViews()
            Thread {
                val list = discover((port.text.toString().toIntOrNull() ?: 8766) + 1)
                runOnUiThread {
                    status.text = if (list.isEmpty()) "No Duet answered. Is remote control on, and is the PC on this Wi-Fi? You can type its address below." else "Tap your PC:"
                    for (d in list) found.addView(button("${d.name}  (${d.host})", primary = false) {
                        host.setText(d.host); port.setText(d.port.toString()); status.text = "Now type the pairing code."
                    }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(6) })
                }
            }.start()
        })
        gap(found)
        gap(host)
        gap(port)
        val code = field("Pairing code", "", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS).apply {
            typeface = Typeface.MONOSPACE; textSize = 24f; gravity = Gravity.CENTER
        }
        gap(code)
        val name = field("This phone's name", Build.MODEL ?: "Phone")
        gap(name)
        gap(button("Pair") {
            val h = host.text.toString().trim().removePrefix("https://").substringBefore('/').substringBefore(':')
            val p = port.text.toString().toIntOrNull() ?: 8766
            val c = code.text.toString().uppercase().filter { it.isLetterOrDigit() }
            if (h.isEmpty() || c.length != 8) { status.text = "Type the PC address and the 8-character code."; status.setTextColor(Color.parseColor("#EF6B6B")); return@button }
            status.text = "Pairing…"; status.setTextColor(dim)
            Thread {
                val err = pair(h, p, c, name.text.toString().ifBlank { "Phone" })
                runOnUiThread { if (err == null) showWeb() else { status.text = err; status.setTextColor(Color.parseColor("#EF6B6B")) } }
            }.start()
        })
        gap(status)
        setContentView(ScrollView(this).apply { setBackgroundColor(bg); isFillViewport = true; addView(col) })
    }

    // ---------------------------------------------------------------- discovery (UDP broadcast)
    private data class Found(val name: String, val host: String, val port: Int, val fp: String)

    private fun discover(udpPort: Int): List<Found> {
        val out = LinkedHashMap<String, Found>()
        try {
            DatagramSocket().use { s ->
                s.broadcast = true
                s.soTimeout = 700
                val msg = "DUET-DISCOVER-1".toByteArray()
                s.send(DatagramPacket(msg, msg.size, InetAddress.getByName("255.255.255.255"), udpPort))
                val end = System.currentTimeMillis() + 2000
                val buf = ByteArray(2048)
                while (System.currentTimeMillis() < end) {
                    try {
                        val pk = DatagramPacket(buf, buf.size)
                        s.receive(pk)
                        val j = JSONObject(String(pk.data, 0, pk.length))
                        if (j.optInt("duet") == 1) {
                            val h = pk.address.hostAddress ?: continue
                            out[h] = Found(j.optString("name", "Duet"), h, j.optInt("port", udpPort - 1), j.optString("fp"))
                        }
                    } catch (_: SocketTimeoutException) { /* keep listening until the end */ }
                }
            }
        } catch (_: Exception) { /* no network */ }
        return out.values.toList()
    }

    // ---------------------------------------------------------------- pairing (HTTPS, certificate recorded)
    private fun sha256(b: ByteArray) = MessageDigest.getInstance("SHA-256").digest(b).joinToString("") { "%02x".format(it) }

    private fun hmac(key: String, msg: String): String {
        val m = Mac.getInstance("HmacSHA256")
        m.init(SecretKeySpec(key.toByteArray(), "HmacSHA256"))
        return m.doFinal(msg.toByteArray()).joinToString("") { "%02x".format(it) }
    }

    /** Returns null when paired, else a message for the user. */
    private fun pair(host: String, port: Int, code: String, name: String): String? {
        var seen: String? = null
        val recorder = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {}
            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) { seen = sha256(chain[0].encoded) }
            override fun getAcceptedIssuers(): Array<X509Certificate> = arrayOf()
        }
        return try {
            val ctx = SSLContext.getInstance("TLS").apply { init(null, arrayOf(recorder), null) }
            // The first request only learns the certificate; the code is sent once we can prove which certificate we saw.
            val hello = URL("https://$host:$port/api/hello").openConnection() as HttpsURLConnection
            hello.sslSocketFactory = ctx.socketFactory
            hello.setHostnameVerifier { _, _ -> true }
            hello.connectTimeout = 5000; hello.readTimeout = 5000
            hello.inputStream.use { it.readBytes() }
            val fp = seen ?: return "Duet did not show a certificate."
            val c = URL("https://$host:$port/api/pair").openConnection() as HttpsURLConnection
            c.sslSocketFactory = ctx.socketFactory
            c.setHostnameVerifier { _, _ -> true }
            c.connectTimeout = 5000; c.readTimeout = 10000
            c.requestMethod = "POST"; c.doOutput = true
            c.setRequestProperty("content-type", "application/json")
            c.setRequestProperty("x-duet", "1")
            val body = JSONObject().put("code", code).put("name", name).put("proof", hmac(code, fp)).toString()
            c.outputStream.use { it.write(body.toByteArray()) }
            val ok = c.responseCode == 200
            val txt = (if (ok) c.inputStream else c.errorStream)?.use { String(it.readBytes()) } ?: ""
            val j = try { JSONObject(txt) } catch (_: Exception) { JSONObject() }
            if (!ok) return j.optString("error", "Duet answered ${c.responseCode}.")
            if (seen != fp || j.optString("fp") != fp) return "The certificate changed while pairing. Try again."
            prefs.edit().putString("host", host).putInt("port", port).putString("fp", fp)
                .putString("token", j.getString("token")).putString("pcName", j.optString("name", "Duet")).apply()
            null
        } catch (e: Exception) {
            "Could not reach Duet at $host:$port (${e.javaClass.simpleName}). Check the address, that remote control is on, and that Windows allowed Duet on private networks."
        }
    }

    // ---------------------------------------------------------------- the Duet page
    private fun base() = "https://${prefs.getString("host", "")}:${prefs.getInt("port", 8766)}"

    @SuppressLint("SetJavaScriptEnabled")
    private fun showWeb() {
        val pinned = prefs.getString("fp", "") ?: ""
        val token = prefs.getString("token", "") ?: ""
        val cookies = CookieManager.getInstance()
        cookies.setAcceptCookie(true)
        cookies.setCookie(base(), "duet_device=$token; Path=/; Secure; HttpOnly; SameSite=Strict")
        cookies.flush()

        val w = WebView(this)
        w.setBackgroundColor(bg)
        w.settings.javaScriptEnabled = true
        w.settings.domStorageEnabled = true
        w.settings.allowFileAccess = false
        w.settings.allowContentAccess = false
        w.addJavascriptInterface(object {
            @JavascriptInterface fun forget() { runOnUiThread { forgetPc(null) } }
        }, "DuetApp")
        w.webViewClient = object : WebViewClient() {
            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                val cert = error.certificate.x509Certificate
                val host = Uri.parse(error.url).host
                if (cert != null && host == prefs.getString("host", "") && sha256(cert.encoded) == pinned) handler.proceed()
                else { handler.cancel(); runOnUiThread { forgetPc("Duet's certificate is not the one this phone paired with. Pair again (if you reinstalled Duet or cleared its data, that is expected).") } }
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val u = request.url
                if (u.host == prefs.getString("host", "") && u.port == prefs.getInt("port", 8766)) return false
                try { startActivity(Intent(Intent.ACTION_VIEW, u)) } catch (_: Exception) { }
                return true
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) runOnUiThread { showOffline() }
            }
        }
        web = w
        setContentView(w)
        w.loadUrl("${base()}/")
    }

    /** Duet is not reachable: maybe it is off, or the PC got a new address (found again by its certificate). */
    private fun showOffline() {
        web?.destroy(); web = null
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(22), dp(48), dp(22), dp(22)); setBackgroundColor(bg) }
        val add = { v: View -> col.addView(v, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(12) }) }
        add(label("Can't reach ${prefs.getString("pcName", "Duet")}", 22f, fg, true))
        add(label("Check that Duet is running with remote control on, and that this phone is on the same Wi-Fi (or VPN)."))
        val status = label("")
        add(button("Try again") { showWeb() })
        add(button("Look for it on this Wi-Fi", primary = false) {
            status.text = "Looking…"
            Thread {
                val fp = prefs.getString("fp", "")
                val hit = discover(prefs.getInt("port", 8766) + 1).firstOrNull { it.fp == fp }
                runOnUiThread {
                    if (hit != null) { prefs.edit().putString("host", hit.host).putInt("port", hit.port).apply(); showWeb() }
                    else status.text = "Not found on this network."
                }
            }.start()
        })
        add(button("Pair with a different PC", primary = false) { forgetPc(null) })
        add(status)
        setContentView(ScrollView(this).apply { setBackgroundColor(bg); isFillViewport = true; addView(col) })
    }

    private fun forgetPc(message: String?) {
        prefs.edit().remove("token").remove("fp").apply()
        CookieManager.getInstance().removeAllCookies(null)
        showPair(message)
    }

    @Deprecated("Back goes back in the page first")
    override fun onBackPressed() {
        val w = web
        if (w != null && w.canGoBack()) w.goBack() else super.onBackPressed()
    }

    override fun onDestroy() { web?.destroy(); super.onDestroy() }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()
}
