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

/** One line of text that changes with a short slide and blur. */
class SwapText(context: Context, sizeSp: Float, color: Int) : View(context) {
    private val paint = TextPaint(TextPaint.ANTI_ALIAS_FLAG).apply {
        this.color = context.getColor(color)
        textSize = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, sizeSp, resources.displayMetrics)
        typeface = MEDIUM
    }
    private val travel = context.dp(5).toFloat()
    private val leaving = RenderNode("leaving")
    private val coming = RenderNode("coming")
    private var old = ""
    private var oldColor = paint.color
    private var text = ""
    private var progress = 1f
    private var change: ValueAnimator? = null

    fun set(next: String, color: Int = paint.color) {
        if (next == text) return
        oldColor = paint.color
        paint.color = color
        old = fit(text) // As it stood here, whatever room the next words get.
        text = next
        contentDescription = next
        requestLayout()
        change?.cancel()
        // Reduced motion sets the animator scale to zero, and the text just changes.
        if (!isAttachedToWindow || !ValueAnimator.areAnimatorsEnabled()) {
            progress = 1f
            return invalidate()
        }
        progress = 0f
        change = ValueAnimator.ofFloat(0f, 1f).apply {
            duration = WORD_MS
            interpolator = FORGE
            addUpdateListener {
                progress = it.animatedValue as Float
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
        setMeasuredDimension(resolveSize(ceil(paint.measureText(text)).toInt(), widthSpec), resolveSize(ceil(metrics.descent - metrics.ascent).toInt(), heightSpec))
    }

    override fun onDraw(canvas: Canvas) {
        val shown = fit(text)
        if (progress == 1f || !canvas.isHardwareAccelerated) return canvas.drawText(shown, 0f, -paint.ascent(), paint)
        canvas.save()
        canvas.clipRect(-travel, -travel, width + travel, height + travel) // Not over what stands beside it.
        moving(canvas, leaving, old, arriving = false)
        canvas.restore()
        moving(canvas, coming, shown, arriving = true)
    }

    private fun fit(line: String) = TextUtils.ellipsize(line, paint, width.toFloat(), TextUtils.TruncateAt.END).toString()

    /** The new text rises into place and sharpens while the old one leaves upwards and blurs. */
    private fun moving(canvas: Canvas, node: RenderNode, piece: String, arriving: Boolean) {
        if (piece.isEmpty()) return
        val away = if (arriving) 1f - progress else progress
        val pad = ceil(travel).toInt()
        node.setPosition(-pad, -pad, ceil(paint.measureText(piece)).toInt() + pad, height + pad)
        val color = paint.color
        if (!arriving) paint.color = oldColor
        node.beginRecording().drawText(piece, pad.toFloat(), pad - paint.ascent(), paint)
        node.endRecording()
        paint.color = color
        val blur = away * travel
        node.setRenderEffect(if (blur < 0.5f) null else RenderEffect.createBlurEffect(blur, blur, Shader.TileMode.DECAL))
        node.alpha = 1f - away
        node.translationY = if (arriving) away * travel else -away * travel
        canvas.drawRenderNode(node)
    }

    private companion object {
        const val WORD_MS = 280L
    }
}
