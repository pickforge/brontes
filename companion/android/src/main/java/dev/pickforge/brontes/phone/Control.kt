package dev.pickforge.brontes.phone

import android.app.KeyguardManager
import android.content.ComponentName
import android.content.Context
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import org.json.JSONObject

/** A refusal the PC understands. The codes are listed in docs/phone-control.md. */
class Refusal(val code: String, message: String, val details: Map<String, String> = emptyMap()) : Exception(message)

/** Who has the phone. Every change of hands goes through here. */
class Control(private val context: Context, private val store: Store) {
    enum class Holder { NONE, AGENT, HUMAN }

    private val lock = Object()
    private val starting = Any()
    private val switching = Any()
    private var session: String? = null
    private var lastUse = 0L
    private var carLock: PowerManager.WakeLock? = null
    private var carEnd = 0L

    @Volatile var title = ""
        private set

    @Volatile var holder = Holder.NONE
        private set

    /** Counts how often the agent got the phone from the person. */
    @Volatile var turn = 0
        private set

    /** Wall clock time in ms, or null. */
    @Volatile var carModeUntil: Long? = null
        private set

    /** Called on any thread after a change that the notification or the app shows. */
    @Volatile var listener: () -> Unit = {}

    private fun onChange() {
        HandsService.redraw()
        listener()
    }

    private val keyguard get() = context.getSystemService(KeyguardManager::class.java)
    private val power get() = context.getSystemService(PowerManager::class.java)
    val locked get() = keyguard.isDeviceLocked || keyguard.isKeyguardLocked

    fun status(): JSONObject {
        val phone = JSONObject().put("allowed", store.allowed).put("locked", locked).put("screenOn", power.isInteractive)
        return synchronized(lock) {
            phone.put("carModeUntil", carModeUntil ?: JSONObject.NULL).put("session", session ?: JSONObject.NULL)
            .put("control", holder.name.lowercase())
        }
    }

    /** One at a time, so a slow start never overlaps the next session. Stop does not wait for it. */
    fun take(id: String, name: String) = synchronized(starting) {
        if (!claim(id, name)) return@synchronized
        try {
            if (!startHands() && !(has(id) && startHands())) {
                if (!has(id)) throw Refusal("not_taken", "The person stopped the session.")
                throw Refusal("phone_not_ready", "Android did not start the accessibility service. Pair the phone again.")
            }
        } catch (error: Exception) {
            release(id)
            throw if (error is SecurityException) Refusal("phone_not_ready", "The phone lost a permission. Pair it again.") else error
        }
        // The person may have pressed Stop meanwhile. That release already switched the service off.
        if (!has(id)) throw Refusal("not_taken", "The person stopped the session.")
        Notices.clearUnlock(context)
        onChange()
    }

    private fun has(id: String) = synchronized(lock) { session == id }

    /** False when [id] already has the phone. */
    private fun claim(id: String, name: String): Boolean = synchronized(lock) {
        if (!store.allowed) throw Refusal("phone_not_allowed", "The person turned control off on the phone.")
        if (session != null && session != id) throw Refusal("phone_busy", "Another session is using the phone.")
        wake()
        if (locked) {
            Notices.askToUnlock(context, name)
            throw Refusal("phone_locked", "The phone is locked. Ask the person to unlock it.")
        }
        if (session == id) return false
        session = id
        title = name
        holder = Holder.AGENT
        turn++
        lastUse = SystemClock.elapsedRealtime()
        true
    }

    /** Throws unless [id] has the phone right now. Checked before and between the parts of an input. */
    fun requireAgent(id: String) {
        requireHolder(id)
        // Asking Android can take long, and a finger must never wait for this lock meanwhile.
        val closed = locked
        requireHolder(id)
        if (closed) throw Refusal("phone_locked", "The phone is locked. Ask the person to unlock it.")
    }

    private fun requireHolder(id: String) = synchronized(lock) {
        if (session != id) throw Refusal("not_taken", "This session no longer has the phone.")
        lastUse = SystemClock.elapsedRealtime()
        if (holder != Holder.AGENT) throw Refusal("human_control_active", "The person is using the phone. Wait until they give it back.")
    }

    fun humanTouched() = change { if (holder == Holder.AGENT) holder = Holder.HUMAN }

    fun giveBack() = change {
        if (holder == Holder.HUMAN) {
            holder = Holder.AGENT
            turn++
        }
    }

    /** Ends the session, or whichever is active when [id] is null. Safe to repeat. */
    fun release(id: String? = null) {
        synchronized(lock) {
            if (session == null || (id != null && session != id)) return
            session = null
            holder = Holder.NONE
            lock.notifyAll()
        }
        HandsService.finish()
        runCatching { switchHands() }
        onChange()
    }

    /** Waits until the person gives the phone back, the session ends or the time is over. */
    fun awaitAgent(id: String, timeoutMs: Long): String = synchronized(lock) {
        val end = SystemClock.elapsedRealtime() + timeoutMs
        while (session == id && holder == Holder.HUMAN) {
            val left = end - SystemClock.elapsedRealtime()
            if (left <= 0) break
            lock.wait(left)
        }
        if (session != id) throw Refusal("not_taken", "This session no longer has the phone.")
        holder.name.lowercase()
    }

    fun releaseIfIdle() {
        val idle = synchronized(lock) {
            val limit = if (holder == Holder.HUMAN) HUMAN_IDLE_MS else AGENT_IDLE_MS
            session?.takeIf { SystemClock.elapsedRealtime() - lastUse > limit }
        }
        if (idle != null) release(idle)
        if (synchronized(lock) { SystemClock.elapsedRealtime() >= carEnd }) stopCarMode()
    }

    /** Keeps an unlocked phone awake, as a map app does. The lock itself is untouched. */
    fun startCarMode(durationMs: Long) {
        synchronized(lock) {
            @Suppress("DEPRECATION") // No other lock keeps the screen on from outside an activity.
            val wake = carLock ?: power.newWakeLock(PowerManager.SCREEN_DIM_WAKE_LOCK, "brontes:car").apply { setReferenceCounted(false) }
            wake.acquire(durationMs)
            carLock = wake
            carEnd = SystemClock.elapsedRealtime() + durationMs
            carModeUntil = System.currentTimeMillis() + durationMs
        }
        onChange()
    }

    fun stopCarMode() {
        synchronized(lock) {
            if (carModeUntil == null) return
            carLock?.release()
            carModeUntil = null
        }
        onChange()
    }

    /** A crash or restart must not leave the accessibility service on. */
    fun switchHandsOff() = runCatching { switchHands() }

    private fun change(update: () -> Unit) {
        synchronized(lock) {
            if (session == null) return
            update()
            lastUse = SystemClock.elapsedRealtime()
            lock.notifyAll()
        }
        onChange()
    }

    private fun wake() {
        if (power.isInteractive) return
        @Suppress("DEPRECATION")
        power.newWakeLock(PowerManager.SCREEN_DIM_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP, "brontes:wake").acquire(WAKE_MS)
        SystemClock.sleep(WAKE_SETTLE_MS)
    }

    /** After a crash Android delays the restart. Switching the service off and on asks again. */
    private fun startHands(): Boolean {
        switchHands(on = false)
        HandsService.awaitGone()
        switchHands()
        return HandsService.awaitReady() != null
    }

    /** Follows the session, so a late release cannot switch off the service of the next one. */
    private fun switchHands(on: Boolean? = null) = synchronized(switching) {
        val wanted = on ?: synchronized(lock) { session != null }
        val mine = ComponentName(context, HandsService::class.java).flattenToString()
        val resolver = context.contentResolver
        val others = Settings.Secure.getString(resolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES).orEmpty()
            .split(':').filter { it.isNotEmpty() && ComponentName.unflattenFromString(it)?.flattenToString() != mine }
        val next = if (wanted) others + mine else others
        Settings.Secure.putString(resolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES, next.joinToString(":"))
        // Some bank apps look at this switch even when no service is on.
        Settings.Secure.putInt(resolver, Settings.Secure.ACCESSIBILITY_ENABLED, if (next.isEmpty()) 0 else 1)
    }

    private companion object {
        const val AGENT_IDLE_MS = 5 * 60_000L
        const val HUMAN_IDLE_MS = 10 * 60_000L
        const val WAKE_MS = 10_000L
        const val WAKE_SETTLE_MS = 600L
    }
}
