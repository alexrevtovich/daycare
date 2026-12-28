package com.daycare.tracker

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.security.KeyStore
import javax.net.ssl.KeyManager
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLException
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket
import kotlin.concurrent.thread

/** The transport's security-critical parts on the JVM: framing limits and pinned mutual TLS (keys made with keytool). */
class TransportTest {
    @get:Rule val tmp = TemporaryFolder()

    private class Id(val km: Array<KeyManager>, val fp: String)

    private fun identity(alias: String): Id {
        val f = File(tmp.root, "$alias.p12")
        val keytool = File(System.getProperty("java.home"), "bin/keytool").path
        val p = ProcessBuilder(keytool, "-genkeypair", "-alias", alias, "-keyalg", "EC", "-keysize", "256", "-dname", "CN=$alias", "-validity", "30",
            "-storetype", "PKCS12", "-keystore", f.path, "-storepass", "changeit", "-keypass", "changeit").redirectErrorStream(true).start()
        p.inputStream.readBytes()
        assertEquals(0, p.waitFor())
        val ks = KeyStore.getInstance("PKCS12").apply { f.inputStream().use { load(it, "changeit".toCharArray()) } }
        val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(ks, "changeit".toCharArray()) }
        return Id(kmf.keyManagers, Tls.fingerprint(ks.getCertificate(alias)))
    }

    private fun server(id: Id, allow: (String) -> Boolean): SSLServerSocket =
        (Tls.context(id.km, ServerTrust(allow)).serverSocketFactory.createServerSocket(0, 5, InetAddress.getLoopbackAddress()) as SSLServerSocket).apply {
            needClientAuth = true
            enabledProtocols = Tls.protocols(supportedProtocols)
            soTimeout = 5000
        }

    private fun client(id: Id, pin: String?, port: Int): SSLSocket =
        (Tls.context(id.km, ClientTrust(pin)).socketFactory.createSocket(InetAddress.getLoopbackAddress(), port) as SSLSocket).apply {
            enabledProtocols = Tls.protocols(supportedProtocols)
            soTimeout = 5000
        }

    @Test fun framesRoundTripAndEnforceLimits() {
        val out = ByteArrayOutputStream()
        Frames.write(out, "hello".toByteArray())
        Frames.write(out, ByteArray(0))
        val input = ByteArrayInputStream(out.toByteArray())
        assertArrayEquals("hello".toByteArray(), Frames.read(input, 100))
        assertEquals(0, Frames.read(input, 100).size)
        try { Frames.write(ByteArrayOutputStream(), ByteArray(Frames.MAX + 1)); fail() } catch (e: IllegalArgumentException) { /* too large to send */ }
        val big = ByteArrayOutputStream().also { Frames.write(it, ByteArray(5000)) }.toByteArray()
        try { Frames.read(ByteArrayInputStream(big), Frames.MAX_PRE_TRUST); fail() } catch (e: IOException) { /* an unpaired peer cannot send this much */ }
        try { Frames.read(ByteArrayInputStream(byteArrayOf(0x7f, 0, 0, 0)), Frames.MAX); fail() } catch (e: IOException) { /* huge length refused before allocating */ }
        try { Frames.read(ByteArrayInputStream(byteArrayOf(-1, -1, -1, -1)), Frames.MAX); fail() } catch (e: IOException) { /* negative length */ }
        try { Frames.read(ByteArrayInputStream(big.copyOf(100)), 6000); fail() } catch (e: EOFException) { /* truncated payload */ }
    }

    @Test fun pinnedPeersExchangeFramesOverMutualTls() {
        val a = identity("a"); val b = identity("b")
        val ss = server(b) { it == a.fp }
        var seen: String? = null
        val t = thread {
            val s = ss.accept() as SSLSocket
            s.startHandshake()
            seen = Tls.fingerprint(s.session.peerCertificates[0])
            Frames.write(s.outputStream, Frames.read(s.inputStream, 100)) // echo
            s.close()
        }
        val c = client(a, b.fp, ss.localPort)
        c.startHandshake()
        assertEquals(b.fp, Tls.fingerprint(c.session.peerCertificates[0]))
        Frames.write(c.outputStream, "ping".toByteArray())
        assertEquals("ping", String(Frames.read(c.inputStream, 100)))
        t.join(5000)
        assertEquals(a.fp, seen)
        c.close(); ss.close()
    }

    @Test fun clientRefusesAnyOtherCertificate() {
        val a = identity("a"); val b = identity("b"); val evil = identity("evil")
        val ss = server(evil) { true }
        thread { runCatching { (ss.accept() as SSLSocket).startHandshake() } }
        try { client(a, b.fp, ss.localPort).startHandshake(); fail("pinned client must reject another certificate") } catch (e: SSLException) { assertEquals("a changed certificate is reported as such", "untrusted", Tls.classify(e)) }
        ss.close()
    }

    @Test fun serverRefusesUnknownClients() {
        val a = identity("a"); val b = identity("b"); val evil = identity("evil")
        val ss = server(b) { it == a.fp }
        var serverError: Exception? = null
        val t = thread { try { (ss.accept() as SSLSocket).startHandshake() } catch (e: Exception) { serverError = e } }
        val c = client(evil, b.fp, ss.localPort)
        var cause: Exception? = null
        val clientFailed = try { c.startHandshake(); c.inputStream.read(); false } catch (e: IOException) { cause = e; true } // TLS 1.3 reports it on first use
        val kind = Tls.classify(cause!!) // usually "rejected" (the alert); a reset that wins the race is "tls" or "io"; never a pin, timeout or permission error
        assertTrue("classified as $kind", kind in setOf("rejected", "tls", "io"))
        t.join(5000)
        assertNotNull(serverError)
        assertTrue(clientFailed)
        ss.close()
    }

    @Test fun pairingModeAcceptsAnyServerButReportsItsFingerprint() {
        val a = identity("a"); val b = identity("b")
        val ss = server(b) { true }
        thread { runCatching { (ss.accept() as SSLSocket).startHandshake() } }
        val c = client(a, null, ss.localPort)
        c.startHandshake()
        assertEquals(b.fp, Tls.fingerprint(c.session.peerCertificates[0]))
        c.close(); ss.close()
    }

    @Test fun sasIsSymmetricShortAndDependsOnBothKeys() {
        val x = "a".repeat(64); val y = "b".repeat(64); val z = "c".repeat(64)
        assertEquals(Tls.sas(x, y), Tls.sas(y, x))
        assertEquals(20, Tls.sas(x, y).length)
        assertFalse(Tls.sas(x, y) == Tls.sas(x, z))
        assertTrue(Regex("[0-9a-f]{20}").matches(Tls.sas(x, y)))
    }

    @Test fun onlyLocalAddressesAreAllowed() {
        for (ok in listOf("192.168.1.20", "10.0.0.5", "172.16.4.4", "169.254.1.1", "127.0.0.1", "fe80::1", "fd12:3456:789a::1")) assertTrue(ok, Tls.isLocal(InetAddress.getByName(ok)))
        for (bad in listOf("8.8.8.8", "203.0.113.9", "2001:4860:4860::8888", "100.64.0.1")) assertFalse(bad, Tls.isLocal(InetAddress.getByName(bad)))
    }
}
