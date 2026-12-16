package com.duet.remote

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CertCheckTest {
    private val pin = "a".repeat(64)
    private val other = "b".repeat(64)

    @Test fun pinnedCertificateIsAcceptedOnAnyAddress() {
        assertTrue(CertCheck.accept(pin, pin, "192.168.1.20", false))
        assertTrue(CertCheck.accept(pin, pin, "203.0.113.9", false))
        assertTrue(CertCheck.accept(pin.uppercase(), pin, "pc.example.ts.net", false))
    }

    @Test fun differentCertificateIsRefusedOnNonTailscaleAddresses() {
        assertFalse(CertCheck.accept(other, pin, "192.168.1.20", true))
        assertFalse(CertCheck.accept(other, pin, "203.0.113.9", true))
        assertFalse(CertCheck.accept(other, pin, "ts.net", true))
        assertFalse(CertCheck.accept(other, pin, "evil-ts.net.example.com", true))
    }

    @Test fun tsNetNameAcceptsAnotherCertificateOnlyWhenPubliclyValidForThatHost() {
        assertTrue(CertCheck.accept(other, pin, "pc.example.ts.net", true))
        assertFalse(CertCheck.accept(other, pin, "pc.example.ts.net", false))
    }

    @Test fun missingCertificateIsRefused() {
        assertFalse(CertCheck.accept(null, pin, "pc.example.ts.net", true))
        assertFalse(CertCheck.accept("", pin, "192.168.1.20", true))
        assertFalse(CertCheck.accept(pin, "", "192.168.1.20", false))
    }
}
