package dev.pickforge.brontes.phone

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.accessibilityservice.GestureDescription.StrokeDescription
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.Rect
import android.graphics.Region
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.util.Base64
import android.view.Display
import android.view.ViewConfiguration
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.UUID
import java.util.concurrent.CancellationException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean

/** Reads and touches the screen. Android runs it only while an agent has the phone. */
class HandsService : AccessibilityService() {
    private lateinit var overlay: Overlay
    private val control get() = phone.control

    override fun onServiceConnected() {
        gone = CompletableFuture()
        overlay = Overlay(this, control, phone.store)
        // An agent only gets the phone after the border is on the screen.
        val waiting = ready
        overlay.show { waiting.complete(this) }
        front()?.let { answered += it.id }
        lookSoon()
    }

    override fun onDestroy() {
        val left = ready
        ready = CompletableFuture()
        left.cancel(false) // Whoever still waits for this service stops waiting.
        gone.complete(Unit)
        if (::overlay.isInitialized) overlay.remove()
        eyes.looper.quit()
        super.onDestroy()
    }

    override fun onInterrupt() = Unit

    override fun onConfigurationChanged(newConfig: Configuration) {
        if (!::overlay.isInitialized) return
        overlay.place()
        lookSoon()
    }

    /** A blocked app must never find the service on, so leaving is faster than answering the PC. */
    override fun onAccessibilityEvent(event: AccessibilityEvent) {
        val pkg = event.packageName?.toString()
        // An app sends these itself, so it has started. Android sends the ones about windows.
        if (event.eventType != AccessibilityEvent.TYPE_WINDOWS_CHANGED) answered += event.windowId
        if (event.eventType == AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED) {
            if (pkg != packageName) lookSoon() // The clock in the capsule is a change too.
            return
        }
        lookSoon()
        val shown = event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED
        if (shown && pkg != null && blocked(pkg)) control.release()
        synchronized(screen) {
            lastChange = SystemClock.elapsedRealtime()
            if (shown && pkg != null) windowApps[event.windowId] = pkg
            screen.notifyAll()
        }
        // Right after a give back, the app in front is still the choice of the person.
        if (control.holder == Control.Holder.AGENT && control.turn == turn) appInFront()?.let { agentApp = it }
    }

    // --- Room for the person ---

    /** An app that does not answer holds up only this thread. */
    private val eyes = Handler(HandlerThread("brontes-eyes").apply { start() }.looper)
    private val looking = AtomicBoolean()
    @Volatile private var nextLook = 0L

    /** Windows whose app has started. Asking another one for its content could hold its start up. */
    private val answered = ConcurrentHashMap.newKeySet<Int>()

    /** Something changed, so the capsule may now lie on a button that was not there before. */
    private fun lookSoon() {
        if (!looking.compareAndSet(false, true)) return
        val wait = maxOf(LOOK_MS, nextLook - SystemClock.elapsedRealtime())
        if (!eyes.postDelayed(::look, wait)) looking.set(false)
    }

    private fun look() {
        looking.set(false)
        val quiet = awaitQuiet(LOOK_AGAIN_MS)
        if (commanded) return // The end of the command asks again.
        if (!quiet) return lookSoon()
        val began = SystemClock.elapsedRealtime()
        // The screen can change while this reads it. That change then asks for another look.
        val controls = runCatching { controls() }.getOrNull()
        val now = SystemClock.elapsedRealtime()
        // The app answers on the thread that draws it, so a slow one is asked less often.
        nextLook = now + maxOf(LOOK_AGAIN_MS, 5 * (now - began))
        if (controls == null) lookSoon() else if (!commanded) overlay.keepClear(controls)
    }

    /** Where the person can tap, without what it says. Null when the app takes too long to tell. */
    private fun controls(): List<Rect>? {
        val end = SystemClock.elapsedRealtime() + LOOK_LIMIT_MS
        val found = ArrayList<Rect>()
        var left = MAX_NODES
        fun read(node: AccessibilityNodeInfo): Boolean {
            if (SystemClock.elapsedRealtime() > end || --left < 0) return false
            if (!node.isVisibleToUser) return true
            if (isControl(node)) found += node.box()
            return (0 until node.childCount).all { i -> node.getChild(i)?.let(::read) != false }
        }
        clearCache()
        for (window in appWindows()) {
            if (window.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD) {
                val keys = Region().also(window::getRegionInScreen).bounds
                // The keyboard is taller than a button, but every part of it is one.
                val part = dp(KEY_ROW)
                for (top in keys.top until keys.bottom step part) found += Rect(keys.left, top, keys.right, minOf(top + part, keys.bottom))
            } else if (window.id in answered) {
                if (window.root?.let(::read) == false) return null
            }
        }
        return found
    }

    private val screen = Object()
    private var lastChange = 0L
    private val windowApps = HashMap<Int, String>()

    /** The app in front when the agent last had the phone. */
    @Volatile private var agentApp: String? = null
    private var origin: String? = null
    @Volatile private var turn = -1

    /**
     * Before the agent acts: which app the person left open, to go back to it at the end. After a give
     * back it is another one only if the person went to another app.
     */
    fun rememberOrigin(session: String) {
        val now = control.turn
        if (now == turn) return
        val first = turn < 0
        val left = agentApp
        turn = now // One try. Later the app in front may be the agent's.
        var pkg: String? = null
        // An app that is still starting has nothing to read yet.
        awaitQuiet(SETTLE_MS) { clearCache(); pkg = front()?.root?.packageName?.toString(); pkg != null }
        val found = pkg ?: return
        // It was open before this service, so no window event told about it.
        if (blocked(found)) throw blockedApp(session)
        if (first || found != left) origin = found
    }

    /** The agent is done, so the person finds the phone as they handed it over. Nothing moves after [until]. */
    fun returnToOrigin(session: String, until: Long) {
        requireFree(session)
        rememberOrigin(session)
        val pkg = origin ?: return
        val now = turn
        clearCache()
        if (front()?.root?.packageName == pkg || blocked(pkg)) return
        val home = packageManager.resolveActivity(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME), PackageManager.MATCH_DEFAULT_ONLY)
        val main = packageManager.getLaunchIntentForPackage(pkg)?.component
        // The questions above can take seconds, and the person may have taken the phone meanwhile.
        requireFree(session)
        if (control.turn != now || SystemClock.elapsedRealtime() > until) return
        if (home?.activityInfo?.packageName == pkg) {
            performGlobalAction(GLOBAL_ACTION_HOME)
            return
        }
        // Exactly what the home screen sends, so Android opens no second copy.
        if (main != null) startActivity(Intent.makeMainActivity(main).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED))
    }

    /**
     * Asking a window for its content while its app starts holds the start up for five seconds. So wait
     * for Android's events, and ask once no window has changed for a moment.
     */
    private fun awaitQuiet(timeoutMs: Long, ready: () -> Boolean = { true }): Boolean {
        val end = SystemClock.elapsedRealtime() + timeoutMs
        while (true) {
            val now = SystemClock.elapsedRealtime()
            val quiet = synchronized(screen) { lastChange } + QUIET_MS - now
            if (quiet <= 0 && ready()) return true
            if (now >= end) return false
            synchronized(screen) { screen.wait(minOf(if (quiet > 0) quiet else ASK_AGAIN_MS, end - now).coerceAtLeast(1)) }
        }
    }

    private var readUntil = 0L

    /** Android waits up to five seconds for each view of an app that does not answer. */
    fun startReading() { readUntil = SystemClock.elapsedRealtime() + READ_MS }

    private var commandAt = 0L
    @Volatile private var commanded = false

    /**
     * The time a step shows counts from the command, with the checks before the touch. An [input] ends
     * the turn of the person at once. A read does not, because the agent may only look if they are done.
     */
    fun startCommand(input: Boolean) {
        commandAt = SystemClock.elapsedRealtime()
        commanded = true
        startReading()
        if (input) overlay.endTurn(getString(R.string.step_thinking), commandAt)
    }

    private fun checkTime() {
        if (SystemClock.elapsedRealtime() > readUntil) throw Refusal("app_not_responding", "The app on the screen does not answer. Wait a moment and read it again.")
    }

    private fun step(text: Int) = step(getString(text))

    private fun step(text: String) = overlay.step(text, commandAt)

    /** Between two commands: what the agent said it does meanwhile, or that it is thinking. */
    fun rest(meanwhile: String) {
        val text = when (meanwhile) {
            "watching" -> R.string.step_watching
            "listening" -> R.string.step_listening
            "reading" -> R.string.step_reading
            "waiting" -> R.string.step_waiting
            YOUR_TURN -> R.string.step_your_turn
            else -> R.string.step_thinking
        }
        overlay.step(getString(text), SystemClock.elapsedRealtime(), yours = meanwhile == YOUR_TURN)
        commanded = false
        lookSoon()
    }

    /** While the person holds the capsule nothing moves under their finger. */
    fun awaitCapsule() {
        val end = SystemClock.elapsedRealtime() + CAPSULE_MS
        while (overlay.held) {
            if (SystemClock.elapsedRealtime() > end) throw capsuleMoved()
            SystemClock.sleep(30)
        }
    }

    /** The last check before something happens on the screen. */
    private fun requireFree(session: String) {
        control.requireAgent(session)
        if (overlay.held) throw capsuleMoved()
    }

    private fun capsuleMoved() = Refusal("capsule_moved", "The person moved the capsule. Read the screen and go on.")

    // --- Reading ---

    fun tree(session: String): JSONObject {
        overlay.look(getString(R.string.step_reading), commandAt)
        requireOpenScreen(session)
        val xml = StringBuilder("<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation=\"0\">")
        var left = MAX_NODES
        // The keys are noise, unless the keyboard shows something that covers the app.
        val covered = front()?.root?.isVisibleToUser != true
        for (window in appWindows().filter { covered || it.type != AccessibilityWindowInfo.TYPE_INPUT_METHOD }) {
            window.root?.let { left = write(it, 0, xml, left, Guard.mentionsCode(readAll(it))) }
        }
        xml.append("</hierarchy>")
        return JSONObject().put("xml", xml.toString())
            .put("density", resources.displayMetrics.densityDpi)
            .put("package", front()?.root?.packageName ?: JSONObject.NULL)
    }

    private fun write(node: AccessibilityNodeInfo, index: Int, out: StringBuilder, budget: Int, nearCode: Boolean): Int {
        checkTime()
        if (budget <= 0 || !node.isVisibleToUser) return budget
        fun attr(name: String, value: Any?) = out.append(' ').append(name).append("=\"").append(escape(value?.toString().orEmpty())).append('"')
        out.append("<node")
        attr("index", index)
        attr("text", if (isSecret(node)) "" else node.text?.toString()?.let { Guard.hideCode(it, nearCode) })
        attr("hint", node.hintText)
        attr("resource-id", node.viewIdResourceName)
        attr("class", node.className)
        attr("package", node.packageName)
        attr("content-desc", node.contentDescription?.toString()?.let { Guard.hideCode(it, nearCode) })
        attr("checkable", node.isCheckable)
        @Suppress("DEPRECATION") // Its replacement needs Android 16.
        attr("checked", node.isChecked)
        attr("clickable", node.isClickable)
        attr("enabled", node.isEnabled)
        attr("focusable", node.isFocusable)
        attr("focused", node.isFocused)
        attr("scrollable", node.isScrollable)
        attr("long-clickable", node.isLongClickable)
        attr("password", node.isPassword)
        attr("selected", node.isSelected)
        val box = node.box()
        attr("bounds", "[${box.left},${box.top}][${box.right},${box.bottom}]")
        out.append('>')
        var left = budget - 1
        for (i in 0 until node.childCount) node.getChild(i)?.let { left = write(it, i, out, left, nearCode) }
        out.append("</node>")
        return left
    }

    fun screenshot(session: String): JSONObject {
        overlay.look(getString(R.string.step_reading), commandAt)
        requireOpenScreen(session)
        val shot = overlay.unseen {
            try {
                capture { done -> takeScreenshot(Display.DEFAULT_DISPLAY, mainExecutor, done) }
            } catch (failure: CaptureFailed) {
                if (failure.code != ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT) throw failure
                SystemClock.sleep(SCREENSHOT_INTERVAL_MS)
                capture { done -> takeScreenshot(Display.DEFAULT_DISPLAY, mainExecutor, done) }
            }
        }
        val png = ByteArrayOutputStream()
        val size = shot.hardwareBuffer.use { buffer ->
            val bitmap = checkNotNull(Bitmap.wrapHardwareBuffer(buffer, shot.colorSpace)).copy(Bitmap.Config.ARGB_8888, false)
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, png)
            bitmap.width to bitmap.height
        }
        control.requireAgent(session)
        return JSONObject().put("png", Base64.encodeToString(png.toByteArray(), Base64.NO_WRAP)).put("width", size.first).put("height", size.second)
    }

    // --- Acting ---

    fun tap(session: String, x: Int, y: Int, confirmed: String?, asked: String) {
        overlay.point(x, y)
        // Before the checks, so the target cannot change between them and the tap.
        overlay.awaitCursor()
        requireOpenScreen(session)
        val target = reach(x, y)
        permit(session, target, "tap", confirmed, asked)
        requireFree(session)
        step(tapping(target.label))
        stroke(session, x, y, x, y, TAP_MS)
    }

    private fun tapping(label: String): String {
        val name = label.lines().first()
        return when (Guard.deed(label)) {
            Guard.Deed.LIKE -> getString(R.string.step_liking)
            Guard.Deed.SEND -> getString(R.string.step_sending)
            Guard.Deed.POST -> getString(R.string.step_posting)
            Guard.Deed.FOLLOW -> getString(R.string.step_following)
            Guard.Deed.SHARE -> getString(R.string.step_sharing)
            Guard.Deed.DELETE -> getString(R.string.step_deleting)
            null -> if (name.isEmpty()) getString(R.string.step_tapping_plain) else getString(R.string.step_tapping, name.take(40))
        }
    }

    fun swipe(session: String, from: Pair<Int, Int>, to: Pair<Int, Int>, durationMs: Long, confirmed: String?) {
        overlay.point(from.first, from.second)
        overlay.awaitCursor()
        requireOpenScreen(session)
        val target = reach(from.first, from.second)
        val slop = 3 * ViewConfiguration.get(this).scaledTouchSlop
        val action = Guard.gesture(to.first - from.first, to.second - from.second, slop, durationMs, target.inList, target.keeps(to))
        permit(session, target, action, confirmed)
        requireFree(session)
        step(R.string.step_browsing)
        stroke(session, from.first, from.second, to.first, to.second, durationMs)
    }

    /** What is under a point right now, with our own capsule out of the way. */
    private fun reach(x: Int, y: Int): Target {
        overlay.makeWay(x, y)
        clearCache()
        val target = targetAt(x, y)
        if (target.keyboard) focusedField()?.let(::refuseSecret)
        return target
    }

    fun type(session: String, text: String) {
        requireOpenScreen(session)
        val field = requirePlainField()
        val old = if (field.isShowingHintText) "" else field.text?.toString().orEmpty()
        val start = field.textSelectionStart.takeIf { it in 0..old.length } ?: old.length
        val end = field.textSelectionEnd.takeIf { it in start..old.length } ?: start
        val next = old.replaceRange(start, end, text)
        field.box().let { overlay.point(it.centerX(), it.centerY(), text = true) }
        requireFree(session)
        step(R.string.step_typing)
        val done = field.performAction(
            AccessibilityNodeInfo.ACTION_SET_TEXT,
            Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, next) },
        )
        if (!done) throw Refusal("no_text_field", "This field does not take text from Brontes.")
        val cursor = start + text.length
        field.performAction(
            AccessibilityNodeInfo.ACTION_SET_SELECTION,
            Bundle().apply {
                putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, cursor)
                putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, cursor)
            },
        )
    }

    /** Leaving a protected screen is always possible. */
    fun global(session: String, action: Int) {
        requireFree(session)
        step(R.string.step_browsing)
        performGlobalAction(action)
    }

    fun launch(session: String, pkg: String, activity: String?) {
        control.requireAgent(session)
        val intent = packageManager.getLaunchIntentForPackage(pkg) ?: throw Refusal("app_not_found", "No app with a screen has the package name $pkg.")
        if (pkg == packageName) throw Refusal("protected_window", "Only the person can use the Brontes app.")
        if (blocked(pkg)) throw blockedApp(session)
        if (activity != null) intent.setClassName(pkg, if (activity.startsWith(".")) pkg + activity else activity)
        clearCache()
        val open = front()?.root?.packageName == pkg
        requireFree(session)
        step(getString(R.string.step_opening, label(pkg)))
        try {
            startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Exception) {
            throw Refusal("app_not_found", "Android could not open this screen.")
        }
        // An app that is already open may have nothing new to show.
        val shown = awaitQuiet(if (open) SETTLE_MS else LAUNCH_MS) { inFront(pkg) } || inFront(pkg)
        control.requireAgent(session)
        if (!open && !shown) throw Refusal("app_not_open", "The app did not come to the front. Read the screen.")
    }

    /**
     * Asks only Android, never the app, which may still be starting. The home screen can report itself
     * after the app, so the last report alone does not say who is in front.
     */
    private fun inFront(pkg: String): Boolean {
        clearCache()
        return appInFront() == pkg
    }

    private fun appInFront(): String? {
        val window = front()?.id
        return synchronized(screen) { windowApps[window] }
    }

    /**
     * Android 17 lets a running gesture finish after a person touches the screen, so every stroke is
     * cut into short parts and control is checked between them.
     */
    private fun stroke(session: String, x1: Int, y1: Int, x2: Int, y2: Int, durationMs: Long) {
        val parts = ((durationMs + PART_MS - 1) / PART_MS).toInt().coerceAtLeast(1)
        val at = { part: Int -> (x1 + (x2 - x1) * part / parts.toFloat()) to (y1 + (y2 - y1) * part / parts.toFloat()) }
        var last: StrokeDescription? = null
        requireFree(session)
        overlay.fingerDown(x1, y1)
        try {
            for (part in 0 until parts) {
                try {
                    control.requireAgent(session)
                } catch (refusal: Refusal) {
                    last?.let { finish(it, at(part), at(parts)) }
                    throw refusal
                }
                val began = SystemClock.elapsedRealtime()
                val next = extend(last, at(part), at(part + 1), durationMs / parts, more = part < parts - 1)
                if (x1 != x2 || y1 != y2) at(part + 1).let { overlay.fingerMove(it.first, it.second, next.duration) }
                if (!send(next)) {
                    // Android cancels our gesture when a finger lands, sometimes without reporting the touch.
                    if (overlay.tookFinger(began)) throw capsuleMoved()
                    control.humanTouched()
                    control.requireAgent(session)
                }
                last = next
            }
        } finally {
            overlay.fingerUp() // Also when the stroke is refused or cut short.
        }
    }

    private fun extend(last: StrokeDescription?, from: Pair<Float, Float>, to: Pair<Float, Float>, ms: Long, more: Boolean): StrokeDescription {
        val path = Path().apply { moveTo(from.first, from.second); if (to != from) lineTo(to.first, to.second) }
        val length = ms.coerceAtLeast(1)
        return last?.continueStroke(path, 0, length, more) ?: StrokeDescription(path, 0, length, more)
    }

    /**
     * Takes the agent's finger off where the approved gesture ends. Lifted halfway, a slow scroll that
     * began on a button would be a tap on it. Android may have done it already and then never answers.
     */
    private fun finish(last: StrokeDescription, at: Pair<Float, Float>, end: Pair<Float, Float>) {
        dispatchGesture(GestureDescription.Builder().addStroke(extend(last, at, end, FINISH_MS, more = false)).build(), null, null)
    }

    private fun send(stroke: StrokeDescription): Boolean {
        val result = CompletableFuture<Boolean>()
        val callback = object : GestureResultCallback() {
            override fun onCompleted(gesture: GestureDescription) { result.complete(true) }
            override fun onCancelled(gesture: GestureDescription) { result.complete(false) }
        }
        if (!dispatchGesture(GestureDescription.Builder().addStroke(stroke).build(), callback, null)) return false
        return runCatching { result.get(stroke.duration + 2_000, TimeUnit.MILLISECONDS) }.getOrDefault(false)
    }

    // --- Guards ---

    private class Target(val label: String, val viewId: String, val app: String, val place: String, val keyboard: Boolean, val inList: Boolean, val field: Boolean, val screen: String, val box: Rect?, val large: Boolean) {
        /** A map or a canvas is one big control without a name. Moving inside it is only moving. */
        fun keeps(point: Pair<Int, Int>) = box?.contains(point.first, point.second) == true && !(large && label.isEmpty())
    }

    /** What the person was asked about. A yes counts only for exactly this. */
    private data class Question(val action: String, val place: String, val label: String, val screen: Int)

    private class Pending(val id: String, val question: Question, val until: Long)

    private var pending: Pending? = null

    private fun permit(session: String, target: Target, action: String, confirmed: String?, asked: String = "") {
        val question = pending
        pending = null
        if (target.field && action == "tap") return // Only moves the focus. Typing has its own check.
        val verdict = Guard.control(target.label, target.viewId, target.screen, target.inList)
        if (verdict == Guard.Verdict.REFUSE_PAYMENT) throw Refusal("payment_refused", "Brontes does not pay, buy or subscribe.")
        if (isHarmless(action, verdict, target)) return
        // The person's own request was the yes. A long press or a swipe does more than the label says.
        if (action == "tap" && Guard.covers(asked, target.label, target.screen)) return
        val now = Question(action, target.place, target.label, screenHash())
        val time = SystemClock.elapsedRealtime()
        if (question != null && question.id == confirmed && question.question == now && question.until > time) return
        val next = Pending(UUID.randomUUID().toString(), now, time + CONFIRM_MS)
        control.requireAgent(session)
        pending = next
        throw Refusal(
            "needs_confirmation", "Ask the person before this action.",
            mapOf("label" to target.label, "app" to target.app, "confirmId" to next.id),
        )
    }

    private fun isHarmless(action: String, verdict: Guard.Verdict, target: Target) = when (action) {
        "tap" -> verdict == Guard.Verdict.ALLOW
        "press" -> false // Opens menus that no label announces.
        "scroll" -> true
        // Swiping a list row sideways usually deletes or archives it. Elsewhere only a control that says so matters.
        else -> !target.inList && (verdict == Guard.Verdict.ALLOW || target.label.isEmpty())
    }

    private fun requireOpenScreen(session: String) {
        awaitKnownScreen(session)
        val shown = appWindows()
        if (shown.any { window -> window.root?.packageName?.toString()?.let(::blocked) == true }) throw blockedApp(session)
        // The switches that hold the agent back live there.
        if (shown.any { it.root?.packageName == packageName }) throw Refusal("protected_window", "Only the person can use the Brontes app. Open another app.")
        if (shown.any { Guard.purchaseWindow(it.title?.toString().orEmpty()) }) throw Refusal("payment_refused", "A purchase is open. Brontes does not pay, buy or subscribe.")
        if (shown.filter { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }.any(::isProtected)) {
            throw Refusal("protected_window", "This app hides its screen. Brontes respects that.")
        }
    }

    /** While apps change places Android cannot say which one is in front. No guard works then, so nothing else may. */
    private fun awaitKnownScreen(session: String) {
        awaitQuiet(SETTLE_MS)
        val start = SystemClock.elapsedRealtime()
        while (true) {
            control.requireAgent(session)
            clearCache() // On a busy phone the cached screen lags behind the real one.
            val apps = windows.filter { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }
            val known = apps.isNotEmpty() && apps.all { it.root?.packageName != null }
            val waited = SystemClock.elapsedRealtime() - start
            // A keyboard or a dialog may cover the whole app and stay there.
            if (known && (waited > COVERED_MS || front()?.root?.isVisibleToUser == true)) {
                answered += apps.map { it.id }
                return
            }
            if (waited > SCREEN_MS) throw Refusal("protected_window", "Android does not say which app is open. Go home or open another app.")
            SystemClock.sleep(60)
        }
    }

    private fun blockedApp(session: String): Refusal {
        control.release(session)
        return Refusal("blocked_app", "Brontes does not use bank, wallet, password or authenticator apps. The phone was given back.")
    }

    /** Android refuses to picture a protected window. That refusal is the only public way to learn about it. */
    private fun isProtected(window: AccessibilityWindowInfo): Boolean {
        repeat(3) {
            val error = try {
                capture { done -> takeScreenshotOfWindow(window.id, mainExecutor, done) }.hardwareBuffer.close()
                0
            } catch (failure: CaptureFailed) {
                failure.code
            } catch (_: TimeoutException) {
                ERROR_TAKE_SCREENSHOT_INTERNAL_ERROR
            }
            when (error) {
                0 -> return false
                ERROR_TAKE_SCREENSHOT_SECURE_WINDOW -> return true
                ERROR_TAKE_SCREENSHOT_INVALID_WINDOW -> return false
                // An app can protect a window it already shows, so an earlier answer is no answer.
                ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT -> SystemClock.sleep(SCREENSHOT_INTERVAL_MS)
            }
        }
        return true
    }

    private fun focusedField() = findFocus(AccessibilityNodeInfo.FOCUS_INPUT)?.takeIf { it.isEditable }

    private fun requirePlainField(): AccessibilityNodeInfo {
        val field = focusedField() ?: throw Refusal("no_text_field", "No text field has the focus. Tap one first.")
        refuseSecret(field)
        return field
    }

    private fun refuseSecret(field: AccessibilityNodeInfo) {
        if (isSecret(field)) throw Refusal("sensitive_field", "This field takes a password, a code or a card. Only the person can fill it in.")
    }

    private fun isSecret(node: AccessibilityNodeInfo): Boolean {
        if (node.isPassword || !node.isEditable) return node.isPassword
        val names = listOf(node.labeledBy?.text, node.hintText, node.contentDescription, node.viewIdResourceName)
        return Guard.secretField(false, *names.map { it?.toString().orEmpty() }.toTypedArray())
    }

    private fun targetAt(x: Int, y: Int): Target {
        val window = windows.sortedByDescending { it.layer }.firstOrNull { it.type != AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY && Rect().also(it::getBoundsInScreen).contains(x, y) }
        val root = window?.root
        val path = root?.let { touched(it, x, y) }.orEmpty()
        val control = path.firstOrNull(::isControl)
        val app = root?.packageName?.toString().orEmpty()
        return Target(
            label = control?.let(::name).orEmpty(), viewId = control?.viewIdResourceName.orEmpty(), app = label(app),
            // Without a control only the point itself says what the person agreed to.
            place = if (control == null) "$app $x,$y" else "$app ${control.viewIdResourceName} ${control.box().flattenToString()}",
            keyboard = window?.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD,
            inList = path.any { (it.collectionInfo?.rowCount ?: 0) != 0 || it.collectionItemInfo != null },
            field = control?.isEditable == true, screen = root?.let(::readAll).orEmpty(),
            box = control?.box(), large = control != null && control.box().height() > resources.displayMetrics.heightPixels / 3,
        )
    }

    private fun isControl(node: AccessibilityNodeInfo) = node.isClickable || node.isLongClickable || node.isCheckable || node.isEditable

    /**
     * The nodes under a point, innermost first, ending in the control that gets the touch. A see-through
     * layer on top has no control, so the search goes on behind it, as the touch does.
     */
    private fun touched(node: AccessibilityNodeInfo, x: Int, y: Int): List<AccessibilityNodeInfo> {
        checkTime()
        if (!node.isVisibleToUser || !node.box().contains(x, y)) return emptyList()
        var plain = emptyList<AccessibilityNodeInfo>()
        for (i in node.childCount - 1 downTo 0) {
            val found = node.getChild(i)?.let { touched(it, x, y) }.orEmpty()
            if (found.any(::isControl)) return found + node
            if (plain.isEmpty()) plain = found
        }
        return plain + node
    }

    /** What a person reads on a control: its own words, or those of its plain children. */
    private fun name(node: AccessibilityNodeInfo): String {
        val own = node.contentDescription ?: node.text ?: node.hintText
        if (!own.isNullOrBlank()) return own.toString().trim()
        return (0 until node.childCount).mapNotNull(node::getChild).filter { !it.isClickable }.map(::name).filter { it.isNotEmpty() }.joinToString("\n")
    }

    private fun screenHash() = front()?.root?.let(::readAll).orEmpty().hashCode()

    private fun readAll(root: AccessibilityNodeInfo): String {
        val seen = StringBuilder()
        fun read(node: AccessibilityNodeInfo) {
            checkTime()
            if (!node.isVisibleToUser) return
            for (words in listOf(node.text, node.contentDescription)) if (!words.isNullOrEmpty()) seen.append(words).append('\n')
            for (i in 0 until node.childCount) node.getChild(i)?.let(::read)
        }
        read(root)
        return seen.toString()
    }

    private fun appWindows() = windows.filter { it.type != AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY }

    private fun front() = windows.filter { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }.let { all -> all.firstOrNull { it.isActive } ?: all.maxByOrNull { it.layer } }

    private fun blocked(pkg: String) = pkg != packageName && Guard.blockedApp(pkg, label(pkg))

    private fun label(pkg: String): String =
        runCatching { packageManager.getApplicationLabel(packageManager.getApplicationInfo(pkg, 0)).toString() }.getOrDefault(pkg)

    private class CaptureFailed(val code: Int) : Exception()

    private fun capture(start: (TakeScreenshotCallback) -> Unit): ScreenshotResult {
        val result = CompletableFuture<ScreenshotResult>()
        start(object : TakeScreenshotCallback {
            override fun onSuccess(screenshot: ScreenshotResult) { result.complete(screenshot) }
            override fun onFailure(errorCode: Int) { result.completeExceptionally(CaptureFailed(errorCode)) }
        })
        return try {
            result.get(5, TimeUnit.SECONDS)
        } catch (error: ExecutionException) {
            throw error.cause ?: error
        }
    }

    companion object {
        /** The agent cannot go on before the person does or allows something. */
        const val YOUR_TURN = "your_turn"
        private const val MAX_NODES = 5_000
        private const val LOOK_MS = 300L
        private const val LOOK_AGAIN_MS = 1_000L
        private const val LOOK_LIMIT_MS = 1_500L
        private const val KEY_ROW = 48
        private const val TAP_MS = 60L
        private const val FINISH_MS = 20L
        private const val PART_MS = 150L
        private const val SCREEN_MS = 3_000L
        private const val COVERED_MS = 700L
        private const val LAUNCH_MS = 10_000L
        private const val READ_MS = 8_000L
        private const val ASK_AGAIN_MS = 100L
        private const val QUIET_MS = 250L
        private const val SETTLE_MS = 1_500L
        private const val CAPSULE_MS = 8_000L
        private const val CONFIRM_MS = 120_000L
        private const val SCREENSHOT_INTERVAL_MS = 350L

        @Volatile private var ready = CompletableFuture<HandsService>()

        /** Completes when Android has stopped the service. */
        @Volatile private var gone: CompletableFuture<Unit> = CompletableFuture.completedFuture(Unit)

        /** Taking the phone right after a release must not find the service that is still leaving. */
        fun awaitGone() { runCatching { gone.get(3, TimeUnit.SECONDS) } }

        fun awaitReady(): HandsService? = try {
            ready.get(5, TimeUnit.SECONDS)
        } catch (_: TimeoutException) {
            null
        } catch (_: CancellationException) {
            null
        }

        private fun open() = ready.takeIf { it.isDone && !it.isCancelled }?.getNow(null)

        fun current(): HandsService = open() ?: throw Refusal("phone_not_ready", "The accessibility service stopped. Take the phone again.")

        fun redraw() { open()?.overlay?.draw() }

        fun finish() { open()?.overlay?.remove() }

        private fun AccessibilityNodeInfo.box() = Rect().also(::getBoundsInScreen)

        private fun escape(raw: String) = buildString(raw.length) {
            for (c in raw) when {
                c == '&' -> append("&amp;")
                c == '<' -> append("&lt;")
                c == '>' -> append("&gt;")
                c == '"' -> append("&quot;")
                c == '\n' -> append("&#10;")
                c < ' ' -> append(' ')
                else -> append(c)
            }
        }
    }
}
