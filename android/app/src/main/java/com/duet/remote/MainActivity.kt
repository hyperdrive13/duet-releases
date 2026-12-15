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
import java.net.URI
import java.net.URL
import java.security.KeyStore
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
        handleLink(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleLink(intent)
    }

    // ---------------------------------------------------------------- pairing links and QR codes
    private var pending: Link? = null
    private data class Link(val host: String, val port: Int, val code: String)

    /**
     * A link or QR code from Duet (Settings → Phone): https://host:port/#pair=CODE, or duetremote://pair?host=…&port=…&code=…
     * It only fills in the address and code. Pairing still happens when you press Pair, and the certificate is still checked.
     */
    private fun parseLink(raw: String?): Link? {
        val t = raw?.trim() ?: return null
        return try {
            val u = URI(t)
            val scheme = u.scheme?.lowercase() ?: return null
            if (scheme == "duetremote") {
                val q = (u.rawQuery ?: "").split('&').mapNotNull { kv -> val i = kv.indexOf('='); if (i <= 0) null else kv.substring(0, i) to java.net.URLDecoder.decode(kv.substring(i + 1), "UTF-8") }.toMap()
                val h = q["host"]?.trim().orEmpty()
                if (h.isEmpty()) null else Link(h, q["port"]?.toIntOrNull() ?: 8766, clean(q["code"]))
            } else if (scheme == "https") {
                val h = (u.host ?: return null).removePrefix("[").removeSuffix("]")
                val code = Regex("pair=([A-Za-z0-9]+)").find(u.rawFragment ?: "")?.groupValues?.get(1) ?: ""
                Link(h, if (u.port > 0) u.port else 8766, clean(code))
            } else null
        } catch (_: Exception) { null }
    }

    private fun clean(c: String?) = (c ?: "").uppercase().filter { it.isLetterOrDigit() }

    private fun handleLink(intent: Intent?) {
        val link = parseLink(intent?.dataString) ?: return
        if (prefs.getString("token", null) != null && prefs.getString("host", "") == link.host) return // already paired with this PC
        pending = link
        if (prefs.getString("token", null) != null) forgetPc(null) else showPair(null)
    }

    /** "https://host:port/…", "host:port" or "host" typed or pasted into the address box. */
    private fun parseAddress(raw: String, defaultPort: Int): Pair<String, Int> {
        val t = raw.trim().removePrefix("https://").removePrefix("http://").substringBefore('/').substringBefore('#')
        if (t.startsWith("[")) { // [IPv6]:port
            val h = t.substringAfter('[').substringBefore(']')
            val p = t.substringAfter(']', "").removePrefix(":").toIntOrNull() ?: defaultPort
            return h to p
        }
        if (t.count { it == ':' } == 1) return t.substringBefore(':') to (t.substringAfter(':').toIntOrNull() ?: defaultPort)
        return t to defaultPort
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
        val pre = pending
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(22), dp(36), dp(22), dp(22)); setBackgroundColor(bg) }
        val gap = { v: View -> col.addView(v, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(10) }) }

        gap(label("Duet Remote", 26f, fg, true))
        gap(label("On your PC, open Duet → Settings → Phone, turn on remote control and press \"Pair a phone\". On the same Wi-Fi, tap Find. From anywhere, type your PC's Tailscale address (100.x.y.z or name.ts.net), or use a pairing link or QR code from Duet."))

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
        gap(button("Paste a pairing link or QR text", primary = false) {
            val clip = (getSystemService(CLIPBOARD_SERVICE) as android.content.ClipboardManager).primaryClip
            val txt = clip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(this)?.toString()
            val link = parseLink(txt)
            if (link == null) { status.text = "The clipboard has no Duet pairing link. Copy the link under the QR code in Duet → Settings → Phone."; status.setTextColor(Color.parseColor("#EF6B6B")) }
            else { pending = link; showPair(null) }
        })
        gap(host)
        gap(port)
        val code = field("Pairing code", "", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS).apply {
            typeface = Typeface.MONOSPACE; textSize = 24f; gravity = Gravity.CENTER
        }
        gap(code)
        val name = field("This phone's name", Build.MODEL ?: "Phone")
        gap(name)
        gap(button("Pair") {
            val (h, p) = parseAddress(host.text.toString(), port.text.toString().toIntOrNull() ?: 8766)
            val c = code.text.toString().uppercase().filter { it.isLetterOrDigit() }
            if (h.isEmpty() || c.length != 8) { status.text = "Type the PC address and the 8-character code."; status.setTextColor(Color.parseColor("#EF6B6B")); return@button }
            status.text = "Pairing…"; status.setTextColor(dim)
            Thread {
                val err = pair(h, p, c, name.text.toString().ifBlank { "Phone" })
                runOnUiThread { if (err == null) showWeb() else { status.text = err; status.setTextColor(Color.parseColor("#EF6B6B")) } }
            }.start()
        })
        gap(status)
        if (pre != null) {
            host.setText(pre.host); port.setText(pre.port.toString())
            if (pre.code.isNotEmpty()) code.setText(pre.code)
            status.text = "Filled in from the pairing link. Check it and tap Pair."; status.setTextColor(dim)
            pending = null
        }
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
            val hello = URL("https://${urlHost(host)}:$port/api/hello").openConnection() as HttpsURLConnection
            hello.sslSocketFactory = ctx.socketFactory
            hello.setHostnameVerifier { _, _ -> true }
            hello.connectTimeout = 5000; hello.readTimeout = 5000
            hello.inputStream.use { it.readBytes() }
            val fp = seen ?: return "Duet did not show a certificate."
            val c = URL("https://${urlHost(host)}:$port/api/pair").openConnection() as HttpsURLConnection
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
    /** IPv6 addresses need brackets in a URL. */
    private fun urlHost(h: String) = if (h.contains(":") && !h.startsWith("[")) "[$h]" else h

    private fun base() = "https://${urlHost(prefs.getString("host", "") ?: "")}:${prefs.getInt("port", 8766)}"

    /** True when the chain is signed by a certificate authority Android trusts (e.g. Tailscale's Let's Encrypt certificate). */
    private fun systemTrusted(chain: Array<X509Certificate>?): Boolean = try {
        if (chain == null || chain.isEmpty()) false else {
            val ks = KeyStore.getInstance("AndroidCAStore").apply { load(null) }
            val anchors = ks.aliases().toList().mapNotNull { (ks.getCertificate(it) as? X509Certificate)?.subjectX500Principal?.name to ks.getCertificate(it) }
            val top = chain.last()
            anchors.any { (name, c) -> name == top.issuerX500Principal.name && runCatching { top.verify((c as X509Certificate).publicKey) }.isSuccess } ||
                anchors.any { (_, c) -> (c as X509Certificate).subjectX500Principal == chain[0].issuerX500Principal && runCatching { chain[0].verify(c.publicKey) }.isSuccess }
        }
    } catch (_: Exception) { false }

    private fun hostMatches(cert: X509Certificate?, host: String?): Boolean {
        if (cert == null || host == null) return false
        val names = try { cert.subjectAlternativeNames?.mapNotNull { it.getOrNull(1) as? String } ?: emptyList() } catch (_: Exception) { emptyList() }
        return names.any { it.equals(host, ignoreCase = true) }
    }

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
                // Duet's own certificate: must be the one recorded at pairing (pinned).
                // Tailscale's public certificate for the ts.net name: accepted when Android trusts it and it names this host.
                // It is renewed every few months, so it can't be pinned; its trust comes from the public authority.
                val pinnedOk = cert != null && host == prefs.getString("host", "") && sha256(cert.encoded) == pinned
                val tailscaleOk = host == prefs.getString("host", "") && host?.endsWith(".ts.net") == true &&
                    error.primaryError != SslError.SSL_DATE_INVALID && error.primaryError != SslError.SSL_NOTYETVALID &&
                    hostMatches(cert, host) && systemTrusted(error.certificate.x509Certificate?.let { arrayOf(it) })
                if (pinnedOk || tailscaleOk) handler.proceed()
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
        add(label("Check that Duet is running with remote control on, and that this phone is on the same Wi-Fi or connected to Tailscale. If your PC's address changed, type the new one below; the certificate check stays in place."))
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
        val newHost = field("PC address, e.g. 100.x.y.z or name.ts.net", prefs.getString("host", "") ?: "", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
        add(newHost)
        add(button("Use this address", primary = false) {
            val (h, p) = parseAddress(newHost.text.toString(), prefs.getInt("port", 8766))
            if (h.isNotEmpty()) { prefs.edit().putString("host", h).putInt("port", p).apply(); showWeb() }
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
