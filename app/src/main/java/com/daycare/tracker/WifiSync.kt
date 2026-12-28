package com.daycare.tracker

import android.annotation.SuppressLint
import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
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
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.Closeable
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.math.BigInteger
import java.net.ConnectException
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NoRouteToHostException
import java.net.Socket
import java.net.SocketTimeoutException
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.Certificate
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.time.LocalTime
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

    private val REJECTED = Regex("(?i)certificate_unknown|bad_certificate|unknown_ca|certificate_required|ALERT_CERTIFICATE|ALERT_UNKNOWN_CA")
    private val DENIED = Regex("(?i)EPERM|permission denied|operation not permitted")

    /**
     * What a socket or TLS failure means for the person, read from the whole cause chain. TLS 1.3 reports a rejected client certificate
     * only on the first read after the handshake, so this is used for reads as well as for connects.
     */
    fun classify(e: Throwable): String {
        val chain = generateSequence(e) { it.cause }.take(6).toList()
        val text = chain.joinToString(" | ") { it.javaClass.simpleName + ":" + (it.message ?: "") }
        return when {
            "peer certificate changed" in text -> "untrusted" // the pinned phone now presents another certificate
            REJECTED.containsMatchIn(text) -> "rejected" // the other phone did not accept this phone's certificate
            chain.any { it is SecurityException } || DENIED.containsMatchIn(text) -> "denied"
            chain.any { it is SocketTimeoutException } -> "timeout"
            chain.any { it is ConnectException || it is NoRouteToHostException } -> "unreachable"
            chain.any { it is SSLException } -> "tls"
            else -> "io"
        }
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

private class ConnectFail(val code: String, detail: String = code) : Exception(detail)

/** The last events, newest last, for the Settings diagnostics. Never holds fingerprints beyond 8 characters, keys, addresses or ledger data. */
internal class DiagLog(private val out: (String, String) -> Unit = { _, _ -> }) {
    private val lines = ArrayDeque<String>()
    fun add(tag: String, msg: String) {
        synchronized(lines) { lines.addLast("${LocalTime.now().withNano(0)} $tag $msg"); while (lines.size > 80) lines.removeFirst() }
        out(tag, msg)
    }
    fun snapshot(): List<String> = synchronized(lines) { lines.toList() }
}

/**
 * Local Wi-Fi synchronization transport: NSD discovery, pinned mutual-TLS sockets, pairing trust. It never reads or writes
 * the ledger: it relays framed JSON between the authenticated peer and the page (sync.js holds the protocol and decisions).
 * Kotlin alone owns who is trusted ([PrefsStore], [PairSession]); the page only shows it and relays the person's approval.
 * Everything runs only while the app is visible.
 */
class WifiSync(private val app: Context, private val awake: (Boolean) -> Unit, private val emit: (JSONObject) -> Unit) {
    private class Peer(val key: String, val name: String, val model: String, val pairable: Boolean, val fp16: String, val addr: InetAddress, val port: Int)
    private class Active(val sid: String, val peerFp: String, val outgoing: Boolean, val session: Session)

    private val prefs = app.getSharedPreferences("wifi_sync", Context.MODE_PRIVATE) // device-local; excluded from backup
    private val store = PrefsStore()
    private val log = DiagLog { tag, msg -> Log.i("DayCareSync.$tag", msg) }
    private val main = Handler(Looper.getMainLooper())
    private val lifecycle = Executors.newSingleThreadExecutor() // start, stop and trust changes run in order, off the UI thread
    private val seq = AtomicInteger()
    private val peers = ConcurrentHashMap<String, Peer>()
    private val endpoints = ConcurrentHashMap<String, InetSocketAddress>() // where a trusted peer announced its listening port
    private val sessions = ConcurrentHashMap<String, Session>()
    private val cancelled = ConcurrentHashMap.newKeySet<String>() // IDs the page closed before their connection was registered
    private val inFlight = ConcurrentHashMap.newKeySet<String>() // IDs of outgoing connections not yet finished
    private val connectingPair = ConcurrentHashMap.newKeySet<String>()
    private val resolveQueue = ArrayDeque<NsdServiceInfo>()
    private val retries = ConcurrentHashMap<String, Int>()
    private var resolving = false

    @Volatile private var running = false
    @Volatile private var uiEpoch = 0 // changes whenever Settings closes, so a pairing begun in an earlier visit cannot continue
    private val pending = ConcurrentHashMap.newKeySet<Closeable>() // connecting or handshaking sockets, closed when the app stops
    @Volatile private var discEpoch = 0 // changes when discovery stops; resolves begun earlier are ignored
    @Volatile private var generation = 0 // changes on every start and stop, so work begun before a stop can never join a later run
    @Volatile private var uiOn = false
    @Volatile private var pairUntil = 0L // elapsedRealtime until which this phone is open to new pairing (0 = closed)
    @Volatile private var pairWindow = 0 // identifies one window, so an old expiry timer cannot close a newer one
    private val wifiNets = ConcurrentHashMap.newKeySet<Network>()
    @Volatile private var wifiNet: Network? = null // sockets are bound to it, so they use Wi-Fi even when mobile data is the default route
    @Volatile private var linkSig = ""
    @Volatile private var myRole = "viewer" // told by the page; only announced to the other phone during pairing
    @Volatile private var remoteState = "unknown" // "rejected" once the other phone has refused this phone's certificate
    @Volatile private var regState = "not started"
    @Volatile private var discState = "stopped"
    @Volatile private var lastError = ""
    @Volatile private var manual: InetSocketAddress? = null
    @Volatile private var lastRestart = 0L
    private var active: Active? = null // the one pairing dialogue between two unpaired phones; guarded by this
    private var keys: Array<KeyManager>? = null
    private var myFp = ""
    private var server: SSLServerSocket? = null
    private var netCallback: ConnectivityManager.NetworkCallback? = null
    private var regListener: NsdManager.RegistrationListener? = null
    private var discListener: NsdManager.DiscoveryListener? = null

    private val wifi get() = wifiNets.isNotEmpty()

    /** New pairing is possible only for 60 s after the person pressed "Pair device", on an unpaired phone with Settings open. */
    private fun pairOpen() = running && uiOn && store.trusted == null && SystemClock.elapsedRealtime() < pairUntil

    /** Who may complete the TLS handshake: the trusted phone, a phone this phone's person already approved, or anyone during the pairing window. */
    private fun allowed(fp: String): Boolean {
        val t = store.trusted
        return fp == t || (t == null && (fp == store.pending?.fp || pairOpen()))
    }

    private fun openPairWindow() {
        if (!running || !uiOn || store.trusted != null) return
        pairUntil = SystemClock.elapsedRealtime() + PAIR_WINDOW_MS
        val id = ++pairWindow
        diag("pair", "pairing window opened")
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
        diag("pair", "pairing window closed")
        if (running && wifi) restartNsd()
        publish()
    }

    // The phone's own name for itself (Samsung: "Galaxy S23"), else the Android model identifier.
    private val model: String get() = runCatching { Settings.Global.getString(app.contentResolver, "device_name") }.getOrNull()
        ?.let(::clean)?.takeIf { it.isNotEmpty() } ?: clean(Build.MODEL).ifEmpty { "Android phone" }
    private val alias get() = prefs.getString("name", null) ?: model

    private fun diag(tag: String, msg: String) = log.add(tag, msg)

    /** Trust state in app-private preferences. Every trust change is a synchronous commit, so a failure is seen and never reported as success. */
    private inner class PrefsStore : TrustStore {
        override val trusted: String? get() = prefs.getString("peerFp", null)
        override val pending: Pending? get() {
            val fp = prefs.getString("pFp", null) ?: return null
            val at = prefs.getLong("pAt", 0)
            if (System.currentTimeMillis() - at !in 0..PENDING_MS) return null // stale: the person starts again
            return Pending(fp, prefs.getString("pName", "") ?: "", at)
        }

        override fun setPending(fp: String, name: String) =
            prefs.edit().putString("pFp", fp).putString("pName", name).putLong("pAt", System.currentTimeMillis()).commit()

        override fun promote(fp: String): Boolean {
            val e = prefs.edit().remove("pFp").remove("pName").remove("pAt")
            if (trusted == fp) return e.commit() // already trusted: only tidy up
            val p = pending?.takeIf { it.fp == fp } ?: return false
            return e.putString("peerFp", fp).putString("peerName", p.name.ifEmpty { "Paired phone" }).remove("peerModel").remove("last").putBoolean("peerAck", false).commit()
        }

        override fun setAck(on: Boolean) { prefs.edit().putBoolean("peerAck", on).apply() }
        val ack get() = prefs.getBoolean("peerAck", false)
        override fun clearPending() = prefs.edit().remove("pFp").remove("pName").remove("pAt").commit()
    }

    // ---------------- lifecycle ----------------
    fun start() { lifecycle.execute { startNow() } }
    fun stop() { lifecycle.execute { stopNow() } }

    private fun startNow() {
        if (running) return
        running = true
        val gen = ++generation
        try {
            if (keys == null) loadIdentity()
            val ctx = Tls.context(keys!!, ServerTrust(::allowed))
            val ss = ctx.serverSocketFactory.createServerSocket(0) as SSLServerSocket
            ss.needClientAuth = true
            ss.enabledProtocols = Tls.protocols(ss.supportedProtocols)
            server = ss
            thread(name = "sync-accept") { acceptLoop(ss, gen) }
            watchWifi()
            diag("net", "started; Android ${Build.VERSION.SDK_INT}, app targets API ${app.applicationInfo.targetSdkVersion} (the local network permission applies only to apps targeting 37 or higher)")
        } catch (e: Exception) {
            running = false
            diag("net", "start failed: ${e.javaClass.simpleName} ${e.message?.take(80)}")
        }
        publish()
    }

    private fun stopNow() {
        if (!running) return
        running = false
        generation++
        pairUntil = 0L; pairWindow++
        wifiNets.clear(); wifiNet = null
        unwatchWifi()
        stopNsd()
        runCatching { server?.close() }
        server = null
        closeAll()
        peers.clear(); endpoints.clear(); retries.clear()
        synchronized(resolveQueue) { resolveQueue.clear(); resolving = false }
        diag("net", "stopped")
        publish()
    }

    private fun closeAll() {
        sessions.values.toList().forEach { it.close(true) }
        pending.toList().forEach { runCatching { it.close() } }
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
            diag("tls", "identity created")
        }
        myFp = Tls.fingerprint(ks.getCertificate(ALIAS))
        keys = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(ks, null) }.keyManagers
        diag("tls", "identity ready ${myFp.take(8)}")
    }

    // ---------------- Wi-Fi state ----------------
    private fun watchWifi() {
        val cm = app.getSystemService(ConnectivityManager::class.java) ?: return
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                wifiNets.add(network); wifiNet = network
                lifecycle.execute { if (running) { diag("net", "Wi-Fi available"); publish() } }
            }

            override fun onLinkPropertiesChanged(network: Network, lp: LinkProperties) { // a new address (DHCP, another access point) means a new advertisement
                if (network != wifiNet) return
                val sig = lp.linkAddresses.joinToString(",") { it.address.hostAddress ?: "" }
                if (sig.isEmpty() || sig == linkSig) return
                linkSig = sig
                lifecycle.execute { if (running && wifi) { diag("net", "Wi-Fi address changed"); peers.clear(); endpoints.clear(); restartNsd(); publish() } }
            }

            override fun onLost(network: Network) { // another Wi-Fi network may already be up (access point change): only the last loss means "no Wi-Fi"
                wifiNets.remove(network)
                if (wifiNet == network) wifiNet = wifiNets.firstOrNull()
                lifecycle.execute {
                    diag("net", if (wifi) "a Wi-Fi network was replaced" else "Wi-Fi lost")
                    peers.clear(); endpoints.clear()
                    if (!wifi) { linkSig = ""; stopNsd(); closeAll() } // sync is Wi-Fi only: nothing continues over another route
                    publish()
                }
            }
        }
        try {
            cm.registerNetworkCallback(NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI).build(), cb)
            netCallback = cb
        } catch (e: SecurityException) { diag("net", "cannot watch Wi-Fi: no network state permission") }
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
        lastRestart = SystemClock.elapsedRealtime()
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
            override fun onServiceRegistered(i: NsdServiceInfo) { regState = "registered"; diag("nsd", "registered") }
            override fun onRegistrationFailed(i: NsdServiceInfo, code: Int) { regState = "failed ($code)"; diag("nsd", "registration failed, code $code") }
            override fun onServiceUnregistered(i: NsdServiceInfo) {}
            override fun onUnregistrationFailed(i: NsdServiceInfo, code: Int) {}
        }
        regListener = reg
        regState = "registering"
        runCatching { nsd.registerService(info, NsdManager.PROTOCOL_DNS_SD, reg) }.onFailure { regState = "failed"; diag("nsd", "register threw ${it.javaClass.simpleName}") }
        if (uiOn) startDiscovery()
    }

    private fun startDiscovery() {
        val nsd = app.getSystemService(NsdManager::class.java) ?: return
        if (discListener != null || !running || !wifi) return
        val epoch = discEpoch
        val d = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(type: String) { discState = "running"; diag("nsd", "discovery started") }
            override fun onDiscoveryStopped(type: String) {}
            override fun onStartDiscoveryFailed(type: String, code: Int) { discListener = null; discState = "failed ($code)"; diag("nsd", "discovery failed, code $code") }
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
        discState = "starting"
        runCatching { nsd.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, d) }.onFailure { discListener = null; discState = "failed"; diag("nsd", "discover threw ${it.javaClass.simpleName}") }
    }

    private fun stopDiscovery() {
        discEpoch++
        discState = "stopped"
        val d = discListener ?: return
        discListener = null
        runCatching { app.getSystemService(NsdManager::class.java)?.stopServiceDiscovery(d) }
        synchronized(resolveQueue) { resolveQueue.clear() }
    }

    private fun stopNsd() {
        stopDiscovery()
        val r = regListener ?: return
        regListener = null
        regState = "not started"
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
                    diag("nsd", "resolve failed, code $code (attempt $n)")
                    if (n <= 2 && running) main.postDelayed({ if (epoch == discEpoch) { synchronized(resolveQueue) { resolveQueue.addLast(i) }; pumpResolve() } }, 1000L * n)
                    finish()
                }

                override fun onServiceResolved(i: NsdServiceInfo) { retries.remove(i.serviceName); if (epoch == discEpoch) learn(i); finish() }
            })
        } catch (e: Exception) { diag("nsd", "resolve threw ${e.javaClass.simpleName}"); finish() }
    }

    @Suppress("DEPRECATION")
    private fun hostOf(i: NsdServiceInfo): InetAddress? =
        if (Build.VERSION.SDK_INT >= 34) i.hostAddresses.ifEmpty { listOfNotNull(i.host) }.let { l -> l.firstOrNull { it is Inet4Address } ?: l.firstOrNull() } // IPv4 first: link-local IPv6 needs a scope
        else i.host

    private fun learn(i: NsdServiceInfo) {
        if (!running || !uiOn || !wifi) return // a late callback from before a stop or from closed Settings
        val a = i.attributes
        val fp16 = a["fp"]?.toString(Charsets.UTF_8) ?: return
        val name = a["n"]?.toString(Charsets.UTF_8)?.let(::clean)?.takeIf { it.isNotEmpty() } ?: return
        val pairable = a["p"]?.toString(Charsets.UTF_8) == "1"
        val mdl = a["m"]?.toString(Charsets.UTF_8)?.let(::clean) ?: "" // older builds do not advertise one
        val host = hostOf(i) ?: return
        if (a["v"]?.toString(Charsets.UTF_8) != PROTOCOL || fp16 == myFp.take(16) || !Regex("[0-9a-f]{16}").matches(fp16)) return
        if (!Tls.isLocal(host) || i.port !in 1024..65535) return
        peers[i.serviceName] = Peer(i.serviceName, name, mdl, pairable, fp16, host, i.port)
        diag("nsd", "found $name${if (pairable) " (pairing open)" else ""}")
        publish()
    }

    // ---------------- sessions ----------------
    private inner class Session(val sid: String, val sock: SSLSocket, val peerFp: String, val trusted: Boolean, val ui: Int) {
        private val input = BufferedInputStream(sock.inputStream)
        private val writer = Executors.newSingleThreadExecutor()
        @Volatile var closed = false
        @Volatile var pair: PairSession? = null // set: Kotlin runs this session's pairing dialogue and the page sees only events
        @Volatile var reason = "closed" // why it ended, for the page and the diagnostics
        @Volatile var silent = false // a connection dropped because the other one won: the person is not told
        @Volatile private var draining = false // the pairing is over: the writer closes the socket once the last frames are out

        fun run() { // reads frames until the peer or an error ends the session
            try {
                sock.soTimeout = if (pair != null) PAIR_IDLE_MS else IDLE_MS
                while (!closed) {
                    val f = JSONObject(String(Frames.read(input, if (trusted && pair == null) Frames.MAX else Frames.MAX_PRE_TRUST), Charsets.UTF_8))
                    val t = f.optString("t")
                    if (pair == null && trusted && (t == "pair" || t == "pairok")) { // the trusted phone resumes a pairing this phone finished first
                        pair = newPair(this, PairSession.Mode.RESUME_ACCEPT)
                        sock.soTimeout = PAIR_IDLE_MS
                    }
                    val p = pair
                    if (p != null) {
                        p.onFrame(flat(f))
                        if (p.state == PairSession.S.DONE || p.state == PairSession.S.FAILED) { draining = true; closeAfterWrites(); return }
                        continue
                    }
                    if (!trusted) return // an unpaired peer may only send pairing frames
                    if (t in ENDPOINT_FRAMES) learnEndpoint(f)
                    emit(event("frame", sid).put("frame", f))
                }
            } catch (e: Exception) {
                reason = Tls.classify(e).let { if (it == "io") "closed" else it }
                diag("sess", "$sid read ended: $reason (${e.javaClass.simpleName})")
            } finally { if (!draining) close(true) }
        }

        private fun learnEndpoint(f: JSONObject) {
            val port = f.optInt("port", -1)
            if (port in 1024..65535 && Tls.isLocal(sock.inetAddress)) endpoints[peerFp] = InetSocketAddress(sock.inetAddress, port)
        }

        /** [internal] frames come from Kotlin itself (pairing); the page may only send to a trusted session without a pairing dialogue. */
        fun send(frame: JSONObject, internal: Boolean = false) {
            if (!internal && (!trusted || pair != null)) return
            if (frame.optString("t") in ENDPOINT_FRAMES) server?.let { frame.put("port", it.localPort) }
            val bytes = frame.toString().toByteArray(Charsets.UTF_8)
            if (bytes.size > Frames.MAX) { close(true); return }
            try {
                writer.execute { try { Frames.write(sock.outputStream, bytes) } catch (e: Exception) { reason = Tls.classify(e); close(true) } }
            } catch (e: RejectedExecutionException) { /* already closed */ }
        }

        fun closeAfterWrites() { // frames queued earlier (the page's last frame, pairing completion) go out first
            try { writer.execute { close(false) } } catch (e: RejectedExecutionException) { close(false) }
        }

        fun close(notify: Boolean) {
            if (closed) return
            closed = true
            sessions.remove(sid)
            synchronized(this@WifiSync) { if (active?.sid == sid) active = null }
            pair?.onClosed()
            writer.shutdown()
            runCatching { sock.close() }
            diag("sess", "$sid closed ($reason)")
            if (notify && pair == null) emit(event("closed", sid).put("reason", reason))
        }
    }

    private fun event(type: String, sid: String) = JSONObject().put("type", type).put("sid", sid)
    private fun flat(f: JSONObject): PFrame = buildMap { f.keys().forEach { k -> put(k, f.opt(k)?.toString().orEmpty().take(64)) } }
    private fun alive(gen: Int) = running && generation == gen

    private fun newPair(s: Session, mode: PairSession.Mode) =
        PairSession(store, s.peerFp, mode, alias, myRole, { f -> s.send(JSONObject(f), true) }, { e -> onPairEvent(s, e) }, { diag("pair", it) })

    private fun onPairEvent(s: Session, e: PairEvent) { // runs inside the pairing dialogue's lock: only queue work, never wait
        if (s.silent) return
        diag("pair", "${s.sid} ${e.phase}${if (e.error.isNotEmpty()) " " + e.error else ""}")
        val o = event("pair", s.sid).put("phase", e.phase).put("name", e.name).put("role", e.role).put("error", e.error)
        when (e.phase) {
            "confirm" -> {
                if (!uiOn || s.ui != uiEpoch) { lifecycle.execute { s.pair?.approve(false, "") }; return } // a pairing needs Settings on screen
                o.put("sas", Tls.sas(myFp, s.peerFp))
                main.postDelayed({ lifecycle.execute { s.pair?.takeIf { it.state == PairSession.S.CONFIRM }?.approve(false, "") } }, CONFIRM_MS)
            }
            "paired" -> {
                remoteState = "unknown"
                runCatching { s.sock.soTimeout = ACK_MS } // the other phone's confirmation follows at once, or later through a resume
                lifecycle.execute { pairUntil = 0L; pairWindow++; if (running && wifi) restartNsd() }
            }
        }
        emit(o)
        lifecycle.execute { publish() }
    }

    /** Only one pairing dialogue at a time. If both phones started one, both keep the connection the lower fingerprint opened. */
    private fun claimPair(s: Session, outgoing: Boolean): Boolean = synchronized(this) {
        val cur = active
        if (cur != null && !cur.session.closed) {
            val ourWins = cur.peerFp == s.peerFp && cur.outgoing != outgoing && (outgoing == Pairing.keepOutgoing(myFp, s.peerFp))
            if (!ourWins) return false
            cur.session.silent = true
            cur.session.close(false)
        }
        active = Active(s.sid, s.peerFp, outgoing, s)
        true
    }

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
            if (!alive(gen) || sessions.size >= MAX_SESSIONS || !Tls.isLocal(s.inetAddress)) { diag("conn", "$sid refused (busy or not local)"); s.close(); return }
            s.soTimeout = HANDSHAKE_MS
            s.startHandshake()
            val fp = Tls.fingerprint(s.session.peerCertificates[0])
            if (!alive(gen)) { s.close(); return } // the app stopped during the handshake
            val t = store.trusted
            val kind = when {
                fp == t -> "trusted"
                t == null && store.pending?.fp == fp -> "resume" // this phone's person approved it; it finishes the pairing
                t == null && pairOpen() -> "fresh"
                else -> { diag("conn", "$sid refused: unknown phone ${fp.take(8)}"); s.close(); return }
            }
            val created = Session(sid, s, fp, kind == "trusted", ui)
            ses = created
            if (kind != "trusted") created.pair = newPair(created, if (kind == "resume") PairSession.Mode.RESUME_ACCEPT else PairSession.Mode.FRESH)
            if (kind == "fresh" && !claimPair(created, false)) { diag("pair", "$sid refused: another pairing is running"); created.silent = true; created.close(false); return }
            sessions[sid] = created
            pending.remove(s)
            diag("conn", "$sid accepted ($kind) ${s.session.protocol}")
            if (!alive(gen) || (kind == "trusted" && store.trusted != fp)) { created.close(false); return } // stopped, or the peer was forgotten meanwhile
            if (kind == "trusted") emit(event("incoming", sid)) else created.pair!!.start()
            created.run()
        } catch (e: Exception) {
            diag("conn", "$sid failed: ${Tls.classify(e)} (${e.javaClass.simpleName})")
            ses?.close(true) ?: runCatching { s.close() }
        } finally { pending.remove(s) }
    }

    /** Opens a TLS socket over the Wi-Fi network and returns it with the verified peer fingerprint. [pin] null = pairing (a person verifies). */
    private fun dial(addr: InetSocketAddress, pin: String?, gen: Int): Pair<SSLSocket, String> {
        val raw = Socket()
        var s: SSLSocket? = null
        pending.add(raw)
        try {
            wifiNet?.bindSocket(raw)
            raw.connect(addr, CONNECT_MS)
            if (!alive(gen)) throw ConnectFail("unavailable", "stopped")
            s = Tls.context(keys!!, ClientTrust(pin)).socketFactory.createSocket(raw, addr.address.hostAddress?.substringBefore('%'), addr.port, true) as SSLSocket
            pending.add(s)
            s.enabledProtocols = Tls.protocols(s.supportedProtocols)
            s.soTimeout = HANDSHAKE_MS
            s.startHandshake()
            val fp = Tls.fingerprint(s.session.peerCertificates[0])
            if (pin != null && fp != pin) throw ConnectFail("untrusted", "certificate differs from the pinned one")
            diag("tls", "handshake ok ${s.session.protocol}, peer ${fp.take(8)}")
            return s to fp
        } catch (e: Throwable) {
            runCatching { s?.close() }; runCatching { raw.close() }
            throw e
        } finally { pending.remove(raw); s?.let { pending.remove(it) } }
    }

    private fun cachedEndpoint(): InetSocketAddress? {
        val h = prefs.getString("epHost", null) ?: return null
        val p = prefs.getInt("epPort", 0)
        return runCatching { InetSocketAddress(InetAddress.getByName(h), p) }.getOrNull()?.takeIf { p in 1024..65535 }
    }

    /** Where the trusted phone may be: what discovery just saw, what it announced, the last address that worked, a typed address. A wrong guess is harmless: the pin decides. */
    private fun candidates(pin: String): List<Pair<String, InetSocketAddress>> {
        val l = ArrayList<Pair<String, InetSocketAddress>>()
        peers.values.firstOrNull { it.fp16 == pin.take(16) }?.let { l += "discovered" to InetSocketAddress(it.addr, it.port) }
        endpoints[pin]?.let { l += "announced" to it }
        cachedEndpoint()?.let { l += "last-known" to it }
        manual?.let { l += "typed" to it }
        return l.distinctBy { it.second }.filter { Tls.isLocal(it.second.address) }
    }

    private fun dialTrusted(pin: String, gen: Int): Triple<SSLSocket, String, InetSocketAddress> {
        val cands = candidates(pin)
        if (cands.isEmpty()) { fallbackDiscovery(); throw ConnectFail("noPeer", "no address known for the paired phone") }
        var last: Throwable? = null
        for ((src, addr) in cands) {
            try {
                val (sock, fp) = dial(addr, pin, gen)
                prefs.edit().putString("epHost", addr.address.hostAddress).putInt("epPort", addr.port).apply()
                return Triple(sock, fp, addr)
            } catch (e: Throwable) {
                diag("conn", "$src address failed: ${Tls.classify(e)}")
                last = e
                if (e is ConnectFail && e.code == "untrusted") throw e // a changed certificate is final
            }
        }
        fallbackDiscovery() // every known address failed: look again, in case the phone has a new address or port
        throw last!!
    }

    private fun fallbackDiscovery() {
        if (SystemClock.elapsedRealtime() - lastRestart < 10_000) return
        lifecycle.execute { if (running && wifi && uiOn) { diag("nsd", "searching again"); peers.clear(); restartNsd() } }
    }

    /** The phone that finished pairing first tells the one that is still waiting; true = the other phone now trusts this one too. */
    private fun resume(sock: SSLSocket, fp: String, ui: Int): String {
        val rsid = "r" + seq.incrementAndGet()
        val rs = Session(rsid, sock, fp, true, ui)
        val ps = newPair(rs, PairSession.Mode.RESUME_INIT)
        rs.pair = ps
        sessions[rsid] = rs
        thread(name = "sync-resume") { rs.run() }
        ps.start()
        val end = SystemClock.elapsedRealtime() + RESUME_MS
        while (SystemClock.elapsedRealtime() < end && !rs.closed && ps.state != PairSession.S.DONE && ps.state != PairSession.S.FAILED && ps.state != PairSession.S.CONFIRM) Thread.sleep(40)
        return when {
            ps.state == PairSession.S.DONE -> { rs.closeAfterWrites(); if (store.ack) "ok" else "fail" }
            ps.state == PairSession.S.CONFIRM -> "repair" // the other phone is pairing afresh: its person and this phone's person compare the code again
            ps.state == PairSession.S.FAILED -> { rs.closeAfterWrites(); "rejected" }
            else -> { rs.close(false); "fail" }
        }
    }

    private fun connect(sid: String, target: String, key: String?) {
        val gen = generation
        val ui = uiEpoch
        thread(name = "sync-out") {
            var s: SSLSocket? = null
            var registered = false
            try {
                if (!alive(gen)) throw ConnectFail("unavailable", "stopped")
                if (sessions.size >= MAX_SESSIONS) throw ConnectFail("busy", "too many sessions")
                if (!wifi) throw ConnectFail("noWifi", "no Wi-Fi")
                if (target == "pair") {
                    if (!pairOpen()) throw ConnectFail("pairRefused", "pairing is closed")
                    val addr = if (key == "manual") manual else peers[key]?.takeIf { it.pairable }?.let { InetSocketAddress(it.addr, it.port) }
                    if (addr == null || !Tls.isLocal(addr.address)) throw ConnectFail("noPeer", "no phone to pair with")
                    connectingPair.add(sid); lifecycle.execute { publish() }
                    val (sock, fp) = dial(addr, null, gen)
                    s = sock
                    val ses = Session(sid, sock, fp, false, ui)
                    ses.pair = newPair(ses, PairSession.Mode.FRESH)
                    sessions[sid] = ses; registered = true
                    if (cancelled.remove(sid) || !alive(gen) || !uiOn || ui != uiEpoch) { ses.close(false); emit(event("open", sid)); return@thread }
                    if (!claimPair(ses, true)) { diag("pair", "both phones started pairing: keeping the other connection"); ses.silent = true; ses.close(false); emit(event("open", sid)); return@thread }
                    emit(event("open", sid))
                    ses.pair!!.start()
                    ses.run()
                    return@thread
                }
                val pin = store.trusted ?: throw ConnectFail("untrusted", "not paired")
                var (sock, fp, addr) = dialTrusted(pin, gen)
                s = sock
                if (!store.ack) { // the other phone may still be waiting for this phone's confirmation of the pairing
                    val r = resume(sock, fp, ui)
                    diag("pair", "resume: $r")
                    s = null
                    when (r) {
                        "ok" -> { remoteState = "unknown"; val again = dialTrusted(pin, gen); sock = again.first; s = sock; fp = again.second }
                        "rejected" -> { remoteState = "rejected"; throw ConnectFail("notPaired", "the other phone has not approved this pairing") }
                        "repair" -> throw ConnectFail("repair", "the other phone is pairing afresh")
                        else -> throw ConnectFail("unavailable", "resume did not finish")
                    }
                }
                val ses = Session(sid, sock, fp, true, ui)
                sessions[sid] = ses; registered = true
                if (cancelled.contains(sid)) { ses.close(false); return@thread } // the page gave up while the handshake finished
                if (!alive(gen) || store.trusted != pin) { ses.close(true); return@thread } // stopped, or the peer was forgotten meanwhile
                emit(event("open", sid))
                ses.run()
            } catch (e: Throwable) {
                runCatching { s?.close() }
                val code = if (e is ConnectFail) e.code else Tls.classify(e).let { if (it == "timeout") "unreachable" else it }
                lastError = code
                diag("conn", "connect $target failed: $code (${e.javaClass.simpleName}${e.message?.let { ": " + it.take(60) } ?: ""})")
                if (code == "rejected" && target == "trusted") remoteState = "rejected"
                if (!registered) emit(event("openFail", sid).put("error", if (target == "pair" && code == "rejected") "pairRefused" else code))
                lifecycle.execute { publish() }
            } finally { connectingPair.remove(sid); cancelled.remove(sid); inFlight.remove(sid) }
        }
    }

    // ---------------- messages from the page ----------------
    fun handle(m: JSONObject) {
        val sid = m.optString("sid")
        when (m.optString("action")) {
            "net" -> { val on = m.optBoolean("ui"); lifecycle.execute { setUi(on) } }
            "role" -> myRole = if (m.optString("role") == "admin") "admin" else "viewer"
            "connect" -> if (SID.matches(sid) && !sessions.containsKey(sid) && inFlight.add(sid)) { // one connection per page-chosen ID
                val target = m.optString("target")
                if (target == "trusted" || target == "pair") connect(sid, target, m.optString("key")) else inFlight.remove(sid)
            }
            "send" -> sessions[sid]?.send(m.optJSONObject("frame") ?: return)
            "close" -> sessions[sid]?.closeAfterWrites() ?: cancelled.add(sid) // not connected yet: connect() sees the mark
            "approve" -> {
                val ok = m.optBoolean("ok")
                val role = if (m.optString("role") == "admin") "admin" else "viewer"
                val ses = sessions[sid]
                lifecycle.execute { ses?.pair?.approve(ok && uiOn && ses.ui == uiEpoch, role) } // a pairing begun in an earlier visit to Settings cannot be approved
            }
            "cancelPair" -> lifecycle.execute { store.clearPending(); synchronized(this) { active?.session }?.close(true); diag("pair", "pairing cancelled"); publish() }
            "forget" -> lifecycle.execute { forget() }
            "pairwin" -> lifecycle.execute { openPairWindow() }
            "rename" -> rename(m.optString("name"))
            "peer" -> lifecycle.execute { remember(m.optString("name"), m.optString("model")) }
            "synced" -> { prefs.edit().putLong("last", System.currentTimeMillis()).apply(); publish() }
            "log" -> diag("page", m.optString("msg").filter { !it.isISOControl() }.take(100))
            "addr" -> lifecycle.execute { setManual(m.optString("host"), m.optInt("port")) }
        }
    }

    private fun setManual(host: String, port: Int) {
        val a = if (Regex("[0-9a-fA-F:.]{3,45}").matches(host) && port in 1024..65535) runCatching { InetAddress.getByName(host) }.getOrNull() else null // a literal address: no name lookup
        if (a == null || !Tls.isLocal(a)) { manual = null; diag("net", "typed address refused"); publish(); return }
        manual = InetSocketAddress(a, port)
        diag("net", "typed address set")
        publish()
    }

    private fun setUi(on: Boolean) {
        val wasOpen = pairUntil != 0L
        if (!on) { uiEpoch++; pairUntil = 0L; pairWindow++ }
        uiOn = on
        awake(on) // the screen stays on while Settings is open, so a pairing is not cut off by the screen turning off
        if (running) {
            if (on) startDiscovery() else {
                if (wasOpen && wifi) restartNsd() // stop advertising as pairable
                stopDiscovery(); peers.clear()
                sessions.values.filter { it.pair != null }.forEach { it.close(true) } // pairing needs Settings on screen; what was approved stays stored
            }
        }
        publish()
    }

    private fun forget() {
        val fp = store.trusted
        prefs.edit().remove("peerFp").remove("peerName").remove("peerModel").remove("peerAck").remove("last").remove("epHost").remove("epPort")
            .remove("pFp").remove("pName").remove("pAt").commit()
        remoteState = "unknown"; lastError = ""
        if (fp != null) { endpoints.remove(fp); sessions.values.filter { it.peerFp == fp }.forEach { it.close(true) } }
        diag("pair", "paired phone forgotten")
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
        if (store.trusted == null) return
        remoteState = "unknown"
        if (!store.ack) store.setAck(true) // an answered ping proves the other phone accepts this phone's certificate
        val n = clean(name).ifEmpty { return }
        val m = clean(mdl)
        if (n == prefs.getString("peerName", null) && m == prefs.getString("peerModel", "")) { publish(); return } // repeated probes change nothing
        prefs.edit().putString("peerName", n).putString("peerModel", m).apply()
        publish()
    }

    private fun clean(s: String) = s.filter { !it.isISOControl() }.trim().take(30)

    private fun pairState(open: Boolean): String {
        val t = store.trusted
        return when {
            !running -> "OFFLINE"
            sessions.values.any { it.pair?.state == PairSession.S.CONFIRM } -> "AWAITING_USER_CONFIRMATION"
            connectingPair.isNotEmpty() -> "CONNECTING"
            t == null && store.pending != null -> "PAIRING_PENDING"
            t == null && open -> "DISCOVERING"
            t == null -> "UNPAIRED"
            remoteState == "rejected" -> "RECOVERY_REQUIRED"
            else -> "PAIRED"
        }
    }

    private fun localAddress(): String? {
        val lp = wifiNet?.let { app.getSystemService(ConnectivityManager::class.java)?.getLinkProperties(it) } ?: return null
        val a = lp.linkAddresses.map { it.address }.firstOrNull { it is Inet4Address } ?: return null
        return server?.let { a.hostAddress.orEmpty() + ":" + it.localPort }
    }

    private fun publish() {
        val t = store.trusted
        val list = JSONArray()
        val open = pairOpen()
        peers.values.sortedBy { it.name }.forEach {
            val isTrusted = t != null && it.fp16 == t.take(16)
            if (!isTrusted && !(open && it.pairable)) return@forEach // other phones are never shown unless both sides opened pairing
            list.put(JSONObject().put("key", it.key).put("name", it.name).put("model", it.model).put("trusted", isTrusted))
        }
        val o = JSONObject().put("type", "net").put("name", alias).put("model", model).put("pairing", open).put("wifi", running && wifi).put("peers", list)
            .put("trusted", if (t == null) JSONObject.NULL else JSONObject().put("name", prefs.getString("peerName", "Paired phone")).put("model", prefs.getString("peerModel", "")))
            .put("last", if (prefs.contains("last")) prefs.getLong("last", 0) else JSONObject.NULL)
            .put("pairState", pairState(open))
            .put("remote", if (t == null) "none" else if (store.ack) "confirmed" else if (remoteState == "rejected") "rejected" else "unknown")
            .put("pendingName", store.pending?.name ?: JSONObject.NULL)
        if (uiOn) { // details for the diagnostics section, only while Settings is open
            o.put("addr", localAddress() ?: JSONObject.NULL)
            o.put("diag", JSONObject().put("registration", regState).put("discovery", discState).put("lastError", lastError)
                .put("sdk", Build.VERSION.SDK_INT).put("target", app.applicationInfo.targetSdkVersion).put("lines", JSONArray(log.snapshot())))
        }
        emit(o)
    }

    private companion object {
        const val ALIAS = "daycare-sync-v1"
        const val SERVICE_TYPE = "_daycaresync._tcp."
        const val PROTOCOL = "1"
        const val MAX_SESSIONS = 4
        const val HANDSHAKE_MS = 10_000
        const val CONNECT_MS = 3_000
        const val IDLE_MS = 90_000
        const val PAIR_IDLE_MS = 150_000
        const val PAIR_WINDOW_MS = 60_000L
        const val CONFIRM_MS = 120_000L // how long a person has to compare the codes
        const val PENDING_MS = 15 * 60_000L // an approval nobody completed is forgotten after this
        const val ACK_MS = 5_000
        const val RESUME_MS = 6_000L
        val ENDPOINT_FRAMES = setOf("hello", "intro", "ping")
        val SID = Regex("c[0-9]{1,9}")
    }
}
