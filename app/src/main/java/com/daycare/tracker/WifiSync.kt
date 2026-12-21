package com.daycare.tracker

import android.annotation.SuppressLint
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.math.BigInteger
import java.net.InetAddress
import java.net.InetSocketAddress
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.Certificate
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.KeyManager
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLException
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket
import javax.net.ssl.X509TrustManager
import javax.security.auth.x500.X500Principal
import kotlin.concurrent.thread

/** Length-prefixed frames: 4-byte big-endian size, then UTF-8 JSON. Sizes are checked before anything is allocated. */
internal object Frames {
    const val MAX = 6 * 1024 * 1024 // a full snapshot (5 MiB file limit) plus envelope
    const val MAX_PRE_TRUST = 4096 // an unpaired peer may only send small pairing frames

    fun write(out: OutputStream, data: ByteArray) {
        require(data.size <= MAX) { "frame too large" }
        val d = DataOutputStream(out)
        d.writeInt(data.size)
        d.write(data)
        d.flush()
    }

    fun read(input: InputStream, max: Int): ByteArray {
        val d = DataInputStream(input)
        val n = d.readInt()
        if (n < 0 || n > max) throw IOException("frame size $n")
        return ByteArray(n).also { d.readFully(it) }
    }
}

/**
 * Peer identity is a pinned certificate: every installation has an EC key in the Android Keystore with a self-signed
 * certificate, and a phone is trusted only if its certificate fingerprint was approved during pairing.
 */
internal object Tls {
    fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }
    fun fingerprint(c: Certificate): String = hex(MessageDigest.getInstance("SHA-256").digest(c.encoded))

    /** Short authentication string both people compare during pairing: 80 bits of SHA-256 over both fingerprints. */
    fun sas(a: String, b: String): String = hex(MessageDigest.getInstance("SHA-256").digest(listOf(a, b).sorted().joinToString("").toByteArray())).take(20)

    fun context(km: Array<KeyManager>, tm: X509TrustManager): SSLContext =
        SSLContext.getInstance("TLS").apply { init(km, arrayOf(tm), SecureRandom()) }

    fun protocols(supported: Array<String>): Array<String> = supported.filter { it == "TLSv1.3" || it == "TLSv1.2" }.toTypedArray()

    /** Wi-Fi sync never talks beyond the local network. */
    fun isLocal(a: InetAddress): Boolean {
        if (a.isLoopbackAddress || a.isLinkLocalAddress || a.isSiteLocalAddress) return true
        val b = a.address
        return b.size == 16 && (b[0].toInt() and 0xfe) == 0xfc // IPv6 unique local fc00::/7
    }
}

// Both trust managers replace CA validation with certificate pinning on purpose (see the class comments); lint warns about any custom one.
/** Server side: any client may complete the handshake only if [allow] approves its certificate fingerprint. */
@SuppressLint("CustomX509TrustManager")
internal class ServerTrust(private val allow: (String) -> Boolean) : X509TrustManager {
    override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {
        if (chain.isEmpty() || !allow(Tls.fingerprint(chain[0]))) throw CertificateException("peer is not trusted")
    }

    override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) = throw CertificateException("not a client")
    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
}

/** Client side: the server must present exactly the pinned certificate. [pin] is null only while pairing, which a person verifies. */
@SuppressLint("CustomX509TrustManager")
internal class ClientTrust(private val pin: String?) : X509TrustManager {
    override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = throw CertificateException("not a server")
    override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
        if (chain.isEmpty()) throw CertificateException("no certificate")
        if (pin != null && Tls.fingerprint(chain[0]) != pin) throw CertificateException("peer certificate changed")
    }

    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
}

private class ConnectFail(val code: String) : Exception(code)

/**
 * Local Wi-Fi synchronization transport: NSD discovery, pinned mutual-TLS sockets, pairing trust. It never reads or writes
 * the ledger: it relays framed JSON between the authenticated peer and the page (sync.js holds the protocol and decisions).
 * Everything runs only while the app is in the foreground.
 */
class WifiSync(private val app: Context, private val emit: (JSONObject) -> Unit) {
    private class Peer(val key: String, val name: String, val model: String, val pairable: Boolean, val fp16: String, val addr: InetAddress, val port: Int)

    private val prefs = app.getSharedPreferences("wifi_sync", Context.MODE_PRIVATE) // device-local; excluded from backup
    private val main = Handler(Looper.getMainLooper())
    private val lifecycle = Executors.newSingleThreadExecutor() // start and stop run in order, off the UI thread
    private val seq = AtomicInteger()
    private val peers = ConcurrentHashMap<String, Peer>()
    private val endpoints = ConcurrentHashMap<String, InetSocketAddress>() // where a nudging peer can be reached
    private val sessions = ConcurrentHashMap<String, Session>()
    private val cancelled = ConcurrentHashMap.newKeySet<String>() // IDs the page closed before their connection was registered
    private val inFlight = ConcurrentHashMap.newKeySet<String>() // IDs of outgoing connections not yet finished
    private val resolveQueue = ArrayDeque<NsdServiceInfo>()
    private val retries = ConcurrentHashMap<String, Int>()
    private var resolving = false

    @Volatile private var running = false
    @Volatile private var uiEpoch = 0 // changes whenever Settings closes, so a pairing begun in an earlier visit cannot continue
    private val pending = ConcurrentHashMap.newKeySet<SSLSocket>() // connecting or handshaking sockets, closed when the app pauses
    @Volatile private var discEpoch = 0 // changes when discovery stops; resolves begun earlier are ignored
    @Volatile private var generation = 0 // changes on every start and stop, so work begun before a pause can never join a later run
    @Volatile private var uiOn = false
    @Volatile private var pairUntil = 0L // elapsedRealtime until which this phone is open to new pairing (0 = closed)
    @Volatile private var pairWindow = 0 // identifies one window, so an old expiry timer cannot close a newer one
    @Volatile private var wifi = false
    @Volatile private var pairingSid: String? = null
    private var keys: Array<KeyManager>? = null
    private var myFp = ""
    private var server: SSLServerSocket? = null
    private var netCallback: ConnectivityManager.NetworkCallback? = null
    private var regListener: NsdManager.RegistrationListener? = null
    private var discListener: NsdManager.DiscoveryListener? = null

    /** New pairing is possible only for 60 s after the person pressed "Pair device", on an unpaired phone with Settings open. */
    private fun pairOpen() = running && uiOn && trustedFp == null && SystemClock.elapsedRealtime() < pairUntil

    private fun openPairWindow() {
        if (!running || !uiOn || trustedFp != null) return
        pairUntil = SystemClock.elapsedRealtime() + PAIR_WINDOW_MS
        val id = ++pairWindow
        main.postDelayed({ lifecycle.execute { if (pairWindow == id) closePairWindow() } }, PAIR_WINDOW_MS)
        peers.clear() // what was cached about other phones may be out of date; discovery starts again below
        if (wifi) restartNsd() // advertise as pairable, and look again for phones doing the same
        publish()
    }

    private fun closePairWindow() { // a pairing already in progress finishes; no new one can start and the advertisement changes back
        if (pairUntil == 0L) return
        pairUntil = 0L
        pairWindow++
        peers.clear()
        if (running && wifi) restartNsd()
        publish()
    }

    private val trustedFp get() = prefs.getString("peerFp", null)
        // The phone's own name for itself (Samsung: "Galaxy S23"), else the Android model identifier.
    private val model: String get() = runCatching { Settings.Global.getString(app.contentResolver, "device_name") }.getOrNull()
        ?.let(::clean)?.takeIf { it.isNotEmpty() } ?: clean(Build.MODEL).ifEmpty { "Android phone" }
    private val alias get() = prefs.getString("name", null) ?: model

    // ---------------- lifecycle ----------------
    fun start() { lifecycle.execute { startNow() } }
    fun stop() { lifecycle.execute { stopNow() } }

    private fun startNow() {
        if (running) return
        running = true
        val gen = ++generation
        try {
            if (keys == null) loadIdentity()
            val ctx = Tls.context(keys!!, ServerTrust { fp -> trustedFp.let { t -> fp == t || (t == null && pairOpen() && pairingSid == null) } })
            val ss = ctx.serverSocketFactory.createServerSocket(0) as SSLServerSocket
            ss.needClientAuth = true
            ss.enabledProtocols = Tls.protocols(ss.supportedProtocols)
            server = ss
            thread(name = "sync-accept") { acceptLoop(ss, gen) }
            watchWifi()
        } catch (e: Exception) {
            running = false
        }
        publish()
    }

    private fun stopNow() {
        if (!running) return
        running = false
        generation++
        pairUntil = 0L; pairWindow++
        wifi = false
        unwatchWifi()
        stopNsd()
        runCatching { server?.close() }
        server = null
        sessions.values.toList().forEach { it.close(true) }
        pending.toList().forEach { runCatching { it.close() } }
        peers.clear(); endpoints.clear(); retries.clear()
        synchronized(resolveQueue) { resolveQueue.clear(); resolving = false }
        publish()
    }

    private fun loadIdentity() {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        if (!ks.containsAlias(ALIAS)) {
            val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_NONE, KeyProperties.DIGEST_SHA256)
                .setCertificateSubject(X500Principal("CN=DayCare sync"))
                .setCertificateSerialNumber(BigInteger.valueOf(System.currentTimeMillis()))
                .build()
            KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply { initialize(spec) }.generateKeyPair()
        }
        myFp = Tls.fingerprint(ks.getCertificate(ALIAS))
        keys = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(ks, null) }.keyManagers
    }

    // ---------------- Wi-Fi state ----------------
    private fun watchWifi() {
        val cm = app.getSystemService(ConnectivityManager::class.java) ?: return
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) { wifi = true; lifecycle.execute { if (running) { restartNsd(); publish() } } }
            override fun onLost(network: Network) {
                wifi = false
                lifecycle.execute {
                    stopNsd(); peers.clear(); endpoints.clear()
                    sessions.values.toList().forEach { it.close(true) } // sync is Wi-Fi only: nothing continues over another route
                    pending.toList().forEach { runCatching { it.close() } }
                    publish()
                }
            }
        }
        try {
            cm.registerNetworkCallback(NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI).build(), cb)
            netCallback = cb
        } catch (e: SecurityException) { /* no network state: Wi-Fi shows as unavailable */ }
    }

    private fun unwatchWifi() {
        val cb = netCallback ?: return
        netCallback = null
        runCatching { app.getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(cb) }
    }

    // ---------------- discovery (NSD / mDNS); the advertisement carries only a version, a fingerprint prefix and the alias ----------------
    @Suppress("DEPRECATION")
    private fun restartNsd() {
        stopNsd()
        val nsd = app.getSystemService(NsdManager::class.java) ?: return
        val ss = server ?: return
        if (!running || !wifi) return
        val info = NsdServiceInfo().apply {
            serviceName = "DayCare-" + myFp.take(8)
            serviceType = SERVICE_TYPE
            port = ss.localPort
            setAttribute("v", PROTOCOL)
            setAttribute("fp", myFp.take(16))
            setAttribute("n", alias)
            setAttribute("m", model)
            setAttribute("p", if (pairOpen()) "1" else "0") // open to pairing right now
        }
        val reg = object : NsdManager.RegistrationListener {
            override fun onServiceRegistered(i: NsdServiceInfo) {}
            override fun onRegistrationFailed(i: NsdServiceInfo, code: Int) {}
            override fun onServiceUnregistered(i: NsdServiceInfo) {}
            override fun onUnregistrationFailed(i: NsdServiceInfo, code: Int) {}
        }
        regListener = reg
        runCatching { nsd.registerService(info, NsdManager.PROTOCOL_DNS_SD, reg) }
        if (uiOn) startDiscovery()
    }

    private fun startDiscovery() {
        val nsd = app.getSystemService(NsdManager::class.java) ?: return
        if (discListener != null || !running || !wifi) return
        val epoch = discEpoch
        val d = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(type: String) {}
            override fun onDiscoveryStopped(type: String) {}
            override fun onStartDiscoveryFailed(type: String, code: Int) { discListener = null }
            override fun onStopDiscoveryFailed(type: String, code: Int) {}
            override fun onServiceLost(i: NsdServiceInfo) { if (epoch == discEpoch) { peers.remove(i.serviceName); publish() } }
            override fun onServiceFound(i: NsdServiceInfo) {
                if (epoch != discEpoch) return // a late callback of a listener that was already stopped
                if (i.serviceName == "DayCare-" + myFp.take(8)) return
                synchronized(resolveQueue) { resolveQueue.addLast(i) }
                pumpResolve()
            }
        }
        discListener = d
        runCatching { nsd.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, d) }.onFailure { discListener = null }
    }

    private fun stopDiscovery() {
        discEpoch++
        val d = discListener ?: return
        discListener = null
        runCatching { app.getSystemService(NsdManager::class.java)?.stopServiceDiscovery(d) }
        synchronized(resolveQueue) { resolveQueue.clear() }
    }

    private fun stopNsd() {
        stopDiscovery()
        val r = regListener ?: return
        regListener = null
        runCatching { app.getSystemService(NsdManager::class.java)?.unregisterService(r) }
    }

    @Suppress("DEPRECATION")
    private fun pumpResolve() { // NSD resolves one service at a time
        val next = synchronized(resolveQueue) {
            if (resolving || resolveQueue.isEmpty()) null else { resolving = true; resolveQueue.removeFirst() }
        } ?: return
        val nsd = app.getSystemService(NsdManager::class.java)
        val epoch = discEpoch
        val finish = { synchronized(resolveQueue) { resolving = false }; pumpResolve() }
        try {
            nsd!!.resolveService(next, object : NsdManager.ResolveListener {
                override fun onResolveFailed(i: NsdServiceInfo, code: Int) {
                    val n = retries.merge(i.serviceName, 1, Int::plus) ?: 1
                    if (n <= 2 && running) main.postDelayed({ if (epoch == discEpoch) { synchronized(resolveQueue) { resolveQueue.addLast(i) }; pumpResolve() } }, 1000L * n)
                    finish()
                }

                override fun onServiceResolved(i: NsdServiceInfo) { retries.remove(i.serviceName); if (epoch == discEpoch) learn(i); finish() }
            })
        } catch (e: Exception) { finish() }
    }

    @Suppress("DEPRECATION")
    private fun learn(i: NsdServiceInfo) {
        if (!running || !uiOn || !wifi) return // a late callback from before a pause or from closed Settings
        val a = i.attributes
        val fp16 = a["fp"]?.toString(Charsets.UTF_8) ?: return
        val name = a["n"]?.toString(Charsets.UTF_8)?.let(::clean)?.takeIf { it.isNotEmpty() } ?: return
        val pairable = a["p"]?.toString(Charsets.UTF_8) == "1"
        val mdl = a["m"]?.toString(Charsets.UTF_8)?.let(::clean) ?: "" // older builds do not advertise one
        val host = i.host ?: return
        if (a["v"]?.toString(Charsets.UTF_8) != PROTOCOL || fp16 == myFp.take(16) || !Regex("[0-9a-f]{16}").matches(fp16)) return
        if (!Tls.isLocal(host) || i.port !in 1024..65535) return
        peers[i.serviceName] = Peer(i.serviceName, name, mdl, pairable, fp16, host, i.port)
        publish()
    }

    // ---------------- sessions ----------------
    private inner class Session(val sid: String, val sock: SSLSocket, val peerFp: String, val trusted: Boolean, val pairing: Boolean, val ui: Int) {
        private val input = BufferedInputStream(sock.inputStream)
        private val writer = Executors.newSingleThreadExecutor()
        @Volatile var closed = false

        fun run() { // reads frames until the peer or an error ends the session
            try {
                sock.soTimeout = if (pairing) PAIR_IDLE_MS else IDLE_MS
                while (!closed) {
                    val f = JSONObject(String(Frames.read(input, if (trusted) Frames.MAX else Frames.MAX_PRE_TRUST), Charsets.UTF_8))
                    val t = f.optString("t")
                    if (!trusted && t !in PAIR_FRAMES) return // an unpaired peer may only send pairing frames
                    if (t == "nudge") learnEndpoint(f)
                    emit(event("frame", sid).put("frame", f))
                }
            } catch (e: Exception) { /* ends the session */ } finally { close(true) }
        }

        private fun learnEndpoint(f: JSONObject) {
            val port = f.optInt("port", -1)
            if (port in 1024..65535 && Tls.isLocal(sock.inetAddress)) endpoints[peerFp] = InetSocketAddress(sock.inetAddress, port)
        }

        fun send(frame: JSONObject) {
            val t = frame.optString("t")
            if (!trusted && t !in PAIR_FRAMES) return
            if (t == "nudge") server?.let { frame.put("port", it.localPort) }
            val bytes = frame.toString().toByteArray(Charsets.UTF_8)
            if (bytes.size > Frames.MAX) { close(true); return }
            try {
                writer.execute { try { Frames.write(sock.outputStream, bytes) } catch (e: Exception) { close(true) } }
            } catch (e: RejectedExecutionException) { /* already closed */ }
        }

        fun closeAfterWrites() { // frames queued by the page go out first
            try { writer.execute { close(false) } } catch (e: RejectedExecutionException) { close(false) }
        }

        fun close(notify: Boolean) {
            if (closed) return
            closed = true
            sessions.remove(sid)
            if (pairingSid == sid) pairingSid = null
            writer.shutdown()
            runCatching { sock.close() }
            if (notify) emit(event("closed", sid))
        }
    }

    private fun event(type: String, sid: String) = JSONObject().put("type", type).put("sid", sid)

    private fun alive(gen: Int) = running && generation == gen

    private fun acceptLoop(ss: SSLServerSocket, gen: Int) {
        while (alive(gen) && !ss.isClosed) {
            val s = try { ss.accept() as SSLSocket } catch (e: Exception) { return }
            val ui = uiEpoch
            pending.add(s)
            if (!alive(gen)) { runCatching { s.close() }; pending.remove(s); return } // stopNow sweeps `pending` after clearing `running`
            thread(name = "sync-in") { handleIncoming(s, gen, ui) }
        }
    }

    private fun handleIncoming(s: SSLSocket, gen: Int, ui: Int) {
        val sid = "i" + seq.incrementAndGet()
        var ses: Session? = null
        try {
            if (!alive(gen) || sessions.size >= MAX_SESSIONS || !Tls.isLocal(s.inetAddress)) { s.close(); return }
            s.soTimeout = HANDSHAKE_MS
            s.startHandshake()
            val fp = Tls.fingerprint(s.session.peerCertificates[0])
            val trusted = fp == trustedFp
            if (!alive(gen)) { s.close(); return } // the app went to the background during the handshake
            if (!trusted) { // first-time pairing: only inside the 60 s window, nothing is paired yet and no other pairing runs
                if (!pairOpen()) { s.close(); return }
                synchronized(this) { if (pairingSid != null || !pairOpen()) { s.close(); return }; pairingSid = sid }
            }
            val created = Session(sid, s, fp, trusted, !trusted, ui)
            ses = created
            sessions[sid] = created
            pending.remove(s)
            if (!alive(gen) || (created.pairing && (!uiOn || uiEpoch != created.ui)) || (trusted && trustedFp != fp)) { created.close(false); return } // paused, Settings closed or peer forgotten meanwhile
            val ev = event("incoming", sid).put("trusted", trusted)
            if (!trusted) ev.put("sas", Tls.sas(myFp, fp))
            emit(ev)
            created.run()
        } catch (e: Exception) { ses?.close(true) ?: runCatching { s.close() } }
        finally { pending.remove(s) }
    }

    private fun connect(sid: String, target: String, key: String?) {
        val gen = generation
        val ui = uiEpoch
        thread(name = "sync-out") {
            var s: SSLSocket? = null
            var registered = false
            try {
                if (!alive(gen) || sessions.size >= MAX_SESSIONS) throw ConnectFail("unavailable")
                val pin: String?
                val addr: InetSocketAddress
                if (target == "pair") {
                    if (!pairOpen()) throw ConnectFail("unavailable")
                    val p = peers[key]?.takeIf { it.pairable } ?: throw ConnectFail("unavailable")
                    pin = null; addr = InetSocketAddress(p.addr, p.port)
                } else {
                    pin = trustedFp ?: throw ConnectFail("untrusted")
                    addr = peers.values.firstOrNull { it.fp16 == pin.take(16) }?.let { InetSocketAddress(it.addr, it.port) }
                        ?: endpoints[pin] ?: throw ConnectFail("unavailable")
                }
                if (!Tls.isLocal(addr.address)) throw ConnectFail("unavailable")
                s = Tls.context(keys!!, ClientTrust(pin)).socketFactory.createSocket() as SSLSocket
                pending.add(s)
                if (!alive(gen)) throw ConnectFail("unavailable")
                s.enabledProtocols = Tls.protocols(s.supportedProtocols)
                s.soTimeout = HANDSHAKE_MS
                s.connect(addr, CONNECT_MS)
                s.startHandshake()
                val fp = Tls.fingerprint(s.session.peerCertificates[0])
                if (pin != null && fp != pin) throw ConnectFail("untrusted")
                if (pin == null) synchronized(this) { if (pairingSid != null || !pairOpen()) throw ConnectFail("unavailable"); pairingSid = sid } // our own window may have ended during the handshake
                if (cancelled.remove(sid) || !alive(gen)) { if (pairingSid == sid) pairingSid = null; s.close(); if (!alive(gen)) emit(event("openFail", sid).put("error", "unavailable")); return@thread }
                val ses = Session(sid, s, fp, pin != null, pin == null, ui)
                sessions[sid] = ses
                registered = true
                pending.remove(s)
                if (cancelled.contains(sid)) { ses.close(false); return@thread } // the page gave up while the handshake finished
                if (!alive(gen) || (ses.pairing && (!uiOn || uiEpoch != ses.ui)) || (pin != null && trustedFp != pin)) { ses.close(true); return@thread } // paused, Settings closed or peer forgotten meanwhile
                val ev = event("open", sid)
                if (pin == null) ev.put("sas", Tls.sas(myFp, fp))
                emit(ev)
                ses.run()
            } catch (e: Exception) {
                runCatching { s?.close() }
                if (!registered) {
                    if (pairingSid == sid) pairingSid = null
                    val code = when {
                        e is ConnectFail -> e.code
                        e is SSLException -> if (target == "pair") "pairRefused" else "untrusted"
                        else -> "unavailable"
                    }
                    emit(event("openFail", sid).put("error", code))
                }
            } finally { s?.let { pending.remove(it) }; cancelled.remove(sid); inFlight.remove(sid) }
        }
    }

    // ---------------- messages from the page ----------------
    fun handle(m: JSONObject) {
        val sid = m.optString("sid")
        when (m.optString("action")) {
            "net" -> { val on = m.optBoolean("ui"); lifecycle.execute { setUi(on) }; }
            "connect" -> if (SID.matches(sid) && !sessions.containsKey(sid) && inFlight.add(sid)) { // one connection per page-chosen ID
                val target = m.optString("target")
                if (target == "trusted" || target == "pair") connect(sid, target, m.optString("key"))
            }
            "send" -> sessions[sid]?.send(m.optJSONObject("frame") ?: return)
            "close" -> sessions[sid]?.closeAfterWrites() ?: cancelled.add(sid) // not connected yet: connect() sees the mark
            "trust" -> { val n = m.optString("name"); val ses = sessions[sid]; lifecycle.execute { trust(ses, n) } } // the session is looked up now: the page closes it right after
            "forget" -> lifecycle.execute { forget() }
            "pairwin" -> lifecycle.execute { openPairWindow() }
            "rename" -> rename(m.optString("name"))
            "peer" -> lifecycle.execute { remember(m.optString("name"), m.optString("model")) }
            "synced" -> { prefs.edit().putLong("last", System.currentTimeMillis()).apply(); publish() }
        }
    }

    private fun setUi(on: Boolean) {
        val wasOpen = pairUntil != 0L
        if (!on) { uiEpoch++; pairUntil = 0L; pairWindow++ }
        uiOn = on
        if (running) {
            if (on) startDiscovery() else {
                if (wasOpen && wifi) restartNsd() // stop advertising as pairable
                stopDiscovery(); peers.clear()
                sessions.values.filter { it.pairing }.forEach { it.close(true) } // pairing needs Settings on screen
            }
        }
        publish()
    }

    private fun trust(s: Session?, name: String) {
        if (s == null || !s.pairing || !uiOn || s.ui != uiEpoch || trustedFp != null) return // only a pairing begun during this visit to Settings (closing Settings changes the epoch)
        val n = clean(name).ifEmpty { "Paired phone" }
        pairUntil = 0L; pairWindow++
        prefs.edit().putString("peerFp", s.peerFp).putString("peerName", n).remove("peerModel").remove("last").apply()
        if (running && wifi) restartNsd() // no longer advertised as pairable
        publish()
    }

    private fun forget() {
        val fp = trustedFp
        prefs.edit().remove("peerFp").remove("peerName").remove("peerModel").remove("last").apply()
        if (fp != null) { endpoints.remove(fp); sessions.values.filter { it.peerFp == fp }.forEach { it.close(true) } }
        publish()
    }

    private fun rename(name: String) {
        val n = clean(name)
        if (n.isEmpty()) return
        prefs.edit().putString("name", n).apply()
        lifecycle.execute { if (running) restartNsd() }
        publish()
    }

    private fun remember(name: String, mdl: String) { // what the paired phone told us over the pinned connection, kept for when it is offline
        if (trustedFp == null) return
        val n = clean(name).ifEmpty { return }
        val m = clean(mdl)
        if (n == prefs.getString("peerName", null) && m == prefs.getString("peerModel", "")) return // repeated probes change nothing
        prefs.edit().putString("peerName", n).putString("peerModel", m).apply()
        publish()
    }

    private fun clean(s: String) = s.filter { !it.isISOControl() }.trim().take(30)

    private fun publish() {
        val t = trustedFp
        val list = JSONArray()
        val open = pairOpen()
        peers.values.sortedBy { it.name }.forEach {
            val isTrusted = t != null && it.fp16 == t.take(16)
            if (!isTrusted && !(open && it.pairable)) return@forEach // other phones are never shown unless both sides opened pairing
            list.put(JSONObject().put("key", it.key).put("name", it.name).put("model", it.model).put("trusted", isTrusted))
        }
        emit(JSONObject().put("type", "net").put("name", alias).put("model", model).put("pairing", open).put("wifi", running && wifi).put("peers", list)
            .put("trusted", if (t == null) JSONObject.NULL else JSONObject().put("name", prefs.getString("peerName", "Paired phone")).put("model", prefs.getString("peerModel", "")))
            .put("last", if (prefs.contains("last")) prefs.getLong("last", 0) else JSONObject.NULL))
    }

    private companion object {
        const val ALIAS = "daycare-sync-v1"
        const val SERVICE_TYPE = "_daycaresync._tcp."
        const val PROTOCOL = "1"
        const val MAX_SESSIONS = 4
        const val HANDSHAKE_MS = 10_000
        const val CONNECT_MS = 5_000
        const val IDLE_MS = 90_000
        const val PAIR_IDLE_MS = 150_000
        const val PAIR_WINDOW_MS = 60_000L
        val PAIR_FRAMES = setOf("pair", "pairok", "pairno")
        val SID = Regex("c[0-9]{1,9}")
    }
}
