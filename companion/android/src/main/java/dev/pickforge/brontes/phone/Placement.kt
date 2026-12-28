package dev.pickforge.brontes.phone

import kotlin.math.roundToInt

/**
 * Where the person left the capsule: against the left or right edge, at a [fraction] of the way
 * down. It stays right when the phone turns or a foldable opens, where saved pixels would not.
 * Same rule as the bubble in Pickforge Lalia.
 */
data class Placement(val right: Boolean, val fraction: Float) {
    /** The pixels the capsule may rest on: the screen without its bars, cutout and margin. */
    data class Area(val left: Int, val top: Int, val right: Int, val bottom: Int)

    fun x(width: Int, area: Area): Int = if (right) maxOf(area.left, area.right - width) else area.left

    fun y(height: Int, area: Area): Int = area.top + (fraction * room(height, area)).roundToInt()

    companion object {
        /** The edge nearest to a capsule dropped with its top left corner at ([x], [y]). */
        fun nearest(x: Int, y: Int, width: Int, height: Int, area: Area): Placement {
            val room = room(height, area)
            val fraction = if (room == 0) 0f else ((y - area.top).toFloat() / room).coerceIn(0f, 1f)
            return Placement(right = 2 * x + width >= area.left + area.right, fraction = fraction)
        }

        private fun room(height: Int, area: Area) = maxOf(0, area.bottom - area.top - height)
    }
}
