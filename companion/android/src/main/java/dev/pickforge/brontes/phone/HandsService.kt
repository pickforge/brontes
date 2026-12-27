package dev.pickforge.brontes.phone

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.accessibilityservice.GestureDescription.StrokeDescription
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.Rect
import android.os.Bundle
import android.os.SystemClock
import android.util.Base64
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/** Reads and touches the screen. Android runs it only while an agent has the phone. */
class HandsService : AccessibilityService() {
    private lateinit var overlay: Overlay
    private val control get() = phone.control

    override fun onServiceConnected() {
        gone = CompletableFuture()
        overlay = Overlay(this, control)
        overlay.show()
        ready.complete(this)
    }

    override fun onDestroy() {
        ready = CompletableFuture()
        gone.complete(Unit)
        if (::overlay.isInitialized) overlay.remove()
        super.onDestroy()
    }

    override fun onInterrupt() = Unit

    /** A blocked app must never find the service on, so leaving is faster than answering the PC. */
    override fun onAccessibilityEvent(event: AccessibilityEvent) {
        val pkg = event.packageName?.toString() ?: return
        if (event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED && blocked(pkg)) control.release()
    }

    fun step(text: String) = overlay.step(text)

    // --- Reading ---

    fun tree(session: String): JSONObject {
        requireOpenScreen(session)
        val xml = StringBuilder("<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation=\"0\">")
        var left = MAX_NODES
        for (window in appWindows().filter { it.type != AccessibilityWindowInfo.TYPE_INPUT_METHOD }) {
            window.root?.let { left = write(it, 0, xml, left) }
        }
        xml.append("</hierarchy>")
        return JSONObject().put("xml", xml.toString())
            .put("density", resources.displayMetrics.densityDpi)
            .put("package", front()?.root?.packageName ?: JSONObject.NULL)
    }

    private fun write(node: AccessibilityNodeInfo, index: Int, out: StringBuilder, budget: Int): Int {
        if (budget <= 0 || !node.isVisibleToUser) return budget
        fun attr(name: String, value: Any?) = out.append(' ').append(name).append("=\"").append(escape(value?.toString().orEmpty())).append('"')
        out.append("<node")
        attr("index", index)
        attr("text", if (node.isPassword) "" else node.text)
        attr("hint", node.hintText)
        attr("resource-id", node.viewIdResourceName)
        attr("class", node.className)
        attr("package", node.packageName)
        attr("content-desc", node.contentDescription)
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
        for (i in 0 until node.childCount) node.getChild(i)?.let { left = write(it, i, out, left) }
        out.append("</node>")
        return left
    }

    fun screenshot(session: String): JSONObject {
        requireOpenScreen(session)
        val shot = capture<ScreenshotResult> { done -> takeScreenshot(android.view.Display.DEFAULT_DISPLAY, mainExecutor, done) }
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

    fun tap(session: String, x: Int, y: Int, confirmed: String?) {
        requireOpenScreen(session)
        val target = targetAt(x, y)
        if (target.keyboard) focusedField()?.let(::refuseSecret)
        permit(session, target, "tap", confirmed)
        step(if (target.label.isEmpty()) getString(R.string.step_tapping_plain) else getString(R.string.step_tapping, target.label.take(40)))
        overlay.clearing(x, y) { stroke(session, x, y, x, y, TAP_MS) }
    }

    fun swipe(session: String, from: Pair<Int, Int>, to: Pair<Int, Int>, durationMs: Long, confirmed: String?) {
        requireOpenScreen(session)
        val target = targetAt(from.first, from.second)
        if (target.keyboard) focusedField()?.let(::refuseSecret)
        val stays = from == to
        val sideways = kotlin.math.abs(to.first - from.first) > kotlin.math.abs(to.second - from.second)
        // Swiping a list row sideways usually deletes or archives it, and no label says so.
        if (stays || (sideways && target.inList)) permit(session, target, if (stays) "press" else "swipe", confirmed)
        step(getString(R.string.step_scrolling))
        overlay.clearing(from.first, from.second) { stroke(session, from.first, from.second, to.first, to.second, durationMs) }
    }

    fun type(session: String, text: String) {
        requireOpenScreen(session)
        val field = requirePlainField()
        step(getString(R.string.step_typing))
        val old = if (field.isShowingHintText) "" else field.text?.toString().orEmpty()
        val start = field.textSelectionStart.takeIf { it in 0..old.length } ?: old.length
        val end = field.textSelectionEnd.takeIf { it in start..old.length } ?: start
        val next = old.replaceRange(start, end, text)
        control.requireAgent(session)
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
        control.requireAgent(session)
        performGlobalAction(action)
    }

    fun launch(session: String, pkg: String, activity: String?) {
        control.requireAgent(session)
        val intent = packageManager.getLaunchIntentForPackage(pkg) ?: throw Refusal("app_not_found", "No app with a screen has the package name $pkg.")
        if (pkg == packageName) throw Refusal("protected_window", "Only the person can use the Brontes app.")
        if (blocked(pkg)) throw blockedApp(session)
        if (activity != null) intent.setClassName(pkg, if (activity.startsWith(".")) pkg + activity else activity)
        step(getString(R.string.step_opening, label(pkg)))
        try {
            startActivity(intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Exception) {
            throw Refusal("app_not_found", "Android could not open this screen.")
        }
        val end = SystemClock.elapsedRealtime() + LAUNCH_MS
        while (front()?.root?.packageName != pkg && SystemClock.elapsedRealtime() < end) {
            control.requireAgent(session)
            SystemClock.sleep(50)
        }
    }

    /**
     * Android 17 lets a running gesture finish after a person touches the screen, so every stroke is
     * cut into short parts and control is checked between them.
     */
    private fun stroke(session: String, x1: Int, y1: Int, x2: Int, y2: Int, durationMs: Long) {
        val parts = ((durationMs + PART_MS - 1) / PART_MS).toInt().coerceAtLeast(1)
        val at = { part: Int -> (x1 + (x2 - x1) * part / parts.toFloat()) to (y1 + (y2 - y1) * part / parts.toFloat()) }
        var last: StrokeDescription? = null
        for (part in 0 until parts) {
            try {
                control.requireAgent(session)
            } catch (refusal: Refusal) {
                last?.let { lift(it, at(part)) }
                throw refusal
            }
            val next = extend(last, at(part), at(part + 1), durationMs / parts, more = part < parts - 1)
            if (!send(next)) {
                // Android cancels our gesture when a finger lands, sometimes without reporting the touch.
                control.humanTouched()
                control.requireAgent(session)
            }
            last = next
        }
    }

    private fun extend(last: StrokeDescription?, from: Pair<Float, Float>, to: Pair<Float, Float>, ms: Long, more: Boolean): StrokeDescription {
        val path = Path().apply { moveTo(from.first, from.second); if (to != from) lineTo(to.first, to.second) }
        val length = ms.coerceAtLeast(1)
        return last?.continueStroke(path, 0, length, more) ?: StrokeDescription(path, 0, length, more)
    }

    /** Takes the agent's finger off. Android may have done it already and then never answers. */
    private fun lift(last: StrokeDescription, at: Pair<Float, Float>) {
        dispatchGesture(GestureDescription.Builder().addStroke(extend(last, at, at, 1, more = false)).build(), null, null)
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

    private class Target(val label: String, val viewId: String, val app: String, val place: String, val keyboard: Boolean, val inList: Boolean, val field: Boolean)

    /** What the person was asked about. A yes counts only for exactly this. */
    private data class Question(val action: String, val place: String, val label: String, val screen: Int)

    private class Pending(val id: String, val question: Question, val until: Long)

    private var pending: Pending? = null

    private fun permit(session: String, target: Target, action: String, confirmed: String?) {
        val asked = pending
        pending = null
        if (target.field && action == "tap") return // Only moves the focus. Typing has its own check.
        val verdict = Guard.control(target.label, target.viewId)
        if (verdict == Guard.Verdict.REFUSE_PAYMENT) throw Refusal("payment_refused", "Brontes does not pay, buy or subscribe.")
        if (action == "tap" && verdict == Guard.Verdict.ALLOW) return
        val question = Question(action, target.place, target.label, screenHash())
        val now = SystemClock.elapsedRealtime()
        if (asked != null && asked.id == confirmed && asked.question == question && asked.until > now) return
        val next = Pending(UUID.randomUUID().toString(), question, now + CONFIRM_MS)
        control.requireAgent(session)
        pending = next
        throw Refusal(
            "needs_confirmation", "Ask the person before this action.",
            mapOf("label" to target.label, "app" to target.app, "confirmId" to next.id),
        )
    }

    private fun requireOpenScreen(session: String) {
        awaitKnownScreen(session)
        val shown = appWindows()
        if (shown.any { window -> window.root?.packageName?.toString()?.let(::blocked) == true }) throw blockedApp(session)
        // The switches that hold the agent back live there.
        if (front()?.root?.packageName == packageName) throw Refusal("protected_window", "Only the person can use the Brontes app. Open another app.")
        if (shown.any { Guard.purchaseWindow(it.title?.toString().orEmpty()) }) throw Refusal("payment_refused", "A purchase is open. Brontes does not pay, buy or subscribe.")
        if (shown.filter { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }.any(::isProtected)) {
            throw Refusal("protected_window", "This app hides its screen. Brontes respects that.")
        }
    }

    /** While apps change places Android cannot say which one is in front. No guard works then, so nothing else may. */
    private fun awaitKnownScreen(session: String) {
        val end = SystemClock.elapsedRealtime() + SCREEN_MS
        while (true) {
            control.requireAgent(session)
            clearCache() // On a busy phone the cached screen lags behind the real one.
            val apps = windows.filter { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }
            val known = apps.isNotEmpty() && apps.all { it.root?.packageName != null }
            val late = SystemClock.elapsedRealtime() > end
            if (known && (late || front()?.root?.isVisibleToUser == true)) return
            if (late) throw Refusal("protected_window", "Android does not say which app is open. Go home or open another app.")
            SystemClock.sleep(60)
        }
    }

    private fun blockedApp(session: String): Refusal {
        control.release(session)
        return Refusal("blocked_app", "Brontes does not use bank, wallet, password or authenticator apps. The phone was given back.")
    }

    private val protectedWindows = HashMap<Int, Boolean>()

    /** Android refuses to picture a protected window. That refusal is the only public way to learn about it. */
    private fun isProtected(window: AccessibilityWindowInfo): Boolean {
        repeat(3) {
            val error = try {
                capture<ScreenshotResult> { done -> takeScreenshotOfWindow(window.id, mainExecutor, done) }.hardwareBuffer.close()
                0
            } catch (failure: CaptureFailed) {
                failure.code
            } catch (_: TimeoutException) {
                ERROR_TAKE_SCREENSHOT_INTERNAL_ERROR
            }
            when (error) {
                0 -> return false.also { protectedWindows[window.id] = false }
                ERROR_TAKE_SCREENSHOT_SECURE_WINDOW -> return true.also { protectedWindows[window.id] = true }
                ERROR_TAKE_SCREENSHOT_INVALID_WINDOW -> return false
                ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT -> {
                    protectedWindows[window.id]?.let { return it }
                    SystemClock.sleep(SCREENSHOT_INTERVAL_MS)
                }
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
        val names = listOf(field.labeledBy?.text, field.hintText, field.contentDescription, field.viewIdResourceName)
        if (Guard.secretField(field.isPassword, *names.map { it?.toString().orEmpty() }.toTypedArray())) {
            throw Refusal("sensitive_field", "This field takes a password, a code or a card. Only the person can fill it in.")
        }
    }

    private fun targetAt(x: Int, y: Int): Target {
        val window = windows.sortedByDescending { it.layer }.firstOrNull { it.type != AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY && Rect().also(it::getBoundsInScreen).contains(x, y) }
        var node = window?.root
        var control: AccessibilityNodeInfo? = null
        var list = false
        while (node != null) {
            if (node.isClickable || node.isLongClickable || node.isCheckable || node.isEditable) control = node
            if ((node.collectionInfo?.rowCount ?: 0) != 0 || node.collectionItemInfo != null) list = true
            node = (node.childCount - 1 downTo 0).firstNotNullOfOrNull { i -> node?.getChild(i)?.takeIf { it.isVisibleToUser && it.box().contains(x, y) } }
        }
        val app = window?.root?.packageName?.toString().orEmpty()
        return Target(
            label = control?.let(::name).orEmpty(), viewId = control?.viewIdResourceName.orEmpty(), app = label(app),
            place = "$app ${control?.viewIdResourceName} ${control?.box()?.flattenToString()}",
            keyboard = window?.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD, inList = list, field = control?.isEditable == true,
        )
    }

    /** What a person reads on a control: its own words, or those of its plain children. */
    private fun name(node: AccessibilityNodeInfo): String {
        val own = node.contentDescription ?: node.text ?: node.hintText
        if (!own.isNullOrBlank()) return own.toString().trim()
        return (0 until node.childCount).mapNotNull(node::getChild).filter { !it.isClickable }.map(::name).filter { it.isNotEmpty() }.joinToString(" ")
    }

    private fun screenHash(): Int {
        val seen = StringBuilder()
        fun read(node: AccessibilityNodeInfo) {
            if (!node.isVisibleToUser) return
            seen.append(node.viewIdResourceName).append(node.text).append(node.contentDescription).append('\n')
            for (i in 0 until node.childCount) node.getChild(i)?.let(::read)
        }
        front()?.root?.let(::read)
        return seen.toString().hashCode()
    }

    private fun appWindows() = windows.filter { it.type != AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY }

    private fun front() = windows.filter { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }.let { all -> all.firstOrNull { it.isActive } ?: all.maxByOrNull { it.layer } }

    private fun blocked(pkg: String) = pkg != packageName && Guard.blockedApp(pkg, label(pkg))

    private fun label(pkg: String): String =
        runCatching { packageManager.getApplicationLabel(packageManager.getApplicationInfo(pkg, 0)).toString() }.getOrDefault(pkg)

    private class CaptureFailed(val code: Int) : Exception()

    private fun <T : ScreenshotResult> capture(start: (TakeScreenshotCallback) -> Unit): ScreenshotResult {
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
        private const val MAX_NODES = 5_000
        private const val TAP_MS = 60L
        private const val PART_MS = 150L
        private const val SCREEN_MS = 3_000L
        private const val LAUNCH_MS = 6_000L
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
        }

        fun current(): HandsService = ready.getNow(null) ?: throw Refusal("phone_not_ready", "The accessibility service stopped. Take the phone again.")

        fun finish() { ready.getNow(null)?.let { if (it::overlay.isInitialized) it.overlay.remove() } }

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
