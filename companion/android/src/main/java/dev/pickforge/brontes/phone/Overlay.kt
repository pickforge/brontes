package dev.pickforge.brontes.phone

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.RectF
import android.graphics.Typeface
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.Process
import android.text.TextUtils
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.view.WindowManager.LayoutParams
import android.view.animation.PathInterpolator
import android.widget.FrameLayout
import android.widget.TextView
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** The border and the capsule. They exist only while an agent session is open. */
class Overlay(private val service: HandsService, private val control: Control) {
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
    private val capsuleParams = params(service.dp(CAPSULE_WIDTH), service.dp(CAPSULE_HEIGHT)).apply {
        gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
        y = service.dp(CAPSULE_BOTTOM)
    }

    private fun params(width: Int, height: Int) = LayoutParams(
        width, height, LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
        LayoutParams.FLAG_NOT_FOCUSABLE or LayoutParams.FLAG_NOT_TOUCH_MODAL or LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH or
            LayoutParams.FLAG_LAYOUT_IN_SCREEN or LayoutParams.FLAG_LAYOUT_NO_LIMITS,
        PixelFormat.TRANSLUCENT,
    ).apply { layoutInDisplayCutoutMode = LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS }

    /** Calls [visible] once the person can see it. Never, when Android stopped the service in between. */
    fun show(visible: () -> Unit) = onOwnThread {
        capsule.setOnTouchListener { _, event -> outside(event) }
        capsule.action.setOnTouchListener { view, event -> press(view, event) }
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
        for (view in listOf(border, capsule)) runCatching { windows.removeViewImmediate(view) }
        thread.quitSafely()
    }

    fun step(text: String) = onOwnThread { capsule.step = text; draw() }

    /** Moves the capsule off a point the agent is about to touch. Stop stays visible and works all the time. */
    fun makeWay(x: Int, y: Int) {
        val at = IntArray(2).also(capsule::getLocationOnScreen)
        if (x !in at[0]..at[0] + capsule.width || y !in at[1]..at[1] + capsule.height) return
        val done = CountDownLatch(1)
        own.post {
            val side = if (capsuleParams.gravity and Gravity.BOTTOM == Gravity.BOTTOM) Gravity.TOP else Gravity.BOTTOM
            capsuleParams.gravity = side or Gravity.CENTER_HORIZONTAL
            if (!shown) return@post done.countDown()
            windows.updateViewLayout(capsule, capsuleParams)
            // The new place reaches the input dispatcher with the next frame.
            capsule.postOnAnimationDelayed({ done.countDown() }, MOVE_MS)
        }
        done.await(1, TimeUnit.SECONDS)
    }

    /** Our own gestures have no input device. A finger, a mouse or a pen always has one. */
    private fun byPerson(event: MotionEvent) = event.deviceId >= 0

    private fun outside(event: MotionEvent): Boolean {
        if (byPerson(event)) takeOver()
        return true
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
        capsule.show(agent, control.title)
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

    private class CapsuleView(context: Context) : FrameLayout(context) {
        var step = ""
        var stops = false
            private set
        val label = TextView(context).apply {
            setTextColor(context.getColor(R.color.ink))
            textSize = 16f
            typeface = MEDIUM
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            accessibilityLiveRegion = ACCESSIBILITY_LIVE_REGION_POLITE
        }
        val action = TextView(context).apply {
            setTextColor(context.getColor(R.color.on_marble))
            textSize = 16f
            typeface = MEDIUM
            gravity = Gravity.CENTER
            background = context.pill(R.color.marble)
            setPadding(context.dp(18), 0, context.dp(18), 0)
        }
        private val ring = RingView(context)

        init {
            background = context.pill(R.color.ground)
            elevation = context.dp(8).toFloat()
            val edge = context.dp(8)
            addView(ring, LayoutParams(context.dp(22), context.dp(22), Gravity.START or Gravity.CENTER_VERTICAL).apply { marginStart = context.dp(18) })
            addView(label, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT, Gravity.START or Gravity.CENTER_VERTICAL))
            addView(action, LayoutParams(LayoutParams.WRAP_CONTENT, context.dp(48), Gravity.END or Gravity.CENTER_VERTICAL).apply { marginEnd = edge })
        }

        fun show(agent: Boolean, title: String) {
            stops = agent
            ring.visibility = if (agent) VISIBLE else GONE
            action.text = context.getString(if (agent) R.string.stop else R.string.give_back)
            label.text = if (!agent) context.getString(R.string.with_you) else step.ifEmpty { title }
            (label.layoutParams as LayoutParams).apply {
                marginStart = context.dp(if (agent) 50 else 22)
                action.measure(MeasureSpec.UNSPECIFIED, MeasureSpec.UNSPECIFIED)
                marginEnd = action.measuredWidth + context.dp(18)
            }
            label.requestLayout()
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
        const val CAPSULE_WIDTH = 320
        const val CAPSULE_HEIGHT = 64
        const val CAPSULE_BOTTOM = 40
        const val BORDER_WIDTH = 4
        const val PRESS_MS = 190L
        const val STATE_MS = 360L
        const val MOVE_MS = 48L
        const val RING_MS = 1_100L
    }
}

val MEDIUM: Typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
private val FORGE = PathInterpolator(0.28f, 0.76f, 0.24f, 1f)

fun Context.dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

fun Context.pill(color: Int) = android.graphics.drawable.GradientDrawable().apply {
    setColor(getColor(color))
    cornerRadius = dp(32).toFloat()
}

fun View.glide(durationMs: Long, move: android.view.ViewPropertyAnimator.() -> Unit) {
    animate().setInterpolator(FORGE).setDuration(durationMs).apply(move).start()
}
