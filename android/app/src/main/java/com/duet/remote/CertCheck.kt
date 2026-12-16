package com.duet.remote

/**
 * Which certificate the connection check accepts for a saved PC.
 * - The pinned certificate (the one seen when pairing) is always accepted.
 * - Any other certificate is accepted only when the address is a Tailscale ts.net name AND that certificate was
 *   checked to be publicly trusted, valid, and issued for that host (publicOk). Nothing else is accepted.
 */
object CertCheck {
    fun accept(seenFp: String?, pinnedFp: String, host: String, publicOk: Boolean): Boolean {
        if (seenFp.isNullOrEmpty() || pinnedFp.isEmpty()) return false
        if (seenFp.equals(pinnedFp, ignoreCase = true)) return true
        return host.lowercase().endsWith(".ts.net") && publicOk
    }
}
