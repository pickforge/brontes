package dev.pickforge.brontes.phone

import kotlin.math.ceil
import kotlin.math.hypot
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

        /**
         * The place nearest to [home] that hides none of the [controls] the person may need, or the one
         * that hides the least. It never lies on [touch], where the agent is about to put its finger.
         */
        fun clear(home: Pair<Int, Int>, width: Int, height: Int, area: Area, controls: List<Area>, touch: Area? = null): Pair<Int, Int> {
            fun covered(at: Pair<Int, Int>, box: Area): Float {
                val wide = minOf(at.first + width, box.right) - maxOf(at.first, box.left)
                val high = minOf(at.second + height, box.bottom) - maxOf(at.second, box.top)
                return if (wide <= 0 || high <= 0) 0f else wide.toFloat() * high / ((box.right - box.left).toFloat() * (box.bottom - box.top))
            }
            fun touched(at: Pair<Int, Int>) = touch != null && covered(at, touch) > 0
            // In tenths of a control, so a list full of rows does not send the capsule around for nothing.
            fun hidden(at: Pair<Int, Int>) = ceil(controls.sumOf { covered(at, it).toDouble() } * 10).toInt()

            val now = if (touched(home)) Int.MAX_VALUE else hidden(home)
            if (now == 0) return home
            val right = maxOf(area.left, area.right - width)
            val lowest = area.top + room(height, area)
            fun distance(at: Pair<Int, Int>) = hypot((at.first - home.first).toFloat(), (at.second - home.second).toFloat())
            val columns = listOf(home.first, area.left, (area.left + right) / 2, right)
            // The nearest free place is in line with home, at an edge of the screen or at an edge of a control.
            val near = controls + listOfNotNull(touch)
            val upwards = near.sortedByDescending { it.bottom }
            val downwards = near.sortedBy { it.top }
            fun free(x: Int): List<Pair<Int, Int>> {
                fun blocks(y: Int, box: Area) = x < box.right && x + width > box.left && y < box.bottom && y + height > box.top
                val up = upwards.fold(home.second) { y, box -> if (blocks(y, box)) box.top - height else y }
                val down = downwards.fold(home.second) { y, box -> if (blocks(y, box)) box.bottom else y }
                return listOf(up, down).filter { it in area.top..lowest }.map { x to it }
            }
            val edges = near.flatMap { listOf(it.left - width, it.right) }.filter { it in area.left..right }
            (columns + edges).distinct().flatMap(::free).minByOrNull(::distance)?.let { return it }

            val rows = (area.top..lowest step maxOf(1, height / 4)) + lowest
            val best = columns.distinct().flatMap { x -> rows.map { x to it } }.filterNot(::touched)
                .sortedBy(::distance).minByOrNull(::hidden) ?: return home
            val least = hidden(best)
            return if (now - least >= WORTH_MOVING) best else home
        }

        private const val WORTH_MOVING = 3

        private fun room(height: Int, area: Area) = maxOf(0, area.bottom - area.top - height)
    }
}
