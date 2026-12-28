package dev.pickforge.brontes.phone

import kotlin.math.abs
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
            // The nearest free place touches a control or lines up with home. The steps are for a full screen.
            val near = controls + listOfNotNull(touch)
            // Only the nearest edges, because a web page can have hundreds of controls.
            fun edges(all: List<Int>, from: Int, range: IntRange) = all.filter { it in range }.distinct().sortedBy { abs(it - from) }.take(EDGES)
            val columns = edges(near.flatMap { listOf(it.left - width, it.right) }, home.first, area.left..right) +
                listOf(home.first, area.left, (area.left + right) / 2, right)
            val rows = edges(near.flatMap { listOf(it.top - height, it.bottom) }, home.second, area.top..lowest) +
                home.second + (area.top..lowest step maxOf(1, height / 4)) + lowest
            val places = columns.distinct().flatMap { x -> rows.distinct().map { x to it } }.filterNot(::touched)
                .sortedBy { hypot((it.first - home.first).toFloat(), (it.second - home.second).toFloat()) }
            val best = places.firstOrNull { at -> controls.none { covered(at, it) > 0 } } ?: places.minByOrNull(::hidden) ?: return home
            val least = hidden(best)
            return if (least == 0 || now - least >= WORTH_MOVING) best else home
        }

        private const val WORTH_MOVING = 3
        private const val EDGES = 24

        private fun room(height: Int, area: Area) = maxOf(0, area.bottom - area.top - height)
    }
}
