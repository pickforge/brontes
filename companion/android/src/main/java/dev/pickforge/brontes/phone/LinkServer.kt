package dev.pickforge.brontes.phone

import android.accessibilityservice.AccessibilityService
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.InputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.Semaphore
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket

/** Asks the person to accept a PC. Returns true for Allow. */
typealias AskToPair = (name: String, code: String) -> Boolean

/** TLS and JSON lines for one address. The protocol is in docs/phone-control.md. */
class LinkServer(private val app: PhoneApp, address: InetAddress, private val pairing: AskToPair? = null) : AutoCloseable {
    private val socket = (Store.tls().serverSocketFactory.createServerSocket() as SSLServerSocket).apply {
        reuseAddress = true
        enabledProtocols = supportedProtocols.filter { it == "TLSv1.3" || it == "TLSv1.2" }.toTypedArray()
        bind(InetSocketAddress(address, PORT), 8)
    }
    private val slots = Semaphore(MAX_CLIENTS)
    private val open = HashSet<SSLSocket>()

    init { thread("link") { accept() } }

    val isDone get() = socket.isClosed && synchronized(open) { open.isEmpty() }

    /** A network that blinks keeps its open connections. */
    fun stopListening() = socket.close()

    override fun close() {
        socket.close()
        synchronized(open) { open.toList() }.forEach { runCatching(it::close) }
    }

    private fun accept() {
        while (!socket.isClosed) {
            val client = runCatching { socket.accept() as SSLSocket }.getOrNull() ?: continue
            if (!slots.tryAcquire()) {
                client.close()
                continue
            }
            thread("client") {
                synchronized(open) { open += client }
                try {
                    client.use(::serve)
                } catch (error: Exception) {
                    Log.i(TAG, "connection ended: ${error.javaClass.simpleName}")
                } finally {
                    synchronized(open) { open -= client }
                    slots.release()
                }
            }
        }
    }

    private fun serve(client: SSLSocket) {
        client.soTimeout = HELLO_MS
        client.tcpNoDelay = true
        val input = client.inputStream.buffered()
        val hello = JSONObject(readLine(input, MAX_HELLO) ?: return)
        if (hello.optInt("v") != 1) return
        val pair = hello.optJSONObject("pair")
        if (pair != null && pairing != null) return reply(client, null) { acceptPair(pair, pairing) }
        if (!app.store.accepts(hello.optString("token"))) {
            Thread.sleep(REJECT_MS)
            return reply(client, null) { throw Refusal("not_paired", "This computer is not paired with the phone.") }
        }
        reply(client, null) { device() }
        client.soTimeout = 0
        val others = Executors.newCachedThreadPool()
        try {
            while (true) {
                val request = JSONObject(readLine(input, MAX_REQUEST) ?: break)
                val op = request.getString("op")
                val answer = { reply(client, request.getInt("id")) { run(op, request) } }
                // A PC that gave up must not see its tap happen later.
                if (op in SIDE_OPS) others.execute(answer) else INPUTS.execute { if (!client.isClosed) answer() }
            }
        } finally {
            client.close()
            others.shutdown()
        }
    }

    private fun acceptPair(pair: JSONObject, ask: AskToPair): JSONObject {
        val name = pair.getString("name").filter { !it.isISOControl() }.take(40).ifBlank { "PC" }
        val token = pair.getString("token")
        require(token.matches(Regex("[0-9a-f]{64}")))
        // Checked before the person answers, because Allow replaces the PC that was paired before.
        if (LinkService.privateAddresses(app).isEmpty()) throw Refusal("no_private_network", "Turn Tailscale on in the phone and pair it again.")
        if (!ask(name, Store.code(token))) throw Refusal("pairing_refused", "The person did not allow this computer.")
        app.control.release()
        app.store.pair(name, token)
        LinkService.start(app)
        return device().put("addresses", JSONArray(LinkService.privateAddresses(app).map { it.hostAddress }))
    }

    private fun device() = JSONObject().put("device", Build.MODEL).put("app", BuildConfig.VERSION_NAME)

    private fun run(op: String, q: JSONObject): JSONObject {
        val control = app.control
        when (op) {
            "status" -> return control.status()
            "forget" -> {
                control.release()
                app.store.forget()
                // The answer leaves first. Stopping the service closes this connection.
                Handler(Looper.getMainLooper()).postDelayed({ if (app.store.pcName == null) LinkService.stop(app) }, 1_000)
                return JSONObject()
            }
            "release" -> {
                val session = if (q.optBoolean("any")) null else q.getString("session")
                session?.let(::returnToOrigin)
                control.release(session)
                return JSONObject()
            }
        }
        val session = q.getString("session")
        when (op) {
            "take" -> {
                control.take(session, q.optString("title").filter { !it.isISOControl() }.take(60).ifBlank { "Brontes" })
                HandsService.current().rememberOrigin(session)
            }
            "wait" -> return JSONObject().put("control", control.awaitAgent(session, q.getLong("timeoutMs").coerceIn(0, 25_000)))
            else -> return act(op, session, q)
        }
        return JSONObject()
    }

    /** After the last input, never during one. A phone that does not answer in time is given back as it is. */
    private fun returnToOrigin(session: String) {
        val until = SystemClock.elapsedRealtime() + RETURN_MS
        val done = INPUTS.submit { runCatching { HandsService.current().returnToOrigin(session, until) } }
        runCatching { done.get(RETURN_MS, TimeUnit.MILLISECONDS) }.onFailure { done.cancel(false) }
    }

    private fun act(op: String, session: String, q: JSONObject): JSONObject {
        app.control.requireAgent(session)
        val hands = HandsService.current()
        // Before the clock starts: the time the person holds the capsule is not the agent's.
        if (op !in READS) hands.awaitCapsule()
        hands.rememberOrigin(session)
        hands.startCommand(input = op !in READS)
        var meanwhile = ""
        try {
            return perform(hands, op, session, q).also { meanwhile = q.optString("meanwhile") }
        } catch (refusal: Refusal) {
            if (refusal.code == "needs_confirmation") meanwhile = HandsService.YOUR_TURN
            throw refusal
        } finally {
            hands.rest(meanwhile)
        }
    }

    private fun perform(hands: HandsService, op: String, session: String, q: JSONObject): JSONObject {
        when (op) {
            "tree" -> return hands.tree(session)
            "screenshot" -> return hands.screenshot(session)
        }
        val confirmed = q.optString("confirmed").ifEmpty { null }
        when (op) {
            "tap" -> hands.tap(session, q.getInt("x"), q.getInt("y"), confirmed, q.optString("asked"))
            "swipe" -> hands.swipe(
                session, q.getInt("fromX") to q.getInt("fromY"), q.getInt("toX") to q.getInt("toY"),
                q.optLong("durationMs", 300).coerceIn(1, 10_000), confirmed,
            )
            "type" -> hands.type(session, q.getString("text"))
            "back" -> hands.global(session, AccessibilityService.GLOBAL_ACTION_BACK)
            "home" -> hands.global(session, AccessibilityService.GLOBAL_ACTION_HOME)
            "launch" -> hands.launch(session, q.getString("package"), q.optString("activity").ifEmpty { null })
            else -> throw Refusal("bad_request", "Unknown operation.")
        }
        return JSONObject()
    }

    private fun reply(client: SSLSocket, id: Int?, work: () -> JSONObject) {
        val answer = JSONObject().put("id", id)
        try {
            answer.put("data", work()).put("ok", true)
        } catch (refusal: Refusal) {
            val error = JSONObject(refusal.details).put("code", refusal.code).put("message", refusal.message)
            answer.put("ok", false).put("error", error)
        } catch (error: Exception) {
            // Class and place only: a message could quote what was on the screen.
            val place = error.stackTrace.firstOrNull { it.className.startsWith(BuildConfig.APPLICATION_ID) }
            Log.w(TAG, "request failed: ${error.javaClass.simpleName} at ${place?.methodName}:${place?.lineNumber}")
            answer.put("ok", false).put("error", JSONObject().put("code", "bad_request").put("message", "The phone could not do this."))
        }
        val line = (answer.toString() + "\n").toByteArray()
        runCatching { synchronized(client) { client.outputStream.write(line); client.outputStream.flush() } }
    }

    private fun readLine(input: InputStream, limit: Int): String? {
        val line = java.io.ByteArrayOutputStream()
        while (true) {
            val byte = input.read()
            if (byte < 0) return null
            if (byte == '\n'.code) return line.toString("UTF-8")
            check(line.size() < limit) { "line too long" }
            line.write(byte)
        }
    }

    private fun thread(name: String, run: () -> Unit) = Thread(run, "brontes-$name").apply { isDaemon = true }.start()

    companion object {
        const val PORT = 47705
        private const val TAG = "BrontesPhone"
        private const val MAX_CLIENTS = 8
        private const val MAX_HELLO = 4_096
        private const val MAX_REQUEST = 256 * 1024
        private const val HELLO_MS = 10_000
        private const val REJECT_MS = 1_000L
        private const val RETURN_MS = 2_500L
        /** One hand: input from every connection runs in order. SIDE_OPS keep answering meanwhile. */
        private val INPUTS = Executors.newSingleThreadExecutor()
        private val READS = setOf("tree", "screenshot")
        private val SIDE_OPS = setOf("status", "release", "wait", "forget")
    }
}
