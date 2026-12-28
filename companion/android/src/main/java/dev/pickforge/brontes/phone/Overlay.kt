package dev.pickforge.brontes.phone

import android.animation.Keyframe
import android.animation.ObjectAnimator
import android.animation.PropertyValuesHolder
import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Point
import android.graphics.PointF
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.InsetDrawable
import android.graphics.drawable.LayerDrawable
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.util.Property
import android.util.Size
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowManager
import android.view.WindowManager.LayoutParams
import android.view.animation.PathInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.TextView
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.ceil
import kotlin.math.hypot
import kotlin.math.roundToInt

/** The border, the cursor and the capsule. They exist only while an agent session is open. */
class Overlay(private val service: HandsService, private val control: Control, private val store: Store) {
    private val windows = service.getSystemService(WindowManager::class.java)
    /** Reading the screen can keep the main thread busy. A finger must not wait for that. */
    private val thread = HandlerThread("brontes-overlay", Process.THREAD_PRIORITY_URGENT_DISPLAY).apply { start() }
    private val own = Handler(thread.looper)
    private val border = BorderView(service)
    private val capsule = CapsuleView(service)
    private val cursor = CursorView(service)
    /** The border and the cursor cover the whole screen and take no touch, so one window holds both. */
    private val glass = FrameLayout(service).apply {
        addView(border)
        addView(cursor)
    }
    private var shown = false

    /** Open until the cursor reaches the point the agent is about to touch. */
    @Volatile private var landed = CountDownLatch(0)

    /** The lock screen follows, and the cursor must not lie on it. */
    private val screenOff = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = cursor.reset()
    }

    private val borderParams = params(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT).apply {
        flags = flags or LayoutParams.FLAG_NOT_TOUCHABLE or LayoutParams.FLAG_KEEP_SCREEN_ON
    }
    private val capsuleParams = params(0, 0).apply { gravity = Gravity.TOP or Gravity.START }
    private var settle: ValueAnimator? = null
    private var goal = Rect()

    /** What the person may want to tap, and where the agent last put its finger. The capsule leaves both free. */
    private var controls = emptyList<Placement.Area>()
    private var touch: Placement.Area? = null

    /** When the person last put a finger on the capsule. */
    @Volatile private var heldAt = 0L

    /** A finger is on the button. Until it lifts, the button stays where it is and says what it said. */
    private var pressed = false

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
        moveTo(rest())
        try {
            windows.addView(glass, borderParams)
            windows.addView(capsule, capsuleParams)
        } catch (_: WindowManager.BadTokenException) {
            return@onOwnThread
        }
        shown = true
        service.registerReceiver(screenOff, IntentFilter(Intent.ACTION_SCREEN_OFF), null, own)
        draw()
        border.postOnAnimationDelayed(visible, STATE_MS) // The border has faded in by then.
    }

    fun remove() = onOwnThread {
        // Android drops it by itself when it destroys the service first, and then this throws.
        if (shown) runCatching { service.unregisterReceiver(screenOff) }
        shown = false
        held = false
        settle?.cancel()
        own.removeCallbacks(tick)
        landed.countDown()
        for (view in listOf(glass, capsule)) runCatching { windows.removeViewImmediate(view) }
        thread.quitSafely()
    }

    /** [at] is when the step began, which this thread may learn a little later. */
    fun step(text: String, at: Long, yours: Boolean = false) = onOwnThread {
        if (!shown || !capsule.step(text, at, yours)) return@onOwnThread
        glow()
        runClock()
        fitWords()
    }

    /** A look at the screen. It does not hide that the person has to act. */
    fun look(text: String, at: Long) = onOwnThread { if (!capsule.yours) step(text, at) }

    /** The agent goes on, although its next step is not known yet. */
    fun endTurn(text: String, at: Long) = onOwnThread { if (capsule.yours) step(text, at) }

    private val tick = object : Runnable {
        override fun run() {
            capsule.showTime()
            fitWords()
            own.postDelayed(this, TICK_MS)
        }
    }

    private fun runClock() {
        own.removeCallbacks(tick)
        if (shown && capsule.stops && !capsule.yours) tick.run()
    }

    // --- Place ---

    private fun widest(area: Placement.Area): Int {
        val scale = service.resources.configuration.fontScale.coerceAtLeast(1f)
        return minOf((service.dp(CAPSULE_WIDTH) * scale).toInt(), area.right - area.left)
    }

    /** As wide as its words. Larger text gets a wider capsule, as far as the screen goes. */
    private fun size(): Size {
        val widest = widest(area())
        val any = View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED)
        capsule.measure(View.MeasureSpec.makeMeasureSpec(widest, View.MeasureSpec.AT_MOST), any)
        return Size(capsule.measuredWidth, capsule.measuredHeight)
    }

    /** After the words changed. A finger on the capsule keeps it as it is. */
    private fun fitWords() {
        val width = if (settle?.isRunning == true) goal.width() else capsuleParams.width
        if (!held && !pressed && size().width != width) settleDown()
    }

    private fun area(): Placement.Area {
        val screen = windows.currentWindowMetrics
        val bars = screen.windowInsets.getInsetsIgnoringVisibility(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
        val margin = service.dp(EDGE_MARGIN)
        return screen.bounds.let {
            Placement.Area(it.left + bars.left + margin, it.top + bars.top + margin, it.right - bars.right - margin, it.bottom - bars.bottom - margin)
        }
    }

    /**
     * Where the person left the capsule, or the middle of the bottom edge. Its button stays in place
     * when the words get longer or shorter, because a finger may already be on its way there.
     */
    private fun home(size: Size, area: Placement.Area): Point {
        val left = store.capsule
        if (left == null) {
            // Even the longest words fit between the edge of the screen and here.
            val end = maxOf((area.left + area.right + service.dp(USUAL_WIDTH)) / 2, area.left + widest(area))
            return Point(end - size.width, area.bottom - size.height)
        }
        return Point(left.x(size.width, area), left.y(size.height, area))
    }

    /** Its home, or the nearest place where it is in nobody's way. */
    private fun rest(): Rect {
        capsule.buttonFirst(store.capsule?.right == false)
        val size = size()
        val area = area()
        val home = home(size, area)
        val (x, y) = Placement.clear(home.x to home.y, size.width, size.height, area, controls, touch)
        return Rect(x, y, x + size.width, y + size.height)
    }

    /** The controls on the screen now. */
    fun keepClear(boxes: List<Rect>) = onOwnThread {
        if (!shown) return@onOwnThread
        val margin = service.dp(EDGE_MARGIN)
        // A video or a map that fills the screen is no button. The person can touch it beside the capsule.
        val tallest = SURFACE * size().height
        val screen = area().run { Rect(left, top, right, bottom) }
        controls = boxes.filter { Rect.intersects(it, screen) && it.height() <= tallest }
            .map { Placement.Area(it.left - margin, it.top - margin, it.right + margin, it.bottom + margin) }
        if (!held && !pressed) settleDown()
    }

    private fun frame() = capsuleParams.run { Rect(x, y, x + width, y + height) }

    private fun moveTo(frame: Rect) {
        capsuleParams.apply { x = frame.left; y = frame.top; width = frame.width(); height = frame.height() }
        if (shown) windows.updateViewLayout(capsule, capsuleParams)
    }

    /** After the screen turned or a foldable opened. */
    fun place() = onOwnThread {
        if (!shown) return@onOwnThread
        cursor.reset() // Its point belongs to the old shape of the screen.
        settle?.cancel()
        // They belong to the old shape of the screen.
        controls = emptyList()
        touch = null
        moveTo(rest())
    }

    private fun settleDown() {
        val to = rest()
        if (settle?.isRunning == true && goal == to) return
        settle?.cancel()
        val from = frame()
        if (from == to) return
        goal = to
        // Reduced motion sets the animator scale to zero, and this ends at once.
        settle = ValueAnimator.ofFloat(0f, 1f).apply {
            duration = STATE_MS
            interpolator = FORGE
            addUpdateListener {
                val part = it.animatedValue as Float
                val between = { a: Int, b: Int -> a + ((b - a) * part).roundToInt() }
                moveTo(Rect(between(from.left, to.left), between(from.top, to.top), between(from.right, to.right), between(from.bottom, to.bottom)))
            }
            start()
        }
    }

    /**
     * Moves the capsule off a point the agent is about to touch, and back to its place with a later
     * touch. Stop stays visible and works all the time.
     */
    fun makeWay(x: Int, y: Int) {
        val done = CountDownLatch(1)
        val asked = own.post {
            if (!shown || held || pressed) return@post done.countDown()
            val margin = service.dp(EDGE_MARGIN)
            touch = Placement.Area(x - margin, y - margin, x + margin, y + margin)
            val to = rest()
            settle?.cancel()
            if (frame() == to) return@post done.countDown()
            moveTo(to)
            // The new place reaches the input dispatcher with the next frame.
            capsule.postOnAnimationDelayed({ done.countDown() }, MOVE_MS)
        }
        if (asked) done.await(1, TimeUnit.SECONDS)
    }

    // --- Cursor ---

    /** The cursor starts toward a point as soon as the agent knows it, while the checks still run. */
    fun point(x: Int, y: Int, text: Boolean = false) {
        val done = CountDownLatch(1)
        landed = done
        if (!own.post { if (shown && control.holder == Control.Holder.AGENT) cursor.aim(x, y, text, done) else done.countDown() }) done.countDown()
    }

    /** Waits a moment for the cursor to be there. With reduced motion it already is. */
    fun awaitCursor() {
        if (ValueAnimator.areAnimatorsEnabled()) landed.await(ARRIVE_MS, TimeUnit.MILLISECONDS)
    }

    fun fingerDown(x: Int, y: Int) {
        own.post { if (shown && control.holder == Control.Holder.AGENT) cursor.down(x, y) }
    }

    fun fingerMove(x: Float, y: Float, ms: Long) {
        own.post { if (shown && control.holder == Control.Holder.AGENT) cursor.drag(x, y, ms) }
    }

    fun fingerUp() {
        own.post { cursor.up() }
    }

    /** A picture of the screen must not show the cursor. Waits only when it is there. */
    fun <T> unseen(picture: () -> T): T {
        val gone = CountDownLatch(1)
        val asked = own.post {
            if (!shown || !cursor.conceal(gone::countDown)) gone.countDown()
        }
        if (asked) gone.await(PICTURE_S, TimeUnit.SECONDS)
        try {
            return picture()
        } finally {
            own.post { cursor.reveal() }
        }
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
                if (dragging) moveTo(frame().apply { offsetTo(start.x + dx.toInt(), start.y + dy.toInt()) })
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
        settleDown()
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
                pressed = true
                settle?.cancel()
                // The agent stops when the finger lands, not when it lifts.
                if (control.holder == Control.Holder.AGENT) control.humanTouched()
                view.glide(PRESS_MS) { scaleX(0.94f).scaleY(0.94f) }
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                view.glide(PRESS_MS) { scaleX(1f).scaleY(1f) }
                pressed = false
                val inside = event.x in 0f..view.width.toFloat() && event.y in 0f..view.height.toFloat()
                if (event.actionMasked != MotionEvent.ACTION_UP || !inside) {
                    draw()
                    settleDown()
                } else {
                    view.performClick()
                    if (view.tag == true) Thread { control.release() }.start() else control.giveBack()
                }
            }
        }
        return true
    }

    fun draw() = onOwnThread {
        if (control.holder != Control.Holder.AGENT) cursor.dismiss()
        if (!shown || pressed) return@onOwnThread
        val changed = capsule.show(control.holder == Control.Holder.AGENT)
        glow()
        if (!changed) return@onOwnThread
        runClock()
        fitWords()
    }

    /** The border is lit while the agent has the phone, and beats while it waits for the person. */
    private fun glow() {
        border.beats = capsule.yours
        if (!border.beats) border.glide(STATE_MS) { alpha(if (capsule.stops) 1f else 0f) }
    }

    private fun onOwnThread(run: () -> Unit) { if (Looper.myLooper() == thread.looper) run() else own.post(run) }

    private class BorderView(context: Context) : View(context) {
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeWidth = context.dp(BORDER_WIDTH).toFloat()
            color = context.getColor(R.color.ember)
        }

        private val beat = ObjectAnimator.ofFloat(this, ALPHA, 1f, 0.3f).apply {
            duration = BEAT_MS / 2
            repeatCount = ValueAnimator.INFINITE
            repeatMode = ValueAnimator.REVERSE
        }
        private var seen = false
        var beats = false
            set(value) {
                field = value
                pulse()
            }

        init { alpha = 0f }

        private fun pulse() {
            // Reduced motion sets the animator scale to zero, and the border stays lit.
            if (!beats || !seen || !ValueAnimator.areAnimatorsEnabled()) {
                beat.cancel()
                if (beats) alpha = 1f
            } else if (!beat.isStarted) {
                animate().cancel()
                beat.start()
            }
        }

        override fun onVisibilityAggregated(visible: Boolean) {
            super.onVisibilityAggregated(visible)
            seen = visible
            pulse()
        }

        override fun onDraw(canvas: Canvas) {
            val half = paint.strokeWidth / 2
            val radius = (rootWindowInsets?.getRoundedCorner(android.view.RoundedCorner.POSITION_TOP_LEFT)?.radius ?: 0).toFloat()
            canvas.drawRoundRect(half, half, width - half, height - half, (radius - half).coerceAtLeast(0f), (radius - half).coerceAtLeast(0f), paint)
        }
    }

    /** What the agent does now with its running time, or that the person has to do something. */
    private class CapsuleView(context: Context) : ViewGroup(context) {
        var stops = false
            private set
        /** The agent waits until the person does something on the screen. */
        var yours = false
            private set
        private val shape = context.pill(R.color.ground)
        private var tint = context.getColor(R.color.ground)
        private var dye: ValueAnimator? = null
        private var step = ""
        private var since = 0L
        private var working = false // Until the first step it shows the title of the task.
        private val ring = RingView(context)
        private val hand = HandView(context)
        private val label = SwapText(context, 14f, R.color.ink).apply { accessibilityLiveRegion = ACCESSIBILITY_LIVE_REGION_POLITE }
        /** A screen reader would never stop reading a clock. */
        private val time = TextView(context).apply {
            setTextColor(context.getColor(R.color.muted))
            textSize = 14f
            typeface = MEDIUM
            fontFeatureSettings = "tnum"
            includeFontPadding = false
            maxLines = 1
            // Room for the longest time under a minute, so the capsule keeps its width while it runs.
            minWidth = ceil(paint.measureText(written(100))).toInt()
            importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
        }
        val action = TextView(context).apply {
            setTextColor(context.getColor(R.color.on_marble))
            textSize = 14f
            typeface = MEDIUM
            gravity = Gravity.CENTER
            minWidth = context.dp(MIN_TOUCH)
            minHeight = context.dp(MIN_TOUCH)
        }

        init {
            // The finger gets the whole height, the eye a slimmer pill.
            background = InsetDrawable(shape, 0, context.dp(SLIM), 0, context.dp(SLIM))
            elevation = context.dp(8).toFloat()
            clipChildren = false
            for (view in listOf(ring, hand, label, time, action)) addView(view)
        }

        private var buttonOnLeft = false

        /** The button stands at the edge of the screen that holds the capsule. */
        fun buttonFirst(left: Boolean) {
            if (left == buttonOnLeft) return
            buttonOnLeft = left
            if (stops) offerStop()
            requestLayout()
            if (!isLaidOut) return
            for (view in listOf(ring, hand, label, time, action)) {
                view.alpha = 0f
                view.glide(STATE_MS) { alpha(1f) }
            }
        }

        private fun shownParts() = listOf(ring, hand, label, time).filter { it.visibility != GONE }

        override fun onMeasure(widthSpec: Int, heightSpec: Int) {
            val any = MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED)
            val dot = MeasureSpec.makeMeasureSpec(context.dp(14), MeasureSpec.EXACTLY)
            ring.measure(dot, dot)
            val palm = MeasureSpec.makeMeasureSpec(context.dp(18), MeasureSpec.EXACTLY)
            hand.measure(palm, palm)
            time.measure(any, any)
            action.measure(any, any)
            val gap = context.dp(GAP)
            val rest = context.dp(EDGE) + action.measuredWidth + shownParts().sumOf { if (it === label) gap else it.measuredWidth + gap } - gap
            // While the capsule grows or shrinks to new words, those words already have their full width.
            val widest = if (MeasureSpec.getMode(widthSpec) == MeasureSpec.AT_MOST) MeasureSpec.getSize(widthSpec) else limit
            limit = widest
            label.measure(MeasureSpec.makeMeasureSpec(maxOf(0, widest - rest), MeasureSpec.AT_MOST), any)
            setMeasuredDimension(resolveSize(rest + label.measuredWidth, widthSpec), action.measuredHeight)
        }

        private var limit = 0

        override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
            fun put(view: View, x: Int) {
                val y = (height - view.measuredHeight) / 2
                view.layout(x, y, x + view.measuredWidth, y + view.measuredHeight)
            }
            val gap = context.dp(GAP)
            val parts = shownParts().let { if (layoutDirection == LAYOUT_DIRECTION_RTL) it.reversed() else it }
            // The words keep their distance to the button, but their start never leaves a capsule that still grows.
            var x = if (buttonOnLeft) action.measuredWidth else maxOf(context.dp(EDGE), width - action.measuredWidth - parts.sumOf { it.measuredWidth + gap } + gap)
            for (view in parts) {
                put(view, x)
                x += view.measuredWidth + gap
            }
            put(action, if (buttonOnLeft) 0 else width - action.measuredWidth)
        }

        fun begin(title: String) {
            step = title
            since = SystemClock.elapsedRealtime()
            yours = false
        }

        /** False when that step is already running. */
        fun step(text: String, at: Long, turn: Boolean): Boolean {
            if (text == step && turn == yours) return false
            step = text
            since = at
            working = true
            if (!stops) return true
            yours = turn
            dress(text)
            return true
        }

        fun showTime() {
            val now = written((SystemClock.elapsedRealtime() - since).coerceAtLeast(0))
            if (now != time.text.toString()) time.text = now
        }

        /** Tenths of a second in ms at first, then whole seconds. An eye can follow both. */
        private fun written(ms: Long): String {
            val locale = resources.configuration.locales[0]
            val seconds = ms / 1_000
            return when {
                seconds == 0L -> String.format(locale, "%dms", ms / 100 * 100)
                seconds < 60 -> String.format(locale, "%ds", seconds)
                else -> String.format(locale, "%dm %02ds", seconds / 60, seconds % 60)
            }
        }

        /** The colours and parts for who has to act now. */
        private fun dress(text: String) {
            label.set(text, context.getColor(if (yours) R.color.on_marble else R.color.ink))
            hand.visibility = if (stops && yours) VISIBLE else GONE
            ring.visibility = if (stops && !yours) VISIBLE else GONE
            time.visibility = ring.visibility
            val next = context.getColor(if (yours) R.color.ember else R.color.ground)
            if (next == tint) return
            for (view in listOf(hand, ring, time)) {
                view.alpha = 0f
                view.glide(STATE_MS) { alpha(1f) }
            }
            dye?.cancel()
            dye = ValueAnimator.ofArgb(tint, next).apply {
                duration = STATE_MS
                interpolator = FORGE
                addUpdateListener { shape.setColor(it.animatedValue as Int) }
                start()
            }
            tint = next
        }

        /** True when the phone changed hands. */
        fun show(agent: Boolean): Boolean {
            if (agent == stops && action.contentDescription != null) return false
            stops = agent
            if (agent) offerStop() else offerGiveBack()
            // The time the person had the phone is not the agent's.
            if (agent) begin(if (working) context.getString(R.string.step_thinking) else step) else yours = false
            dress(if (agent) step else context.getString(R.string.with_you))
            return true
        }

        private fun offerStop() {
            action.text = ""
            action.contentDescription = context.getString(R.string.stop)
            action.background = stopIcon()
            action.setPadding(0, 0, 0, 0)
        }

        private fun offerGiveBack() {
            action.text = context.getString(R.string.give_back)
            action.contentDescription = action.text
            action.background = button(context.dp(ROOM))
            val side = context.dp(ROOM + 12)
            action.setPadding(side, 0, side, 0)
        }

        /** [inner] is the room between the pill and the words. */
        private fun button(inner: Int): Drawable = inset(context.pill(R.color.marble), inner, context.dp(ROOM), context.dp(SLIM + ROOM))

        private fun inset(shape: Drawable, inner: Int, outer: Int, top: Int) =
            if (buttonOnLeft) InsetDrawable(shape, outer, top, inner, top) else InsetDrawable(shape, inner, top, outer, top)

        /** A square in a circle at the end of the room that a finger needs. */
        private fun stopIcon(): Drawable {
            val circle = context.dp(MIN_TOUCH - 2 * (SLIM + ROOM))
            val inner = context.dp(MIN_TOUCH) - circle - context.dp(ROOM)
            val square = GradientDrawable().apply { setColor(context.getColor(R.color.on_marble)); cornerRadius = context.dp(2).toFloat() }
            val edge = (circle - context.dp(SQUARE)) / 2
            return LayerDrawable(arrayOf(button(inner), inset(square, inner + edge, context.dp(ROOM) + edge, context.dp(SLIM + ROOM) + edge)))
                .apply { paddingMode = LayerDrawable.PADDING_MODE_STACK } // The circle must not push the square out.
        }

        private companion object {
            const val EDGE = 12
            const val GAP = 8
            /** Around the button inside the pill, and between the pill and the end of the touch area. */
            const val ROOM = 6
            const val SLIM = 4
            const val SQUARE = 10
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

    /** A hand that taps: the person has to do something. */
    private class HandView(context: Context) : ImageView(context) {
        private val tap = ObjectAnimator.ofPropertyValuesHolder(this, press(SCALE_X), press(SCALE_Y)).apply {
            duration = BEAT_MS
            repeatCount = ValueAnimator.INFINITE
        }

        init {
            setImageResource(R.drawable.tap)
            visibility = GONE
        }

        private fun press(side: Property<View, Float>) =
            PropertyValuesHolder.ofKeyframe(side, Keyframe.ofFloat(0f, 1f), Keyframe.ofFloat(0.25f, 0.82f), Keyframe.ofFloat(0.55f, 1f), Keyframe.ofFloat(1f, 1f))

        override fun onVisibilityAggregated(visible: Boolean) {
            super.onVisibilityAggregated(visible)
            // Reduced motion sets the animator scale to zero, and the hand stays still.
            if (visible && ValueAnimator.areAnimatorsEnabled()) tap.start() else tap.cancel()
        }
    }

    private companion object {
        const val CAPSULE_WIDTH = 256
        const val USUAL_WIDTH = 200
        const val MIN_TOUCH = 48
        const val EDGE_MARGIN = 8
        const val SURFACE = 3
        const val TICK_MS = 100L
        /** Android may report a cancelled gesture a little before the finger that caused it. */
        const val FINGER_MS = 300L
        const val BORDER_WIDTH = 4
        const val PRESS_MS = 190L
        const val STATE_MS = 360L
        const val MOVE_MS = 48L
        /** The longest an agent waits for the cursor before it touches. */
        const val ARRIVE_MS = 220L
        /** A busy phone can be late with the frame that takes the cursor off a picture. */
        const val PICTURE_S = 2L
        const val RING_MS = 1_100L
        const val BEAT_MS = 1_800L
    }
}

val MEDIUM: Typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
val FORGE = PathInterpolator(0.28f, 0.76f, 0.24f, 1f)

fun Context.dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

fun Context.pill(color: Int) = GradientDrawable().apply {
    setColor(getColor(color))
    cornerRadius = dp(32).toFloat()
}

fun View.glide(durationMs: Long, move: android.view.ViewPropertyAnimator.() -> Unit) {
    animate().setInterpolator(FORGE).setDuration(durationMs).apply(move).start()
}
