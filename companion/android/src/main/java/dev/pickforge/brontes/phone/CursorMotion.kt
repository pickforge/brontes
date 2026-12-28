package dev.pickforge.brontes.phone

import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.hypot
import kotlin.math.sin
import kotlin.math.sqrt
import kotlin.math.tanh

/**
 * What the cursor does over time, in dp and seconds. The springs, the lean, the shutter and the ring
 * are those of crates/pickforge-cursor (motion.rs and spring.rs), with the glide of an agent added.
 */
class CursorMotion {
    /** A damped spring with an exact step, so motion does not depend on the frame rate. */
    class Spring(var value: Float, private var speed: Float, private val damping: Float) {
        var target = value
        private var velocity = 0f
        val moving get() = value != target || velocity != 0f

        fun to(next: Float, speed: Float = this.speed) {
            target = next
            this.speed = speed
        }

        fun snap(next: Float = target) {
            value = next
            target = next
            velocity = 0f
        }

        fun step(dt: Float) {
            if (!moving) return
            val z = damping.coerceAtMost(1f)
            val x = value - target
            val decay = exp(-z * speed * dt)
            val wd = speed * sqrt(1f - z * z)
            if (wd * dt < 1e-3f) {
                val b = velocity + z * speed * x
                value = target + decay * (x + b * dt)
                velocity = decay * (velocity - z * speed * b * dt)
            } else {
                val s = sin(wd * dt)
                val c = cos(wd * dt)
                val b = (velocity + z * speed * x) / wd
                value = target + decay * (x * c + b * s)
                velocity = decay * (velocity * c - (z * speed * b + wd * x) * s)
            }
            if (kotlin.math.abs(value - target) < EPS && kotlin.math.abs(velocity) < EPS * speed) snap()
        }
    }

    /** A soft, slightly curved way to a point, or a straight one at a steady pace, as a swipe is. */
    class Glide(
        private val fromX: Float, private val fromY: Float, private val toX: Float, private val toY: Float,
        private val start: Double, private val seconds: Double, private val straight: Boolean,
    ) {
        fun done(t: Double) = t >= start + seconds

        fun at(t: Double): Pair<Float, Float> {
            if (done(t)) return toX to toY
            val part = ((t - start) / seconds).toFloat().coerceAtLeast(0f)
            if (straight) return fromX + (toX - fromX) * part to fromY + (toY - fromY) * part
            val p = part * part * (3 - 2 * part)
            val q = 1 - p
            val bendX = (fromX + toX) / 2 - (toY - fromY) * CURVE
            val bendY = (fromY + toY) / 2 + (toX - fromX) * CURVE
            return q * q * fromX + 2 * q * p * bendX + p * p * toX to q * q * fromY + 2 * q * p * bendY + p * p * toY
        }

        companion object {
            /** Longer for a longer way, but never longer than an agent may be made to wait. */
            fun seconds(distance: Float): Double =
                if (distance < 1f) 0.0 else (SHORTEST + distance / PACE).coerceAtMost(LONGEST)

            const val LONGEST = 0.22
            private const val SHORTEST = 0.13
            private const val PACE = 4_000.0
            private const val CURVE = 0.1f
        }
    }

    class Ring(val x: Float, val y: Float, val start: Double)

    /** 0 is the arrow, 1 the I-beam. */
    val beam = Spring(0f, 30f, 1f)
    val lean = Spring(0f, 20f, 0.72f)
    val press = Spring(0f, 42f, 0.62f)
    val heat = Spring(0f, 60f, 1f)
    val shown = Spring(0f, 24f, 1f)
    val rings = ArrayDeque<Ring>()
    var x = 0f
        private set
    var y = 0f
        private set

    /** Animators are off: it places itself, and nothing travels or stretches. */
    var still = false

    private var glide: Glide? = null
    private var now = 0.0

    /** Where it was: time, x and y. */
    private val path = ArrayDeque<Triple<Double, Float, Float>>()

    val arrived get() = glide == null
    val visible get() = shown.value > 0 || shown.target > 0 || rings.isNotEmpty()

    /** Glides to a point. A cursor that is not on screen fades in a little way off and comes from there. */
    fun aim(toX: Float, toY: Float, text: Boolean, t: Double) {
        val hidden = shown.value == 0f
        if (hidden) {
            path.clear()
            x = toX + if (still) 0f else NEAR_X
            y = toY + if (still) 0f else NEAR_Y
        }
        beam.to(if (text) 1f else 0f)
        if (hidden) beam.snap()
        shown.to(1f)
        val seconds = if (still) 0.0 else Glide.seconds(hypot(toX - x, toY - y))
        glide = if (seconds > 0) Glide(x, y, toX, toY, t, seconds, straight = false) else null
        if (glide == null) place(toX, toY, t)
    }

    /** The finger goes down at a point. */
    fun down(atX: Float, atY: Float, t: Double) {
        glide = null
        if (shown.value == 0f) path.clear()
        place(atX, atY, t)
        beam.to(0f)
        shown.to(1f)
        press.to(1f)
        if (!still) heat.to(1f, 60f)
        if (rings.size >= RINGS) rings.removeFirst()
        rings.add(Ring(atX, atY, t))
    }

    /** The finger moves at a steady pace and arrives after [seconds]. */
    fun drag(toX: Float, toY: Float, seconds: Double, t: Double) {
        glide = if (still) null else Glide(x, y, toX, toY, t, seconds, straight = true)
        if (still) place(toX, toY, t)
    }

    /** The finger lifts. A drag still runs to its end, which the frames may not have reached yet. */
    fun up() {
        press.to(0f)
        // Iron heats fast and cools slowly.
        heat.to(0f, 9f)
    }

    fun hide() {
        glide = null
        up()
        shown.to(0f)
    }

    /** Gone at once, with nothing left of where it was. */
    fun reset() {
        hide()
        for (spring in listOf(shown, press, heat, lean)) spring.snap()
        rings.clear()
        path.clear()
    }

    private fun place(atX: Float, atY: Float, t: Double) {
        if (hypot(atX - x, atY - y) > WARP) path.clear()
        // After a pause the trail starts where the pointer rested.
        val last = path.lastOrNull()
        if (last != null && t - last.first > SHUTTER / 2) {
            path.clear()
            path.add(Triple(t - 0.008, last.second, last.third))
        }
        x = atX
        y = atY
        path.add(Triple(t, atX, atY))
        while (t - path.first().first > SHUTTER * 2) path.removeFirst()
    }

    /** Where it was at [t]. */
    fun past(t: Double): Pair<Float, Float> {
        var later = Triple(now, x, y)
        for (i in path.indices.reversed()) {
            val point = path[i]
            if (point.first <= t) {
                val part = if (later.first > point.first) ((t - point.first) / (later.first - point.first)).toFloat() else 1f
                return point.second + (later.second - point.second) * part to point.third + (later.third - point.third) * part
            }
            later = point
        }
        return later.second to later.third
    }

    private fun travel(): Float = past(now - SHUTTER).let { hypot(x - it.first, y - it.second) }

    /** 0 at rest and at everyday speed, 1 for a fast flick. */
    fun trail(): Float {
        if (still) return 0f
        val t = ((travel() - 16) / 130).coerceIn(0f, 1f)
        return t * t * (3 - 2 * t) * shown.value
    }

    /** The tail drags behind the tip. Its direction is (0.6, 0.8). Slow, exact work stays still. */
    private fun tilt(): Float {
        val past = past(now - SHUTTER / 2)
        val vx = (x - past.first) / (SHUTTER / 2).toFloat()
        val vy = (y - past.second) / (SHUTTER / 2).toFloat()
        val tilt = LEAN_MAX * tanh((0.8f * vx - 0.6f * vy) / 2600f)
        return if (still || kotlin.math.abs(tilt) < 0.02f) 0f else tilt
    }

    /** Moves everything to [t]. False when nothing changes until the next event. */
    fun advance(t: Double): Boolean {
        val dt = (t - now).coerceIn(0.0, STEP_MAX).toFloat()
        now = t
        glide?.let {
            val (atX, atY) = it.at(t)
            place(atX, atY, t)
            if (it.done(t)) glide = null
        }
        rings.removeAll { t - it.start >= RING }

        lean.to(tilt())
        var moving = false
        for (spring in listOf(beam, lean, press, heat, shown)) {
            if (still) spring.snap() else spring.step(dt)
            moving = moving || spring.moving
        }
        // The last frame of a trail is one without it, so it runs until the past has caught up.
        val trailing = !still && travel() > 0f
        return moving || trailing || glide != null || rings.isNotEmpty()
    }

    companion object {
        /** The trail covers this much of the past, in seconds. */
        const val SHUTTER = 0.080
        /** How long a click ring lasts, in seconds. */
        const val RING = 0.520
        const val RINGS = 2
        /** One move longer than this is a warp, not a gesture. */
        private const val WARP = 320f
        private const val LEAN_MAX = 0.20f
        /** The longest step after a pause, in seconds. */
        private const val STEP_MAX = 0.034
        private const val EPS = 0.002f
        /** From where it fades in, beside and below the point, as a hand would come. */
        private const val NEAR_X = 40f
        private const val NEAR_Y = 64f
    }
}
