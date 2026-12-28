package dev.pickforge.brontes.phone

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.RenderEffect
import android.graphics.RenderNode
import android.graphics.Shader
import android.text.TextPaint
import android.text.TextUtils
import android.util.TypedValue
import android.view.View
import kotlin.math.ceil

/**
 * One line of text that changes with a short slide and blur. With [digits] only the characters that
 * differ move, counted from the right, so the rest of a running number stays still and readable.
 */
class SwapText(context: Context, sizeSp: Float, color: Int, private val digits: Boolean = false) : View(context) {
    private val paint = TextPaint(TextPaint.ANTI_ALIAS_FLAG).apply {
        this.color = context.getColor(color)
        textSize = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, sizeSp, resources.displayMetrics)
        typeface = MEDIUM
        if (digits) fontFeatureSettings = "tnum"
    }
    private val travel = context.dp(5).toFloat()
    private val nodes = ArrayList<RenderNode>()
    private var used = 0
    private var old = ""
    private var text = ""
    private var progress = 1f
    private var change: ValueAnimator? = null

    fun set(next: String) {
        if (next == text) return
        old = text
        text = next
        if (!digits) contentDescription = next // A screen reader would never stop reading a clock.
        if (paint.measureText(old) != paint.measureText(next)) requestLayout()
        change?.cancel()
        // Reduced motion sets the animator scale to zero, and the text just changes.
        if (!isAttachedToWindow || !ValueAnimator.areAnimatorsEnabled()) {
            progress = 1f
            return invalidate()
        }
        progress = 0f
        change = ValueAnimator.ofFloat(0f, 1f).apply {
            duration = if (digits) DIGIT_MS else WORD_MS
            interpolator = FORGE
            addUpdateListener {
                progress = it.animatedValue as Float
                if (progress == 1f && old.length > text.length) requestLayout() // Gives the room of the longer text back.
                invalidate()
            }
            start()
        }
    }

    override fun onDetachedFromWindow() {
        change?.cancel()
        progress = 1f
        super.onDetachedFromWindow()
    }

    override fun onMeasure(widthSpec: Int, heightSpec: Int) {
        val metrics = paint.fontMetrics
        val room = if (digits && progress < 1f) maxOf(paint.measureText(text), paint.measureText(old)) else paint.measureText(text)
        setMeasuredDimension(resolveSize(ceil(room).toInt(), widthSpec), resolveSize(ceil(metrics.descent - metrics.ascent).toInt(), heightSpec))
    }

    override fun onDraw(canvas: Canvas) {
        used = 0
        if (digits) return drawDigits(canvas)
        val shown = fit(text)
        if (progress == 1f || !canvas.isHardwareAccelerated) return canvas.drawText(shown, 0f, -paint.ascent(), paint)
        moving(canvas, fit(old), 0f, arriving = false)
        moving(canvas, shown, 0f, arriving = true)
    }

    private fun fit(line: String) = TextUtils.ellipsize(line, paint, width.toFloat(), TextUtils.TruncateAt.END).toString()

    private fun drawDigits(canvas: Canvas) {
        var x = width.toFloat()
        var oldX = x
        for (back in 1..maxOf(text.length, old.length)) {
            val now = text.getOrNull(text.length - back)?.toString().orEmpty()
            val before = old.getOrNull(old.length - back)?.toString().orEmpty()
            x -= paint.measureText(now)
            oldX -= paint.measureText(before)
            if (now == before || progress == 1f || !canvas.isHardwareAccelerated) {
                canvas.drawText(now, x, -paint.ascent(), paint)
            } else {
                moving(canvas, before, oldX, arriving = false)
                moving(canvas, now, x, arriving = true)
            }
        }
    }

    /** The new text rises into place and sharpens while the old one leaves upwards and blurs. */
    private fun moving(canvas: Canvas, piece: String, x: Float, arriving: Boolean) {
        if (piece.isEmpty()) return
        val away = if (arriving) 1f - progress else progress
        val pad = ceil(travel).toInt()
        val node = nodes.getOrElse(used) { RenderNode("swap").also(nodes::add) }
        used++
        node.setPosition(x.toInt() - pad, -pad, x.toInt() + ceil(paint.measureText(piece)).toInt() + pad, height + pad)
        node.beginRecording().drawText(piece, pad + x - x.toInt(), pad - paint.ascent(), paint)
        node.endRecording()
        val blur = away * travel
        node.setRenderEffect(if (blur < 0.5f) null else RenderEffect.createBlurEffect(blur, blur, Shader.TileMode.DECAL))
        node.alpha = 1f - away
        node.translationY = if (arriving) away * travel else -away * travel
        canvas.drawRenderNode(node)
    }

    private companion object {
        const val DIGIT_MS = 150L
        const val WORD_MS = 280L
    }
}
