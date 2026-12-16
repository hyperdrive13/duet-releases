package com.duet.remote

import android.annotation.SuppressLint
import android.app.Activity
import androidx.activity.ComponentActivity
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
import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.SocketTimeoutException
import java.net.URI
import java.net.URL
import java.security.MessageDigest
import java.security.cert.X509Certificate
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

/**
 * Duet Remote: a standalone phone app for Duet on your PC. No Tailscale or other VPN is required.
 *
 * - At home: finds Duet on the Wi-Fi (UDP discovery), or pair with a pairing link / QR text / typed code.
 * - Away: connects straight to the PC's outside address (public IP or a dynamic-DNS hostname) when
 *   "Allow access from outside my home" is on in Duet, or to its Tailscale address if you use Tailscale.
 * - Several PCs can be saved; each keeps its own addresses, pinned certificate and device token.
 *
 * Duet serves HTTPS with a certificate it made for itself. While pairing, the app records the certificate it sees and
 * proves it to Duet (HMAC of the fingerprint, keyed with the one-time code), so a machine in the middle can't pair in
 * Duet's place. From then on only that certificate is accepted (pinned), on every address of that PC.
 */
class MainActivity : ComponentActivity() {
    private val bg = Color.parseColor("#14171B")
    private val panel = Color.parseColor("#1C2026")
    private val fg = Color.parseColor("#E6E8EB")
    private val dim = Color.parseColor("#8C95A1")
    private val accent = Color.parseColor("#7AA2FF")
    private val red = Color.parseColor("#EF6B6B")

    private var web: WebView? = null
    private val prefs by lazy { getSharedPreferences("duet", MODE_PRIVATE) }

    // ---------------------------------------------------------------- saved PCs
    data class Addr(val host: String, val port: Int)
    class Pc(val id: String, var name: String, val fp: String, var token: String, val addrs: MutableList<Addr>, var last: Int = 0)

    private fun migrateOldPairing() {
        val tok = prefs.getString("token", null) ?: return
        val host = prefs.getString("host", "") ?: ""
        val fp = prefs.getString("fp", "") ?: ""
        val e = prefs.edit().remove("token")
        if (host.isNotEmpty() && fp.isNotEmpty() && prefs.getString("pcs", null) == null) {
            val a = JSONArray().put(JSONObject().put("host", host).put("port", prefs.getInt("port", 8766)))
            val id = fp.take(12)
            e.putString("pcs", JSONArray().put(JSONObject().put("id", id).put("name", prefs.getString("pcName", "Duet")).put("fp", fp).put("token", tok).put("addrs", a).put("last", 0)).toString())
            e.putString("active", id)
        }
        e.apply()
    }

    private fun loadPcs(): MutableList<Pc> {
        migrateOldPairing()
        val out = mutableListOf<Pc>()
        try {
            val arr = JSONArray(prefs.getString("pcs", "[]"))
            for (i in 0 until arr.length()) {
                val o = arr.getJSONObject(i)
                val addrs = mutableListOf<Addr>()
                val a = o.optJSONArray("addrs") ?: JSONArray()
                for (k in 0 until a.length()) addrs.add(Addr(a.getJSONObject(k).getString("host"), a.getJSONObject(k).optInt("port", 8766)))
                if (addrs.isEmpty()) continue
                out.add(Pc(o.getString("id"), o.optString("name", "Duet"), o.getString("fp"), o.getString("token"), addrs, o.optInt("last", 0)))
            }
        } catch (_: Exception) { /* start empty */ }
        return out
    }

    private fun savePcs(pcs: List<Pc>) {
        val arr = JSONArray()
        for (p in pcs) {
            val a = JSONArray()
            for (x in p.addrs) a.put(JSONObject().put("host", x.host).put("port", x.port))
            arr.put(JSONObject().put("id", p.id).put("name", p.name).put("fp", p.fp).put("token", p.token).put("addrs", a).put("last", p.last))
        }
        prefs.edit().putString("pcs", arr.toString()).apply()
    }

    private fun activePc(): Pc? {
        val pcs = loadPcs()
        val id = prefs.getString("active", null)
        return pcs.firstOrNull { it.id == id } ?: pcs.firstOrNull()
    }

    private fun updatePc(pc: Pc) {
        val pcs = loadPcs()
        val i = pcs.indexOfFirst { it.id == pc.id }
        if (i >= 0) pcs[i] = pc else pcs.add(pc)
        savePcs(pcs)
    }

    // In-app QR scanner (zxing-android-embedded, no Google Play services). The camera permission is requested by the
    // scanner only when the user taps "Scan QR code".
    private val scanQr = registerForActivityResult(com.journeyapps.barcodescanner.ScanContract()) { result ->
        val text = result.contents
        if (text != null) {
            val link = parseLink(text)
            if (link != null) { pending = link; showPair(null) }
            else showPair("That QR code is not a Duet pairing code.")
        } else if (loadPcs().isEmpty() || pending != null) showPair(null)
    }

    private fun startScan() {
        try {
            scanQr.launch(com.journeyapps.barcodescanner.ScanOptions()
                .setDesiredBarcodeFormats(com.journeyapps.barcodescanner.ScanOptions.QR_CODE)
                .setPrompt("Point the camera at the QR code in Duet → Settings → Phone")
                .setBeepEnabled(false)
                .setOrientationLocked(false))
        } catch (e: Exception) { showPair("Could not open the camera (" + e.javaClass.simpleName + "). Paste the pairing link instead.") }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = panel
        window.navigationBarColor = panel
        if (handleLink(intent)) return
        val pc = activePc()
        if (pc != null) connect(pc) else showPair(null)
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

    private fun handleLink(intent: Intent?): Boolean {
        val link = parseLink(intent?.dataString) ?: return false
        pending = link
        showPair(null)
        return true
    }

    /** "https://host:port/…", "host:port" or "host" typed or pasted into the address box. */
    private fun parseAddress(raw: String, defaultPort: Int): Pair<String, Int> {
        val t = raw.trim().removePrefix("https://").removePrefix("http://").substringBefore('/').substringBefore('#')
        if (t.startsWith("[")) {
            val h = t.substringAfter('[').substringBefore(']')
            val p = t.substringAfter(']', "").removePrefix(":").toIntOrNull() ?: defaultPort
            return h to p
        }
        if (t.count { it == ':' } == 1) return t.substringBefore(':') to (t.substringAfter(':').toIntOrNull() ?: defaultPort)
        return t to defaultPort
    }

    // ---------------------------------------------------------------- widgets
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

    private fun column(top: Int = 36) = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(22), dp(top), dp(22), dp(22)); setBackgroundColor(bg) }
    private fun show(col: LinearLayout) { web?.destroy(); web = null; setContentView(ScrollView(this).apply { setBackgroundColor(bg); isFillViewport = true; addView(col) }) }
    private fun LinearLayout.gap(v: View) = addView(v, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(10) })

    // ---------------------------------------------------------------- pairing screen
    private fun showPair(message: String?) {
        val pre = pending
        val col = column()
        col.gap(label("Duet Remote", 26f, fg, true))
        col.gap(label("On your PC, open Duet → Settings → Phone, turn on remote control and press \"Pair a phone\". At home, tap Find. Or paste a pairing link / QR text, or type the PC address and the code. Away from home, use the PC's outside address (public IP or dynamic-DNS name) if outside access is on in Duet. No VPN is needed."))

        val status = label(message ?: "", 15f, if (message != null) red else dim)
        val host = field("PC address: Wi-Fi IP, outside address, or Tailscale name", "", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
        val port = field("Port", "8766", InputType.TYPE_CLASS_NUMBER)
        val found = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }

        col.gap(button("Find Duet on this Wi-Fi", primary = false) {
            status.text = "Looking…"; status.setTextColor(dim); found.removeAllViews()
            Thread {
                val list = discover((port.text.toString().toIntOrNull() ?: 8766) + 1)
                runOnUiThread {
                    status.text = if (list.isEmpty()) "No Duet answered. Is remote control on, and is the PC on this Wi-Fi? You can type its address below." else "Tap your PC:"
                    for (d in list) found.addView(button(d.name + "  (" + d.host + ")", primary = false) {
                        host.setText(d.host); port.setText(d.port.toString()); status.text = "Now type the pairing code."
                    }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(6) })
                }
            }.start()
        })
        col.gap(found)
        col.gap(button("Scan QR code", primary = false) { startScan() })
        col.gap(button("Paste a pairing link or QR text", primary = false) {
            val clip = (getSystemService(CLIPBOARD_SERVICE) as android.content.ClipboardManager).primaryClip
            val txt = clip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(this)?.toString()
            val link = parseLink(txt)
            if (link == null) { status.text = "The clipboard has no Duet pairing link. Copy the link under the QR code in Duet → Settings → Phone."; status.setTextColor(red) }
            else { pending = link; showPair(null) }
        })
        col.gap(host)
        col.gap(port)
        val code = field("Pairing code", "", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS).apply {
            typeface = Typeface.MONOSPACE; textSize = 24f; gravity = Gravity.CENTER
        }
        col.gap(code)
        val name = field("This phone's name", Build.MODEL ?: "Phone")
        col.gap(name)
        col.gap(button("Pair") {
            val (h, p) = parseAddress(host.text.toString(), port.text.toString().toIntOrNull() ?: 8766)
            val c = code.text.toString().uppercase().filter { it.isLetterOrDigit() }
            if (h.isEmpty() || c.length != 8) { status.text = "Type the PC address and the 8-character code."; status.setTextColor(red); return@button }
            status.text = "Pairing…"; status.setTextColor(dim)
            Thread {
                val r = pair(h, p, c, name.text.toString().ifBlank { "Phone" })
                runOnUiThread { val pc = r.first; if (pc != null) connect(pc) else { status.text = r.second; status.setTextColor(red) } }
            }.start()
        })
        if (loadPcs().isNotEmpty()) col.gap(button("Back to my PCs", primary = false) { showPcs(null) })
        col.gap(status)
        if (pre != null) {
            host.setText(pre.host); port.setText(pre.port.toString())
            if (pre.code.isNotEmpty()) code.setText(pre.code)
            status.text = "Filled in from the pairing link. Check it and tap Pair."; status.setTextColor(dim)
            pending = null
        }
        show(col)
    }

    // ---------------------------------------------------------------- PC list and settings
    private fun showPcs(message: String?) {
        val pcs = loadPcs()
        if (pcs.isEmpty()) return showPair(message)
        val col = column()
        col.gap(label("My PCs", 26f, fg, true))
        if (message != null) col.gap(label(message, 15f, dim))
        val active = prefs.getString("active", null)
        for (p in pcs) {
            val where = p.addrs.joinToString(", ") { it.host }
            col.gap(button(p.name + (if (p.id == active) "  ✓" else "") + "\n" + where, primary = p.id == active) {
                prefs.edit().putString("active", p.id).apply(); connect(p)
            })
        }
        col.gap(button("Pair another PC", primary = false) { showPair(null) })
        col.gap(button("Settings", primary = false) { showSettings() })
        show(col)
    }

    private fun showSettings() {
        val col = column()
        col.gap(label("Settings", 26f, fg, true))
        col.gap(label("Duet Remote " + appVersion(), 14f))
        col.gap(label("Dark theme, to match Duet. Each saved PC keeps the certificate it showed when you paired; the app refuses any other certificate for that PC."))
        for (p in loadPcs()) {
            col.gap(label(p.name, 18f, fg, true))
            col.gap(label("Addresses: " + p.addrs.joinToString(", ") { it.host + ":" + it.port } + "\nPinned certificate: " + p.fp.take(16).chunked(4).joinToString(" ") + "…"))
            val extra = field("Add another address for this PC (outside address or Tailscale name)", "", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
            col.gap(extra)
            col.gap(button("Add address", primary = false) {
                val (h, pt) = parseAddress(extra.text.toString(), p.addrs.first().port)
                if (h.isNotEmpty() && p.addrs.none { it.host == h && it.port == pt }) { p.addrs.add(Addr(h, pt)); updatePc(p) }
                showSettings()
            })
            if (p.addrs.size > 1) col.gap(button("Remove address " + p.addrs.last().host, primary = false) { p.addrs.removeAt(p.addrs.size - 1); if (p.last >= p.addrs.size) p.last = 0; updatePc(p); showSettings() })
            col.gap(button("Unpair and remove this PC", primary = false) {
                Thread {
                    val ok = forgetOnPc(p)
                    removePc(p)
                    runOnUiThread { showPcs(if (ok) "Unpaired " + p.name + "." else "Removed " + p.name + " from this app, but the PC could not be reached. Remove the phone in Duet → Settings → Phone → Paired devices.") }
                }.start()
            })
        }
        col.gap(button("Back", primary = false) { if (loadPcs().isNotEmpty()) showPcs(null) else showPair(null) })
        show(col)
    }

    private fun appVersion(): String = try { packageManager.getPackageInfo(packageName, 0).versionName ?: "" } catch (_: Exception) { "" }

    private fun removePc(p: Pc) {
        val pcs = loadPcs().filter { it.id != p.id }
        savePcs(pcs)
        if (prefs.getString("active", null) == p.id) prefs.edit().putString("active", pcs.firstOrNull()?.id).apply()
        CookieManager.getInstance().removeAllCookies(null)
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

    // ---------------------------------------------------------------- HTTPS with the pinned certificate
    private fun sha256(b: ByteArray) = MessageDigest.getInstance("SHA-256").digest(b).joinToString("") { "%02x".format(it) }

    private fun hmac(key: String, msg: String): String {
        val m = Mac.getInstance("HmacSHA256")
        m.init(SecretKeySpec(key.toByteArray(), "HmacSHA256"))
        return m.doFinal(msg.toByteArray()).joinToString("") { "%02x".format(it) }
    }

    private fun urlHost(h: String) = if (h.contains(":") && !h.startsWith("[")) "[$h]" else h
    private fun base(a: Addr) = "https://" + urlHost(a.host) + ":" + a.port

    private class Seen {
        @Volatile var fp: String? = null
        @Volatile var chain: Array<X509Certificate>? = null
        @Volatile var authType: String = "RSA"
    }

    private fun recorder(seen: Seen) = object : X509TrustManager {
        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {}
        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) { seen.fp = sha256(chain[0].encoded); seen.chain = chain; seen.authType = authType }
        override fun getAcceptedIssuers(): Array<X509Certificate> = arrayOf()
    }

    private fun open(a: Addr, path: String, seen: Seen): HttpsURLConnection {
        val ctx = SSLContext.getInstance("TLS").apply { init(null, arrayOf(recorder(seen)), null) }
        val c = URL(base(a) + path).openConnection() as HttpsURLConnection
        c.sslSocketFactory = ctx.socketFactory
        c.setHostnameVerifier { _, _ -> true } // checked by fingerprint instead (Duet's own certificate has no host name)
        c.connectTimeout = 5000; c.readTimeout = 10000
        return c
    }

    /** Pairs and saves the PC. Pairing the same PC (same certificate) again adds the address to it. */
    private fun pair(host: String, port: Int, code: String, name: String): Pair<Pc?, String> {
        val seen = Seen()
        val a = Addr(host, port)
        return try {
            open(a, "/api/hello", seen).inputStream.use { it.readBytes() }
            val fp = seen.fp ?: return null to "Duet did not show a certificate."
            val c = open(a, "/api/pair", seen)
            c.requestMethod = "POST"; c.doOutput = true
            c.setRequestProperty("content-type", "application/json")
            c.setRequestProperty("x-duet", "1")
            c.outputStream.use { it.write(JSONObject().put("code", code).put("name", name).put("proof", hmac(code, fp)).toString().toByteArray()) }
            val ok = c.responseCode == 200
            val txt = (if (ok) c.inputStream else c.errorStream)?.use { String(it.readBytes()) } ?: ""
            val j = try { JSONObject(txt) } catch (_: Exception) { JSONObject() }
            if (!ok) return null to j.optString("error", "Duet answered " + c.responseCode + ".")
            if (seen.fp != fp || j.optString("fp") != fp) return null to "The certificate changed while pairing. Try again."
            val token = j.getString("token")
            val existing = loadPcs().firstOrNull { it.fp == fp }
            val pc: Pc
            if (existing != null) {
                if (existing.addrs.none { it.host == host && it.port == port }) existing.addrs.add(a)
                existing.last = existing.addrs.indexOfFirst { it.host == host && it.port == port }
                existing.token = token
                pc = existing
            } else pc = Pc(fp.take(12) + "-" + System.currentTimeMillis().toString(36), j.optString("name", "Duet"), fp, token, mutableListOf(a))
            updatePc(pc)
            prefs.edit().putString("active", pc.id).apply()
            pc to ""
        } catch (e: Exception) {
            null to "Could not reach Duet at " + host + ":" + port + " (" + e.javaClass.simpleName + "). Check the address, that remote control is on, and that Windows allowed Duet on private networks. For an outside address, outside access must be on in Duet and the port forwarded."
        }
    }

    /** Tells the PC to drop this phone's token. Tries each saved address; only the pinned certificate is accepted. */
    private fun forgetOnPc(pc: Pc): Boolean {
        for (a in pc.addrs) {
            try {
                val seen = Seen()
                val c = open(a, "/api/forget", seen)
                c.requestMethod = "POST"
                c.setRequestProperty("x-duet", "1")
                c.setRequestProperty("authorization", "Bearer " + pc.token)
                val code = c.responseCode
                if (seen.fp == pc.fp && (code == 200 || code == 401)) return true
            } catch (_: Exception) { /* next address */ }
        }
        return false
    }

    // ---------------------------------------------------------------- connecting (tries every saved address)
    private var connectGen = 0

    /** Finds an address of this PC that answers with its pinned certificate, starting with the last one that worked. */
    private fun connect(pc: Pc) {
        prefs.edit().putString("active", pc.id).apply()
        val gen = ++connectGen
        val col = column(48)
        col.gap(label("Connecting to " + pc.name + "…", 22f, fg, true))
        col.gap(button("My PCs", primary = false) { connectGen++; showPcs(null) })
        show(col)
        Thread {
            val order = (listOf(pc.last) + pc.addrs.indices).distinct().filter { it in pc.addrs.indices }
            var hit = -1
            var mismatch = false
            for (i in order) {
                val a = pc.addrs[i]
                try {
                    val seen = Seen()
                    val c = open(a, "/api/hello", seen)
                    c.connectTimeout = 3500; c.readTimeout = 3500
                    c.inputStream.use { it.readBytes() }
                    // Duet's own certificate must be the pinned one. Only for a ts.net name, Tailscale's public certificate is
                    // accepted instead, and only if the system trusts its chain, it is valid now, and it names this host.
                    if (CertCheck.accept(seen.fp, pc.fp, a.host, seen.fp != pc.fp && publicCertOk(a.host, seen))) { hit = i; break } else mismatch = true
                } catch (_: Exception) { /* try the next address */ }
            }
            runOnUiThread {
                if (gen != connectGen) return@runOnUiThread
                if (hit >= 0) { pc.last = hit; updatePc(pc); showWeb(pc) }
                else showOffline(pc, if (mismatch) "An address answered with a different certificate than the one saved for this PC, so it was not used." else null)
            }
        }.start()
    }

    /** A ts.net name served a certificate other than the pinned one: it must be publicly trusted, valid, and name the host. */
    private fun publicCertOk(host: String, seen: Seen): Boolean {
        val chain = seen.chain ?: return false
        if (!host.endsWith(".ts.net")) return false
        return try {
            for (c in chain) c.checkValidity()
            val tmf = javax.net.ssl.TrustManagerFactory.getInstance(javax.net.ssl.TrustManagerFactory.getDefaultAlgorithm())
            tmf.init(null as java.security.KeyStore?)
            val tm = tmf.trustManagers.filterIsInstance<X509TrustManager>().firstOrNull() ?: return false
            tm.checkServerTrusted(chain, seen.authType)
            hostMatches(chain[0], host)
        } catch (_: Exception) { false }
    }

    /** True when the chain is signed by a certificate authority Android trusts (e.g. Tailscale's certificate). */
    private fun systemTrusted(cert: X509Certificate): Boolean = try {
        val ks = java.security.KeyStore.getInstance("AndroidCAStore").apply { load(null) }
        ks.aliases().toList().mapNotNull { ks.getCertificate(it) as? X509Certificate }
            .any { c -> c.subjectX500Principal == cert.issuerX500Principal && runCatching { cert.verify(c.publicKey) }.isSuccess }
    } catch (_: Exception) { false }

    private fun hostMatches(cert: X509Certificate?, host: String?): Boolean {
        if (cert == null || host == null) return false
        val names = try { cert.subjectAlternativeNames?.mapNotNull { it.getOrNull(1) as? String } ?: emptyList() } catch (_: Exception) { emptyList() }
        return names.any { it.equals(host, ignoreCase = true) }
    }

    // ---------------------------------------------------------------- the Duet page
    @SuppressLint("SetJavaScriptEnabled")
    private fun showWeb(pc: Pc) {
        val a = pc.addrs[pc.last.coerceIn(0, pc.addrs.size - 1)]
        val cookies = CookieManager.getInstance()
        cookies.setAcceptCookie(true)
        cookies.setCookie(base(a), "duet_device=" + pc.token + "; Path=/; Secure; HttpOnly; SameSite=Strict")
        cookies.flush()

        val w = WebView(this)
        w.setBackgroundColor(bg)
        w.settings.javaScriptEnabled = true
        w.settings.domStorageEnabled = true
        w.settings.allowFileAccess = false
        w.settings.allowContentAccess = false
        w.addJavascriptInterface(object {
            @JavascriptInterface fun forget() { runOnUiThread { removePc(pc); showPcs("This phone was unpaired.") } }
            @JavascriptInterface fun pcs() { runOnUiThread { showPcs(null) } }
        }, "DuetApp")
        w.webViewClient = object : WebViewClient() {
            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                val cert = error.certificate.x509Certificate
                val host = Uri.parse(error.url).host ?: ""
                val samePc = host == a.host || host == "[" + a.host + "]"
                val pinnedOk = cert != null && sha256(cert.encoded) == pc.fp
                // Optional Tailscale: its public certificate for the ts.net name is accepted when Android trusts it and it names this host.
                val dateBad = error.primaryError == SslError.SSL_DATE_INVALID || error.primaryError == SslError.SSL_NOTYETVALID
                val tailscaleOk = a.host.endsWith(".ts.net") && host.endsWith(".ts.net") && !dateBad && hostMatches(cert, host) && cert != null && systemTrusted(cert)
                if (samePc && (pinnedOk || tailscaleOk)) handler.proceed()
                else { handler.cancel(); runOnUiThread { showOffline(pc, "Duet's certificate is not the one this phone paired with. Pair again (if you reinstalled Duet or cleared its data, that is expected).") } }
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val u = request.url
                if ((u.host == a.host || u.host == "[" + a.host + "]") && (u.port == a.port || (u.port == -1 && a.port == 443))) return false
                try { startActivity(Intent(Intent.ACTION_VIEW, u)) } catch (_: Exception) { }
                return true
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) runOnUiThread { connect(pc) }
            }
        }
        web?.destroy()
        web = w
        setContentView(w)
        w.loadUrl(base(a) + "/")
    }

    /** Duet is not reachable on any saved address. */
    private fun showOffline(pc: Pc, message: String?) {
        val col = column(48)
        col.gap(label("Can't reach " + pc.name, 22f, fg, true))
        col.gap(label(message ?: ("Tried: " + pc.addrs.joinToString(", ") { it.host } + ". Check that the PC is on and Duet is running with remote control on. At home, the phone must be on the same Wi-Fi. Away from home, outside access must be on in Duet and the port forwarded (or Tailscale connected).")))
        val status = label("")
        col.gap(button("Try again") { connect(pc) })
        col.gap(button("Look for it on this Wi-Fi", primary = false) {
            status.text = "Looking…"
            Thread {
                val hit = discover(pc.addrs.first().port + 1).firstOrNull { it.fp == pc.fp }
                runOnUiThread {
                    if (hit != null) {
                        if (pc.addrs.none { it.host == hit.host && it.port == hit.port }) pc.addrs.add(Addr(hit.host, hit.port))
                        pc.last = pc.addrs.indexOfFirst { it.host == hit.host && it.port == hit.port }
                        updatePc(pc); connect(pc)
                    } else status.text = "Not found on this network."
                }
            }.start()
        })
        val newHost = field("Another address for this PC (outside address, Wi-Fi IP or Tailscale name)", "", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
        col.gap(newHost)
        col.gap(button("Use this address", primary = false) {
            val (h, p) = parseAddress(newHost.text.toString(), pc.addrs.first().port)
            if (h.isNotEmpty()) {
                if (pc.addrs.none { it.host == h && it.port == p }) pc.addrs.add(Addr(h, p))
                pc.last = pc.addrs.indexOfFirst { it.host == h && it.port == p }
                updatePc(pc); connect(pc)
            }
        })
        col.gap(button("My PCs", primary = false) { showPcs(null) })
        col.gap(button("Settings", primary = false) { showSettings() })
        col.gap(status)
        show(col)
    }

    @Deprecated("Back goes back in the page first")
    override fun onBackPressed() {
        val w = web
        if (w != null && w.canGoBack()) w.goBack()
        else if (w != null) showPcs(null)
        else super.onBackPressed()
    }

    override fun onDestroy() { web?.destroy(); super.onDestroy() }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()
}
