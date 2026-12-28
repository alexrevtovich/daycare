package com.daycare.tracker

/** Pairing frames are flat string maps, so the whole dialogue runs (and is tested) on the plain JVM. WifiSync turns them into JSON. */
internal typealias PFrame = Map<String, String>

internal class Pending(val fp: String, val name: String, val at: Long)

/**
 * Durable trust, owned by Kotlin alone (the page never decides who is trusted). A write returns false when it could not be saved,
 * and then changes nothing. `pending` means "this phone's person approved that certificate's code; the other phone has not confirmed yet".
 */
internal interface TrustStore {
    val trusted: String?
    val pending: Pending?
    fun setPending(fp: String, name: String): Boolean
    fun promote(fp: String): Boolean // pending -> trusted in one write; true too when fp is already trusted (repeating is harmless)
    fun setAck(on: Boolean) // whether the other phone is known to trust this one too
    fun clearPending(): Boolean
}

internal class PairEvent(val phase: String, val name: String = "", val role: String = "", val error: String = "")

internal object Pairing {
    /** Both phones pressed "Pair" at once, so two connections exist. Both apply this rule, so both keep the same one: the lower fingerprint's outgoing connection. */
    fun keepOutgoing(myFp: String, peerFp: String) = myFp < peerFp
}

/**
 * One pairing dialogue on one connection. Two people compare the same code. Each phone first durably stores its own person's
 * approval (pending), then sends `pairok`, and becomes trusted only when the other phone's `pairok` has arrived as well.
 * A dropped connection loses nothing: pending survives, and the phone that finished first resumes later (RESUME_INIT against
 * RESUME_ACCEPT) without a second approval, because the approval is already stored. A phone that has no stored approval answers
 * a resume with an ordinary hello, and then both people confirm the code again.
 */
internal class PairSession(
    private val store: TrustStore,
    private val peerFp: String,
    private var mode: Mode,
    private val myName: String,
    private val myRole: String,
    private val send: (PFrame) -> Unit,
    private val emit: (PairEvent) -> Unit,
    private val log: (String) -> Unit,
) {
    enum class Mode { FRESH, RESUME_INIT, RESUME_ACCEPT }
    enum class S { HELLO, CONFIRM, WAIT_REMOTE, WAIT_ACK, DONE, FAILED }

    var state = S.HELLO; private set
    private var peerName = ""
    private var peerRole = ""
    private var local = false // this phone's person approved, and it is stored
    private var remote = false // the other phone's pairok arrived

    private fun hello() = buildMap {
        put("t", "pair"); put("proto", "1"); put("name", myName); put("role", myRole)
        if (mode != Mode.FRESH) put("resume", "1")
    }

    @Synchronized fun start() { if (mode != Mode.RESUME_ACCEPT) send(hello()) } // a resuming acceptor only answers

    @Synchronized fun onFrame(f: PFrame) {
        if (state == S.DONE || state == S.FAILED) return // a late or repeated frame after the end changes nothing
        when (f["t"]) {
            "pair" -> if (state == S.HELLO) onHello(f) // a repeated hello is ignored
            "pairok" -> if (state == S.HELLO) fail("PROTOCOL") else if (mode != Mode.RESUME_INIT) {
                f["role"]?.takeIf { it == "admin" || it == "viewer" }?.let { peerRole = it } // the role the other person finally chose
                remote = true
                if (local) complete()
            }
            "paired" -> if (state == S.WAIT_ACK) { store.setAck(true); log("pair: the other phone confirmed it stored trust"); state = S.DONE }
            "pairno" -> fail(if (f["reason"] == "nopending") "NOT_PENDING" else "DECLINED_REMOTE")
            else -> fail("PROTOCOL")
        }
    }

    private fun onHello(f: PFrame) {
        val name = f["name"].orEmpty().filter { !it.isISOControl() }.trim().take(30)
        val proto = f["proto"]?.toIntOrNull() ?: 0
        if (proto != 1) return fail(if (proto > 1) "PEER_NEWER" else "PEER_OLDER")
        if (name.isEmpty()) return fail("PROTOCOL")
        peerName = name
        peerRole = f["role"].orEmpty().takeIf { it == "admin" || it == "viewer" } ?: ""
        val peerResumes = f["resume"] == "1"
        when {
            mode == Mode.RESUME_INIT && peerResumes && store.trusted == peerFp -> { // the other phone had stored our approval too
                local = true; state = S.WAIT_ACK
                send(mapOf("t" to "pairok", "role" to myRole))
            }
            mode == Mode.RESUME_ACCEPT && peerResumes && (store.pending?.fp == peerFp || store.trusted == peerFp) -> {
                local = true; state = S.WAIT_REMOTE
                send(hello())
            }
            else -> { // nothing stored to resume from: both people confirm the code
                if (mode == Mode.RESUME_ACCEPT) send(mapOf("t" to "pair", "proto" to "1", "name" to myName, "role" to myRole))
                mode = Mode.FRESH; state = S.CONFIRM
                emit(PairEvent("confirm", peerName, peerRole))
            }
        }
    }

    /** The person's decision. Approval is stored before the other phone is told. */
    @Synchronized fun approve(ok: Boolean, role: String) {
        if (state != S.CONFIRM) return
        if (!ok) { send(mapOf("t" to "pairno")); return fail("DECLINED_LOCAL") }
        if (!store.setPending(peerFp, peerName)) { send(mapOf("t" to "pairno")); return fail("STORAGE") }
        local = true; state = S.WAIT_REMOTE
        emit(PairEvent("waiting", peerName, peerRole))
        send(mapOf("t" to "pairok", "role" to role))
        if (remote) complete()
    }

    private fun complete() { // both people approved: this phone now trusts the other
        if (!store.promote(peerFp)) return fail("STORAGE") // pending stays stored, so the other phone can resume later
        state = S.WAIT_ACK
        emit(PairEvent("paired", peerName, peerRole))
        send(mapOf("t" to "paired"))
        if (mode == Mode.RESUME_ACCEPT) state = S.DONE // the resuming phone already trusts this one: nothing more to learn
    }

    @Synchronized fun onClosed() {
        when (state) {
            S.DONE, S.FAILED -> {}
            S.WAIT_ACK -> state = S.DONE // trusted already; the other phone's confirmation arrives on a later resume
            else -> fail("CLOSED")
        }
    }

    private fun fail(code: String) {
        if (state == S.DONE || state == S.FAILED) return
        val stored = local && code != "STORAGE" && code != "DECLINED_REMOTE" && code != "NOT_PENDING" && store.pending?.fp == peerFp
        state = S.FAILED
        if (code == "DECLINED_REMOTE") store.clearPending() // the other person said no: this phone's stored approval no longer waits for anything
        log("pair: ended $code")
        emit(PairEvent(if (stored) "pending" else "failed", peerName, peerRole, code))
    }
}
