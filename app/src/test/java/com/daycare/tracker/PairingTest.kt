package com.daycare.tracker

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.ConnectException
import java.net.SocketTimeoutException
import javax.net.ssl.SSLHandshakeException

/**
 * The pairing dialogue on the plain JVM with deterministic fault injection: frames travel through queues that the test pumps,
 * drops or cuts, and the "disk" (a FakeStore) outlives the sessions, as the preferences do across a restart.
 */
class PairingTest {
    private class FakeStore : TrustStore {
        var t: String? = null; var p: Pending? = null; var acked = false
        var failPending = false; var failPromote = false
        override val trusted get() = t
        override val pending get() = p
        override fun setPending(fp: String, name: String): Boolean { if (failPending) return false; p = Pending(fp, name, 0); return true }
        override fun promote(fp: String): Boolean {
            if (failPromote) return false
            if (t == fp) { p = null; return true }
            val q = p?.takeIf { it.fp == fp } ?: return false
            t = fp; p = null; acked = false; return true
        }
        override fun setAck(on: Boolean) { acked = on }
        override fun clearPending(): Boolean { p = null; return true }
    }

    private class Side(val fp: String, val store: FakeStore = FakeStore(), val role: String = "viewer") {
        val events = mutableListOf<PairEvent>()
        val inbox = ArrayDeque<PFrame>()
        lateinit var session: PairSession
        fun phases() = events.map { it.phase }
        fun last() = events.last()
    }

    /** Two sessions joined by queues. [drop] discards a frame instead of delivering it. */
    private class Wire(val a: Side, val b: Side, modeA: PairSession.Mode = PairSession.Mode.FRESH, modeB: PairSession.Mode = PairSession.Mode.FRESH) {
        var drop: (String, PFrame) -> Boolean = { _, _ -> false }
        val sent = mutableListOf<Pair<String, String>>()
        init {
            fun make(me: Side, you: Side, mode: PairSession.Mode, who: String) {
                me.session = PairSession(me.store, you.fp, mode, "phone-$who", me.role,
                    { f -> sent += who to f["t"].orEmpty(); if (!drop(who, f)) you.inbox.addLast(f) }, { e -> me.events += e }, { })
            }
            make(a, b, modeA, "A"); make(b, a, modeB, "B")
        }
        fun start(initiatorFirst: Boolean = true) { if (initiatorFirst) { a.session.start(); b.session.start() } else { b.session.start(); a.session.start() } }
        fun pump() {
            var moved = true
            while (moved) {
                moved = false
                a.inbox.removeFirstOrNull()?.let { a.session.onFrame(it); moved = true }
                b.inbox.removeFirstOrNull()?.let { b.session.onFrame(it); moved = true }
            }
        }
        fun cut() { a.inbox.clear(); b.inbox.clear(); a.session.onClosed(); b.session.onClosed() }
    }

    private val fa = "a".repeat(64)
    private val fb = "b".repeat(64)
    private fun pair(modeA: PairSession.Mode = PairSession.Mode.FRESH, modeB: PairSession.Mode = PairSession.Mode.FRESH, a: Side = Side(fa, role = "admin"), b: Side = Side(fb)) = Wire(a, b, modeA, modeB)

    @Test fun firstPairingEndsWithTrustAndConfirmationOnBothPhones() {
        val w = pair(); w.start(); w.pump()
        assertEquals(listOf("confirm"), w.a.phases()); assertEquals("phone-B", w.a.last().name); assertEquals("viewer", w.a.last().role)
        assertNull(w.a.store.trusted); assertNull(w.b.store.trusted)
        w.a.session.approve(true, "admin"); w.pump()
        assertNull("one approval is not trust", w.a.store.trusted); assertEquals(fb, w.a.store.pending?.fp)
        w.b.session.approve(true, "viewer"); w.pump()
        assertEquals(fb, w.a.store.trusted); assertEquals(fa, w.b.store.trusted)
        assertTrue(w.a.store.acked); assertTrue(w.b.store.acked); assertNull(w.a.store.pending); assertNull(w.b.store.pending)
        assertTrue("paired" in w.a.phases() && "paired" in w.b.phases())
    }

    @Test fun disconnectBeforeEitherApprovalStoresNothing() {
        val w = pair(); w.start(); w.pump(); w.cut()
        for (s in listOf(w.a, w.b)) { assertNull(s.store.trusted); assertNull(s.store.pending); assertEquals("failed", s.last().phase); assertEquals("CLOSED", s.last().error) }
    }

    @Test fun disconnectAfterOneApprovalKeepsOnlyThatApprovalAsPending() {
        val w = pair(); w.start(); w.pump()
        w.a.session.approve(true, "admin"); w.pump(); w.cut()
        assertNull(w.a.store.trusted); assertEquals(fb, w.a.store.pending?.fp); assertEquals("pending", w.a.last().phase)
        assertNull(w.b.store.trusted); assertNull(w.b.store.pending); assertEquals("failed", w.b.last().phase)
    }

    @Test fun disconnectAfterBothApprovalsButBeforeDeliveryLeavesOneSideTrustingAndTheOtherPending_andResumeRepairsIt() {
        val w = pair(); w.start(); w.pump()
        w.a.session.approve(true, "admin"); w.pump()
        w.drop = { who, _ -> who == "B" } // nothing B says reaches A: the link dies right after B approves
        w.b.session.approve(true, "viewer"); w.pump(); w.cut()
        assertEquals("B trusts A", fa, w.b.store.trusted); assertFalse(w.b.store.acked)
        assertNull("A never learned of B's approval", w.a.store.trusted); assertEquals(fb, w.a.store.pending?.fp)
        // later: B resumes to A, with no new approval by either person
        val confirms = w.a.phases().count { it == "confirm" } + w.b.phases().count { it == "confirm" }
        val r = pair(PairSession.Mode.RESUME_ACCEPT, PairSession.Mode.RESUME_INIT, w.a, w.b)
        r.start(); r.pump()
        assertEquals(fb, w.a.store.trusted); assertNull(w.a.store.pending); assertTrue("B now knows A trusts it", w.b.store.acked)
        assertEquals("no new code dialog on either phone", confirms, r.a.phases().count { it == "confirm" } + r.b.phases().count { it == "confirm" })
    }

    @Test fun oneSideCannotSaveTrust_theOtherStillResumes() {
        val w = pair(); w.start(); w.pump()
        w.a.session.approve(true, "admin"); w.pump()
        w.b.store.failPromote = true
        w.b.session.approve(true, "viewer"); w.pump()
        assertEquals("STORAGE", w.b.last().error); assertNull(w.b.store.trusted); assertEquals(fa, w.b.store.pending?.fp)
        assertEquals("A had both approvals", fb, w.a.store.trusted)
        w.cut()
        w.b.store.failPromote = false
        val r = pair(PairSession.Mode.RESUME_INIT, PairSession.Mode.RESUME_ACCEPT, w.a, w.b) // A trusts and is unconfirmed; B is pending
        r.start(); r.pump()
        assertEquals(fa, w.b.store.trusted); assertTrue(w.a.store.acked)
    }

    @Test fun lostFinalAcknowledgementIsRepairedByResume() {
        val w = pair(); w.start(); w.pump()
        w.drop = { _, f -> f["t"] == "paired" }
        w.a.session.approve(true, "admin"); w.b.session.approve(true, "viewer"); w.pump(); w.cut()
        assertEquals(fb, w.a.store.trusted); assertEquals(fa, w.b.store.trusted); assertFalse(w.a.store.acked); assertFalse(w.b.store.acked)
        val r = pair(PairSession.Mode.RESUME_INIT, PairSession.Mode.RESUME_ACCEPT, w.a, w.b); r.start(); r.pump()
        assertTrue(w.a.store.acked)
        val r2 = pair(PairSession.Mode.RESUME_ACCEPT, PairSession.Mode.RESUME_INIT, w.a, w.b); r2.start(); r2.pump()
        assertTrue(w.b.store.acked)
        assertEquals(fb, w.a.store.trusted); assertEquals(fa, w.b.store.trusted)
    }

    @Test fun saveFailureWhenApprovingStoresNothingAndTellsTheOtherPhone() {
        val w = pair(); w.start(); w.pump()
        w.a.store.failPending = true
        w.a.session.approve(true, "admin"); w.pump()
        assertEquals("STORAGE", w.a.last().error); assertNull(w.a.store.pending); assertNull(w.a.store.trusted)
        assertEquals("DECLINED_REMOTE", w.b.last().error); assertNull(w.b.store.pending)
    }

    @Test fun declineByTheOtherPersonClearsTheStoredApproval() {
        val w = pair(); w.start(); w.pump()
        w.a.session.approve(true, "admin"); w.pump()
        w.b.session.approve(false, ""); w.pump()
        assertEquals("DECLINED_REMOTE", w.a.last().error); assertNull(w.a.store.pending); assertNull(w.a.store.trusted)
        assertEquals("DECLINED_LOCAL", w.b.last().error); assertNull(w.b.store.trusted)
    }

    @Test fun restartDuringPairingKeepsOnlyWhatPeopleApproved() {
        val w = pair(); w.start(); w.pump()
        w.a.session.approve(true, "admin"); w.pump()
        val disk = w.a.store // the process dies: sessions are gone, preferences remain
        val fresh = Side(fa, disk)
        val r = Wire(fresh, Side(fb), PairSession.Mode.RESUME_ACCEPT, PairSession.Mode.RESUME_INIT)
        r.b.store.t = fa // the other phone had finished
        r.start(); r.pump()
        assertEquals(fb, disk.trusted)
        assertTrue(r.b.store.acked)
    }

    @Test fun resumeAgainstAPhoneWithNothingStoredFallsBackToConfirmingTheCodeAgain() {
        val a = Side(fa, role = "admin"); val b = Side(fb); b.store.t = fa // B trusts A (the failed state seen on the phones); A trusts nobody
        val w = Wire(a, b, PairSession.Mode.FRESH, PairSession.Mode.RESUME_INIT)
        w.start(false); w.pump()
        assertEquals("confirm", a.last().phase); assertEquals("confirm", b.last().phase)
        a.session.approve(true, "admin"); b.session.approve(true, "viewer"); w.pump()
        assertEquals(fb, a.store.trusted); assertEquals(fa, b.store.trusted); assertTrue(a.store.acked && b.store.acked)
        assertNull(b.store.pending)
    }

    @Test fun repeatedAndLateFramesChangeNothing() {
        val w = pair(); w.start(); w.pump()
        w.a.session.approve(true, "admin"); w.b.session.approve(true, "viewer"); w.pump()
        val trusted = w.a.store.trusted; val n = w.a.events.size
        for (f in listOf(mapOf("t" to "pair", "proto" to "1", "name" to "x"), mapOf("t" to "pairok"), mapOf("t" to "paired"), mapOf("t" to "pairno"), mapOf("t" to "junk"))) w.a.session.onFrame(f)
        w.a.session.approve(true, "viewer"); w.a.session.onClosed()
        assertEquals(trusted, w.a.store.trusted); assertEquals(n, w.a.events.size); assertEquals(PairSession.S.DONE, w.a.session.state)
        // the same frame twice before the end is also harmless
        val w2 = pair(); w2.start()
        val hello = w2.a.inbox.first()
        w2.a.inbox.addFirst(hello); w2.pump()
        assertEquals(listOf("confirm"), w2.a.phases())
        w2.b.session.approve(true, "viewer"); w2.pump()
        val ok = w2.a.inbox.toList(); w2.a.inbox.addAll(ok); w2.pump() // duplicated pairok
        w2.a.session.approve(true, "admin"); w2.pump()
        assertEquals(1, w2.a.phases().count { it == "paired" }); assertEquals(fb, w2.a.store.trusted)
    }

    @Test fun approvalBeforeTheOtherPhonesHelloOrAfterTheEndIsIgnored() {
        val w = pair(); w.a.session.approve(true, "admin")
        assertNull(w.a.store.pending)
        w.a.session.onFrame(mapOf("t" to "pairok"))
        assertEquals("pairok before hello is a protocol error", "PROTOCOL", w.a.last().error)
    }

    @Test fun otherProtocolVersionsAndBadNamesAreRefused() {
        for ((f, code) in listOf(mapOf("t" to "pair", "proto" to "2", "name" to "x") to "PEER_NEWER", mapOf("t" to "pair", "proto" to "0", "name" to "x") to "PEER_OLDER", mapOf("t" to "pair", "proto" to "1", "name" to " ") to "PROTOCOL")) {
            val s = Side(fa); val ws = Wire(s, Side(fb)); ws.a.session.start(); ws.a.session.onFrame(f)
            assertEquals(code, s.last().error); assertNull(s.store.pending)
        }
    }

    @Test fun roleIsAnnouncedAndCarriedButNeverDecidesTrust() {
        val w = pair(); w.start(); w.pump()
        assertEquals("admin", w.b.last().role); assertEquals("viewer", w.a.last().role)
        w.a.session.approve(true, "admin"); w.b.session.approve(true, "admin"); w.pump() // both chose Main: the page warns, trust is unaffected
        assertEquals(fb, w.a.store.trusted)
        assertEquals("the page learns the role the other person chose", "admin", w.a.events.last { it.phase == "paired" }.role)
    }

    @Test fun onlyOneOfTwoSimultaneousConnectionsSurvivesOnBothPhones() {
        assertNotEquals(Pairing.keepOutgoing(fa, fb), Pairing.keepOutgoing(fb, fa))
        assertTrue(Pairing.keepOutgoing("0".repeat(64), "f".repeat(64)))
    }

    // ---- how failures are told apart (the old build showed one message for all of them) ----
    @Test fun failuresAreClassifiedByTheirCause() {
        assertEquals("untrusted", Tls.classify(SSLHandshakeException("x").initCause(java.security.cert.CertificateException("peer certificate changed"))))
        assertEquals("rejected", Tls.classify(javax.net.ssl.SSLException("Received fatal alert: certificate_unknown")))
        assertEquals("rejected", Tls.classify(javax.net.ssl.SSLException("error:10000416:SSL routines:OPENSSL_internal:SSLV3_ALERT_CERTIFICATE_UNKNOWN")))
        assertEquals("tls", Tls.classify(javax.net.ssl.SSLException("protocol version")))
        assertEquals("unreachable", Tls.classify(ConnectException("failed to connect")))
        assertEquals("timeout", Tls.classify(SocketTimeoutException("read timed out")))
        assertEquals("denied", Tls.classify(SecurityException("no")))
        assertEquals("denied", Tls.classify(java.net.SocketException("socket failed: EPERM (Operation not permitted)")))
        assertEquals("io", Tls.classify(java.io.EOFException()))
    }
}
