package dev.pickforge.brontes.phone

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Point
import android.graphics.PointF
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.InsetDrawable
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.util.Size
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowInsets
import android.view.WindowManager
import android.view.WindowManager.LayoutParams
import android.view.animation.PathInterpolator
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.hypot
import kotlin.math.roundToInt

/** The border and the capsule. They exist only while an agent session is open. */
class Overlay(private val service: HandsService, private val control: Control, private val store: Store) {
    private val windows = service.getSystemService(WindowManager::class.java)
    /** Reading the screen can keep the main thread busy. A finger must not wait for that. */
    private val thread = HandlerThread("brontes-overlay", Process.THREAD_PRIORITY_URGENT_DISPLAY).apply { start() }
    private val own = Handler(thread.looper)
    private val border = BorderView(service)
    private val capsule = CapsuleView(service)
    private var shown = false

    private val borderParams = params(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT).apply {
        flags = flags or LayoutParams.FLAG_NOT_TOUCHABLE or LayoutParams.FLAG_KEEP_SCREEN_ON
    }
    private val capsuleParams = params(0, 0).apply { gravity = Gravity.TOP or Gravity.START }
    private var settle: ValueAnimator? = null

    /** When the person last put a finger on the capsule. */
    @Volatile private var heldAt = 0L

    /** The person has a finger on the capsule. */
    @Volatile var held = false
        private set

    private fun params(width: Int, height: Int) = LayoutParams(
        width, height, LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
        LayoutParams.FLAG_NOT_FOCUSABLE or LayoutParams.FLAG_NOT_TOUCH_MODAL or LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH or
            LayoutParams.FLAG_LAYOUT_IN_SCREEN or LayoutParams.FLAG_LAYOUT_NO_LIMITS,
        PixelFormat.TRANSLUCENT,
    ).apply { layoutInDisplayCutoutMode = LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS }

    /** Calls [visible] once the person can see it. Never, when Android stopped the service in between. */
    fun show(visible: () -> Unit) = onOwnThread {
        capsule.setOnTouchListener(::drag)
        capsule.action.setOnTouchListener { view, event -> press(view, event) }
        capsule.begin(control.title)
        moveTo(home())
        try {
            windows.addView(border, borderParams)
            windows.addView(capsule, capsuleParams)
        } catch (_: WindowManager.BadTokenException) {
            return@onOwnThread
        }
        shown = true
        draw()
        border.postOnAnimationDelayed(visible, STATE_MS) // The border has faded in by then.
    }

    fun remove() = onOwnThread {
        shown = false
        held = false
        settle?.cancel()
        own.removeCallbacks(tick)
        for (view in listOf(border, capsule)) runCatching { windows.removeViewImmediate(view) }
        thread.quitSafely()
    }

    /** [at] is when the step began, which this thread may learn a little later. */
    fun step(text: String, at: Long) = onOwnThread {
        if (!shown || !capsule.step(text, at)) return@onOwnThread
        runClock()
    }

    private val tick = object : Runnable {
        override fun run() {
            capsule.showTime()
            own.postDelayed(this, TICK_MS)
        }
    }

    private fun runClock() {
        own.removeCallbacks(tick)
        if (shown && capsule.stops) tick.run()
    }

    // --- Place ---

    private fun size(): Size {
        // Larger text gets a wider capsule, as far as the screen goes.
        val scale = service.resources.configuration.fontScale.coerceAtLeast(1f)
        val width = area().let { minOf((service.dp(CAPSULE_WIDTH) * scale).toInt(), it.right - it.left) }
        capsule.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED))
        return Size(width, capsule.measuredHeight)
    }

    private fun area(): Placement.Area {
        val screen = windows.currentWindowMetrics
        val bars = screen.windowInsets.getInsetsIgnoringVisibility(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
        val margin = service.dp(EDGE_MARGIN)
        return screen.bounds.let {
            Placement.Area(it.left + bars.left + margin, it.top + bars.top + margin, it.right - bars.right - margin, it.bottom - bars.bottom - margin)
        }
    }

    /** Where the person left the capsule, or the middle of the bottom edge. */
    private fun home(): Point {
        val size = size()
        val area = area()
        val left = store.capsule ?: return Point((area.left + area.right - size.width) / 2, area.bottom - size.height)
        return Point(left.x(size.width, area), left.y(size.height, area))
    }

    private fun moveTo(point: Point) {
        val size = size()
        capsuleParams.apply { x = point.x; y = point.y; width = size.width; height = size.height }
        if (shown) windows.updateViewLayout(capsule, capsuleParams)
    }

    /** After the screen turned or a foldable opened. */
    fun place() = onOwnThread {
        if (!shown) return@onOwnThread
        settle?.cancel()
        moveTo(home())
    }

    private fun settleHome() {
        settle?.cancel()
        val from = Point(capsuleParams.x, capsuleParams.y)
        val to = home()
        if (from == to) return
        // Reduced motion sets the animator scale to zero, and this ends at once.
        settle = ValueAnimator.ofFloat(0f, 1f).apply {
            duration = STATE_MS
            interpolator = FORGE
            addUpdateListener {
                val part = it.animatedValue as Float
                moveTo(Point(from.x + ((to.x - from.x) * part).roundToInt(), from.y + ((to.y - from.y) * part).roundToInt()))
            }
            start()
        }
    }

    /**
     * Moves the capsule off a point the agent is about to touch, to the other end of the same side, and
     * back to its place with a later touch. Stop stays visible and works all the time.
     */
    fun makeWay(x: Int, y: Int) {
        val done = CountDownLatch(1)
        val asked = own.post {
            val size = size()
            val covers = { at: Point -> x in at.x..at.x + size.width && y in at.y..at.y + size.height }
            val home = home()
            val area = area()
            val end = if (home.y > (area.top + area.bottom - size.height) / 2) area.top else area.bottom - size.height
            val to = if (covers(home)) Point(home.x, end) else home
            if (!shown || held || (capsuleParams.x == to.x && capsuleParams.y == to.y)) return@post done.countDown()
            settle?.cancel()
            moveTo(to)
            // The new place reaches the input dispatcher with the next frame.
            capsule.postOnAnimationDelayed({ done.countDown() }, MOVE_MS)
        }
        if (asked) done.await(1, TimeUnit.SECONDS)
    }

    /** Whether the gesture that [began] then ended because the person took hold of the capsule, not of the app. */
    fun tookFinger(began: Long): Boolean {
        val end = SystemClock.elapsedRealtime() + FINGER_MS
        do {
            if (control.holder != Control.Holder.AGENT) return false
            if (held || heldAt >= began) return true
            SystemClock.sleep(10)
        } while (SystemClock.elapsedRealtime() < end)
        return false
    }

    // --- Touch ---

    /** Our own gestures have no input device. A finger, a mouse or a pen always has one. */
    private fun byPerson(event: MotionEvent) = event.deviceId >= 0

    private var grabbed = PointF()
    private var start = Point()
    private var dragging = false

    /** A drag moves the capsule and the agent goes on after it. Any other touch takes the phone back. */
    @SuppressLint("ClickableViewAccessibility")
    private fun drag(@Suppress("UNUSED_PARAMETER") view: View, event: MotionEvent): Boolean {
        if (!byPerson(event)) return true
        when (event.actionMasked) {
            MotionEvent.ACTION_OUTSIDE -> takeOver()
            MotionEvent.ACTION_DOWN -> {
                heldAt = SystemClock.elapsedRealtime()
                held = true
                settle?.cancel()
                grabbed = PointF(event.rawX, event.rawY)
                start = Point(capsuleParams.x, capsuleParams.y)
                dragging = false
            }
            MotionEvent.ACTION_MOVE -> {
                val dx = event.rawX - grabbed.x
                val dy = event.rawY - grabbed.y
                if (!dragging && hypot(dx, dy) > ViewConfiguration.get(service).scaledTouchSlop) dragging = true
                if (dragging) moveTo(Point(start.x + dx.toInt(), start.y + dy.toInt()))
            }
            MotionEvent.ACTION_UP -> {
                if (dragging) store.capsule = Placement.nearest(capsuleParams.x, capsuleParams.y, capsuleParams.width, capsuleParams.height, area()) else takeOver()
                letGo()
            }
            MotionEvent.ACTION_CANCEL -> letGo()
        }
        return true
    }

    private fun letGo() {
        settleHome()
        held = false
    }

    private fun takeOver() {
        if (control.holder != Control.Holder.AGENT) return
        control.humanTouched()
    }

    @SuppressLint("ClickableViewAccessibility") // performClick runs on ACTION_UP below.
    private fun press(view: View, event: MotionEvent): Boolean {
        if (!byPerson(event)) return true
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                // The button does what it said when the finger landed.
                view.tag = capsule.stops
                // The agent stops when the finger lands, not when it lifts.
                if (control.holder == Control.Holder.AGENT) control.humanTouched()
                view.glide(PRESS_MS) { scaleX(0.94f).scaleY(0.94f) }
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                view.glide(PRESS_MS) { scaleX(1f).scaleY(1f) }
                val inside = event.x in 0f..view.width.toFloat() && event.y in 0f..view.height.toFloat()
                if (event.actionMasked == MotionEvent.ACTION_UP && inside) {
                    view.performClick()
                    if (view.tag == true) Thread { control.release() }.start() else control.giveBack()
                }
            }
        }
        return true
    }

    fun draw() = onOwnThread {
        if (!shown) return@onOwnThread
        val agent = control.holder == Control.Holder.AGENT
        border.glide(STATE_MS) { alpha(if (agent) 1f else 0f) }
        if (capsule.show(agent)) runClock()
    }

    private fun onOwnThread(run: () -> Unit) { if (Looper.myLooper() == thread.looper) run() else own.post(run) }

    private class BorderView(context: Context) : View(context) {
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeWidth = context.dp(BORDER_WIDTH).toFloat()
            color = context.getColor(R.color.ember)
        }

        init { alpha = 0f }

        override fun onDraw(canvas: Canvas) {
            val half = paint.strokeWidth / 2
            val radius = (rootWindowInsets?.getRoundedCorner(android.view.RoundedCorner.POSITION_TOP_LEFT)?.radius ?: 0).toFloat()
            canvas.drawRoundRect(half, half, width - half, height - half, (radius - half).coerceAtLeast(0f), (radius - half).coerceAtLeast(0f), paint)
        }
    }

    /** What the agent does now with its running time, and below it the step before with the time it took. */
    private class CapsuleView(context: Context) : FrameLayout(context) {
        var stops = false
            private set
        private var step = ""
        private var since = 0L
        private var counts = false // The title of the task is not a step.
        private val label = SwapText(context, 14f, R.color.ink).apply { accessibilityLiveRegion = ACCESSIBILITY_LIVE_REGION_POLITE }
        private val time = SwapText(context, 14f, R.color.ink, digits = true).apply { importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO }
        private val oldLabel = SwapText(context, 12f, R.color.muted)
        private val oldTime = SwapText(context, 12f, R.color.muted, digits = true)
        private val now = row(label, time)
        private val before = row(oldLabel, oldTime)
        private val ring = RingView(context)
        val action = TextView(context).apply {
            setTextColor(context.getColor(R.color.on_marble))
            textSize = 14f
            typeface = MEDIUM
            gravity = Gravity.CENTER
            minWidth = context.dp(MIN_TOUCH)
            // The finger gets the whole height of the capsule, the eye a smaller pill.
            val edge = context.dp(6)
            background = InsetDrawable(context.pill(R.color.marble), edge)
            setPadding(edge + context.dp(14), 0, edge + context.dp(14), 0)
        }

        init {
            background = context.pill(R.color.ground)
            elevation = context.dp(8).toFloat()
            minimumHeight = context.dp(MIN_TOUCH)
            val lines = LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                clipChildren = false
                setPadding(0, context.dp(4), 0, context.dp(4))
                addView(now)
                addView(before)
            }
            val all = LinearLayout(context).apply {
                gravity = Gravity.CENTER_VERTICAL
                clipChildren = false
                clipToPadding = false
                setPadding(context.dp(12), 0, 0, 0)
                addView(ring, LinearLayout.LayoutParams(context.dp(14), context.dp(14)))
                addView(lines, LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f).apply { marginStart = context.dp(8); marginEnd = context.dp(2) })
                addView(action, LinearLayout.LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.MATCH_PARENT))
            }
            addView(all, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT).apply { gravity = Gravity.CENTER_VERTICAL })
        }

        private fun row(text: View, ms: View) = LinearLayout(context).apply {
            clipChildren = false
            addView(text, LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f))
            addView(ms, LinearLayout.LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply { marginStart = context.dp(6) })
        }

        fun begin(title: String) {
            step = title
            since = SystemClock.elapsedRealtime()
            counts = false
        }

        /** False when that step is already running. */
        fun step(text: String, at: Long): Boolean {
            if (text == step) return false
            if (stops) showBefore(if (counts) step else "", if (counts) (at - since).coerceAtLeast(0) else null)
            step = text
            since = at
            counts = true
            if (stops) label.set(text)
            return true
        }

        private fun showBefore(text: String, ms: Long?) {
            oldLabel.set(text)
            oldTime.set(ms?.let(::written).orEmpty())
            // Alone, the first line stands in the middle.
            val y = if (text.isEmpty()) before.measuredHeight / 2f else 0f
            if (isLaidOut) now.glide(STATE_MS) { translationY(y) } else now.translationY = y
        }

        /** Whole tenths of a second, which an eye can follow. A finished step shows every millisecond. */
        fun showTime() = time.set(written((SystemClock.elapsedRealtime() - since).coerceAtLeast(0) / 100 * 100))

        private fun written(ms: Long) = String.format(resources.configuration.locales[0], "%,d ms", ms)

        /** True when the phone changed hands. */
        fun show(agent: Boolean): Boolean {
            if (agent == stops && action.text.isNotEmpty()) return false
            stops = agent
            ring.visibility = if (agent) VISIBLE else GONE
            action.text = context.getString(if (agent) R.string.stop else R.string.give_back)
            if (agent) {
                // The time the person had the phone is not the agent's.
                val thinking = context.getString(R.string.step_thinking)
                val started = counts
                begin(if (started) thinking else step)
                counts = started
            }
            label.set(if (agent) step else context.getString(R.string.with_you))
            time.set("")
            showBefore("", null)
            return true
        }
    }

    private class RingView(context: Context) : View(context) {
        private val track = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeWidth = context.dp(3).toFloat()
            color = context.getColor(R.color.surface2)
        }
        private val lit = Paint(track).apply { color = context.getColor(R.color.marble); strokeCap = Paint.Cap.ROUND }
        private val turn = ValueAnimator.ofFloat(0f, 360f).apply {
            duration = RING_MS
            repeatCount = ValueAnimator.INFINITE
            interpolator = null
            addUpdateListener { rotation = it.animatedValue as Float }
        }

        override fun onDraw(canvas: Canvas) {
            val half = track.strokeWidth / 2
            val box = RectF(half, half, width - half, height - half)
            canvas.drawArc(box, 0f, 360f, false, track)
            canvas.drawArc(box, -90f, 90f, false, lit)
        }

        override fun onVisibilityAggregated(visible: Boolean) {
            super.onVisibilityAggregated(visible)
            // Reduced motion sets the animator scale to zero, and the ring stays still.
            if (visible && ValueAnimator.areAnimatorsEnabled()) turn.start() else turn.cancel()
        }
    }

    private companion object {
        const val CAPSULE_WIDTH = 272
        const val MIN_TOUCH = 48
        const val EDGE_MARGIN = 8
        const val TICK_MS = 200L
        /** Android may report a cancelled gesture a little before the finger that caused it. */
        const val FINGER_MS = 300L
        const val BORDER_WIDTH = 4
        const val PRESS_MS = 190L
        const val STATE_MS = 360L
        const val MOVE_MS = 48L
        const val RING_MS = 1_100L
    }
}

val MEDIUM: Typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
val FORGE = PathInterpolator(0.28f, 0.76f, 0.24f, 1f)

fun Context.dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

fun Context.pill(color: Int) = android.graphics.drawable.GradientDrawable().apply {
    setColor(getColor(color))
    cornerRadius = dp(32).toFloat()
}

fun View.glide(durationMs: Long, move: android.view.ViewPropertyAnimator.() -> Unit) {
    animate().setInterpolator(FORGE).setDuration(durationMs).apply(move).start()
}
