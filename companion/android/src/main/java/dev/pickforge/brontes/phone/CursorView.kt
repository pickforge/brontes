package dev.pickforge.brontes.phone

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RuntimeShader
import android.os.SystemClock
import android.view.SurfaceControl
import android.view.View
import java.util.concurrent.CountDownLatch
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

/**
 * The agent's cursor: dark core, marble rim. It draws over the whole screen and takes no touch.
 * Frames run only while something moves. Call it on the overlay thread.
 */
class CursorView(context: Context) : View(context) {
    private val motion = CursorMotion()
    private val density = resources.displayMetrics.density
    private val shader = RuntimeShader(SHADER).apply {
        setColorUniform("obsidian", context.getColor(R.color.brand_black))
        setColorUniform("ground", context.getColor(R.color.ground))
        setColorUniform("marble", context.getColor(R.color.marble))
        setColorUniform("sand", context.getColor(R.color.muted))
        setColorUniform("ink", context.getColor(R.color.ink))
        setColorUniform("ember", context.getColor(R.color.ember))
    }
    private val paint = Paint().also { it.shader = shader }
    private val corner = IntArray(2)
    private val points = FloatArray(2 * (TRAIL_PARTS + 1))
    private val rings = FloatArray(3 * CursorMotion.RINGS)
    private var concealed = false
    private var landed: CountDownLatch? = null
    private val fade = Runnable {
        motion.hide()
        invalidate()
    }

    init { importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO }

    /** Glides to a point of the screen, in pixels. [done] counts down when it is there. */
    fun aim(x: Int, y: Int, text: Boolean, done: CountDownLatch) {
        landed?.countDown()
        landed = done
        motion.still = !ValueAnimator.areAnimatorsEnabled()
        motion.aim(x / density, y / density, text, now())
        if (motion.arrived) land()
        stir()
    }

    fun down(x: Int, y: Int) {
        motion.still = !ValueAnimator.areAnimatorsEnabled()
        motion.down(x / density, y / density, now())
        land()
        stir()
        removeCallbacks(fade) // A finger that is down does not fade.
    }

    fun drag(x: Float, y: Float, ms: Long) {
        motion.drag(x / density, y / density, ms / 1_000.0, now())
        invalidate()
    }

    fun up() {
        motion.up()
        stir()
    }

    /** Fades out now. */
    fun dismiss() {
        land()
        if (!motion.visible) return
        removeCallbacks(fade)
        fade.run()
    }

    /** Gone at once: the screen turned off or changed its shape. */
    fun reset() {
        land()
        removeCallbacks(fade)
        motion.reset()
        invalidate()
    }

    /**
     * Leaves the screen for a picture. False when there is nothing to take away. Else [gone] runs, on
     * any thread, once the screen shows the frame without it, which can be later than the draw.
     */
    fun conceal(gone: () -> Unit): Boolean {
        concealed = true
        if (!motion.visible) return false
        val shot = SurfaceControl.Transaction().addTransactionCommittedListener(Runnable::run) { gone() }
        if (rootSurfaceControl?.applyTransactionOnDraw(shot) != true) return false
        invalidate()
        return true
    }

    fun reveal() {
        concealed = false
        if (motion.visible) invalidate()
    }

    private fun now() = SystemClock.uptimeMillis() / 1_000.0

    private fun land() {
        landed?.countDown()
        landed = null
    }

    private fun stir() {
        removeCallbacks(fade)
        postDelayed(fade, IDLE_MS)
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        val t = now()
        val moving = motion.advance(t)
        if (motion.arrived) land()
        if (moving) postInvalidateOnAnimation()
        if (concealed || !motion.visible || !canvas.isHardwareAccelerated) return

        getLocationOnScreen(corner)
        val scale = density * SIZE
        val tipX = motion.x * density - corner[0]
        val tipY = motion.y * density - corner[1]
        val shown = motion.shown.value.coerceIn(0f, 1f)
        val press = motion.press.value
        val beam = motion.beam.value.coerceIn(0f, 1f)
        val unit = scale * (1 - 0.13f * press) * (0.72f + 0.28f * shown)
        val lean = motion.lean.value * (1 - beam)
        val strength = motion.trail()

        // The box that holds the kite with its shadow and blur, then the trail and the rings.
        var left = tipX - REACH * scale
        var top = tipY - REACH * scale
        var right = tipX + REACH * scale
        var bottom = tipY + REACH * scale
        fun cover(x: Float, y: Float) {
            left = min(left, x - REACH * scale)
            top = min(top, y - REACH * scale)
            right = max(right, x + REACH * scale)
            bottom = max(bottom, y + REACH * scale)
        }
        if (strength > 0) {
            for (i in 0..TRAIL_PARTS) {
                val past = motion.past(t - CursorMotion.SHUTTER * i / TRAIL_PARTS)
                // The beam leaves the middle of the kite, or the middle of the I-beam.
                points[2 * i] = tipX + 7 * (1 - beam) * unit + (past.first - motion.x) * density
                points[2 * i + 1] = tipY + 8 * (1 - beam) * unit + (past.second - motion.y) * density
                cover(points[2 * i], points[2 * i + 1])
            }
        }
        for (i in 0 until CursorMotion.RINGS) {
            val ring = motion.rings.getOrNull(i)
            rings[3 * i] = (ring?.x ?: 0f) * density - corner[0]
            rings[3 * i + 1] = (ring?.y ?: 0f) * density - corner[1]
            rings[3 * i + 2] = if (ring == null) -1f else ((t - ring.start) / CursorMotion.RING).toFloat().coerceIn(0f, 1f)
            if (ring != null) cover(rings[3 * i], rings[3 * i + 1])
        }

        shader.setFloatUniform("hot", tipX, tipY)
        shader.setFloatUniform("scale", scale)
        shader.setFloatUniform("unit", unit)
        shader.setFloatUniform("lean", sin(lean), cos(lean))
        shader.setFloatUniform("beam", beam)
        shader.setFloatUniform("shown", shown)
        shader.setFloatUniform("press", press.coerceIn(0f, 1.2f))
        shader.setFloatUniform("heat", motion.heat.value.coerceIn(0f, 1f))
        shader.setFloatUniform("trail", strength)
        shader.setFloatUniform("points", points)
        shader.setFloatUniform("rings", rings)
        shader.setFloatUniform("still", if (motion.still) 1f else 0f)
        canvas.drawRect(left, top, right, bottom, paint)
    }

    private companion object {
        /** A desktop cursor is too small to see on a phone. */
        const val SIZE = 1.5f
        const val IDLE_MS = 2_500L
        const val TRAIL_PARTS = 10
        const val REACH = 44

        /** paint.rs of crates/pickforge-cursor for one screen pixel, with the arrow and the I-beam. */
        const val SHADER = """
            uniform float2 hot;
            uniform float scale;
            uniform float unit;
            uniform float2 lean;
            uniform float beam;
            uniform float shown;
            uniform float press;
            uniform float heat;
            uniform float trail;
            uniform float2 points[11];
            uniform float3 rings[2];
            uniform float still;
            layout(color) uniform half4 obsidian;
            layout(color) uniform half4 ground;
            layout(color) uniform half4 marble;
            layout(color) uniform half4 sand;
            layout(color) uniform half4 ink;
            layout(color) uniform half4 ember;

            const float RIM = 2.2;

            float segment(float2 p, float2 a, float2 b) {
                float2 e = b - a;
                float2 w = p - a;
                return length(w - e * clamp(dot(w, e) / dot(e, e), 0.0, 1.0));
            }

            float crosses(float2 p, float2 a, float2 b) {
                if ((a.y > p.y) == (b.y > p.y)) return 0.0;
                return p.x - a.x < (p.y - a.y) * (b.x - a.x) / (b.y - a.y) ? 1.0 : 0.0;
            }

            float kite(float2 p) {
                float2 a = float2(2.0, 2.0);
                float2 b = float2(17.0, 10.0);
                float2 c = float2(9.0, 12.0);
                float2 d = float2(5.0, 18.0);
                float far = min(min(segment(p, d, a), segment(p, a, b)), min(segment(p, b, c), segment(p, c, d)));
                float inside = mod(crosses(p, d, a) + crosses(p, a, b) + crosses(p, b, c) + crosses(p, c, d), 2.0);
                return (inside > 0.5 ? -far : far) - 3.0;
            }

            float ibeam(float2 p) {
                float2 q = abs(p);
                return min(segment(q, float2(0.0), float2(0.0, 8.0)), segment(q, float2(0.0, 8.0), float2(2.6, 8.0))) - 0.8 - RIM;
            }

            float body(float2 p) { return mix(kite(p), ibeam(p), beam); }

            /* From screen offsets to shape units. */
            float2 posed(float2 d) { return float2(d.x * lean.y + d.y * lean.x, d.y * lean.y - d.x * lean.x) / unit; }

            float cover(float d, float soft) {
                float t = clamp(0.5 - d / (1.0 + soft), 0.0, 1.0);
                return soft < 0.05 ? t : t * t * (3.0 - 2.0 * t);
            }

            half4 over(half4 pixel, half3 color, float alpha) { return half4(color, 1.0) * alpha + pixel * (1.0 - alpha); }

            half3 tone(half4 base, half3 light, half3 dark, float lit, float amount) {
                return lit > 0.0 ? mix(base.rgb, light, lit * amount) : mix(base.rgb, dark, -lit * amount);
            }

            half4 ringed(half4 pixel, float2 xy, float3 ring) {
                float t = ring.z;
                if (t < 0.0) return pixel;
                float grown = still > 0.5 ? 0.45 : 1.0 - pow(1.0 - t, 3.0);
                float radius = (3.0 + 20.0 * grown) * scale;
                float blur = (0.6 + (still > 0.5 ? 2.0 : 7.0 * t * t)) * scale;
                float far = length(xy - ring.xy);
                float edge = abs(far - radius) - scale;
                float tint = 0.14 * max(1.0 - far / radius, 0.0);
                /* The glow spreads outward only, so the touched point stays visible. */
                float halo = far < radius - scale ? 0.0 : 0.42 * pow(max(1.0 - max(edge, 0.0) / (7.0 * scale + blur), 0.0), 2.0);
                float alpha = 1.0 - (1.0 - tint) * (1.0 - halo) * (1.0 - cover(edge, blur));
                return over(pixel, ember.rgb, alpha * pow(1.0 - t, 1.4));
            }

            /* One soft beam along the path, dark and marble, so it shows on any screen. */
            half4 trailed(half4 pixel, float2 xy) {
                float wide = 8.5 * unit;
                float dark = 0.0;
                float light = 0.0;
                for (int i = 0; i < 10; i++) {
                    float2 a = points[i];
                    float2 e = points[i + 1] - a;
                    float len = dot(e, e);
                    float t = len < 0.000001 ? 0.0 : clamp(dot(xy - a, e) / len, 0.0, 1.0);
                    float2 gap = xy - a - e * t;
                    float left = 1.0 - (float(i) + t) / 10.0;
                    float near = dot(gap, gap) / (wide * wide * (0.25 + 0.75 * left));
                    if (near < 1.0) {
                        float fall = (1.0 - near) * (1.0 - near);
                        dark = max(dark, fall * left * left);
                        light = max(light, fall * fall * fall * left * left);
                    }
                }
                pixel = over(pixel, obsidian.rgb, 0.26 * dark * trail);
                return over(pixel, marble.rgb, 0.50 * light * trail);
            }

            half4 main(float2 xy) {
                half4 pixel = half4(0.0);
                pixel = ringed(pixel, xy, rings[0]);
                pixel = ringed(pixel, xy, rings[1]);
                if (trail > 0.0) pixel = trailed(pixel, xy);
                if (shown <= 0.0) return pixel;

                /* A morph is softest halfway. */
                float soft = (5.0 * (1.0 - shown) + 15.0 * beam * (1.0 - beam)) * scale;
                float2 p = posed(xy - hot);
                float d = body(p);
                float below = body(posed(xy - hot - float2(0.0, 4.0 * scale * (1.0 - 0.45 * press))));
                float shadow = pow(max(1.0 - max(below, 0.0) / 9.0, 0.0), 2.0);
                pixel = over(pixel, obsidian.rgb, 0.36 * shadow * shown);

                /* Light from the tip, strongest right after the press. */
                float glow = heat * exp(-dot(p, p) / 95.0);
                if (glow > 0.01) {
                    pixel = over(pixel, ember.rgb, 0.55 * glow * pow(max(1.0 - max(d, 0.0) / 8.0, 0.0), 2.0) * shown);
                }

                float edge = cover(d * unit, soft);
                if (edge <= 0.0) return pixel;
                /* The light comes from the upper left, as on the busts. */
                float gx = body(p + float2(0.4, 0.0)) - d;
                float gy = body(p + float2(0.0, 0.4)) - d;
                float lit = clamp(-(0.5 * gx + 0.866 * gy) / 0.4, -1.0, 1.0);
                half3 rim = mix(tone(marble, ink.rgb, mix(marble.rgb, sand.rgb, 0.7), lit, 1.0), ember.rgb, 0.5 * glow);
                pixel = over(pixel, rim, edge * shown);
                float inner = d + RIM;
                float core = cover(inner * unit, soft);
                if (core <= 0.0) return pixel;
                float bevel = clamp(1.0 + inner / 3.2, 0.0, 1.0);
                half3 base = tone(obsidian, mix(ground.rgb, sand.rgb, 0.10), obsidian.rgb, lit, bevel);
                half3 heart = mix(ember.rgb, ink.rgb, 0.45);
                if (glow > 0.0) base = mix(base, mix(ember.rgb, heart, glow * glow), pow(glow, 0.8));
                return over(pixel, base, core * shown);
            }
        """
    }
}
