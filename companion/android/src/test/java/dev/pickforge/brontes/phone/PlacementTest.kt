package dev.pickforge.brontes.phone

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PlacementTest {
    private val open = Placement.Area(20, 100, 1836, 2060)
    private val closed = Placement.Area(20, 100, 948, 2300)

    @Test fun aDropRestsOnTheNearestEdgeAndFollowsAFoldable() {
        val dropped = Placement.nearest(1100, 1080, 600, 100, open)
        assertEquals(1236 to 1080, dropped.x(600, open) to dropped.y(100, open))
        assertEquals(348, dropped.x(600, closed))
        assertEquals(20, Placement.nearest(300, 1080, 600, 100, open).x(600, open))
    }

    @Test fun aDropOutsideTheScreenStaysInside() {
        assertEquals(100, Placement.nearest(0, -400, 600, 100, open).y(100, open))
        assertEquals(1960, Placement.nearest(0, 9_000, 600, 100, open).y(100, open))
        assertEquals(20, Placement(right = true, fraction = 0f).x(2_000, closed))
    }

    @Test fun itLeavesTheButtonsOfARequestFree() {
        // LocalSend on an open foldable: Decline and Accept at the bottom, where the capsule rests.
        val buttons = listOf(Placement.Area(585, 1763, 857, 1924), Placement.Area(867, 1763, 1133, 1924))
        val area = Placement.Area(20, 100, 1699, 1945)
        val (x, y) = Placement.clear(529 to 1828, 660, 117, area, buttons)
        assertEquals(529, x)
        assertTrue("$y", y in 1500..1646)
        assertEquals(529 to 1828, Placement.clear(529 to 1828, 660, 117, area, emptyList()))
    }

    @Test fun itFindsTheGapBetweenColumnsOfButtons() {
        val buttons = listOf(72, 390, 708).flatMap { x -> listOf(36, 108, 180, 252).map { y -> Placement.Area(x - 32, y - 32, x + 32, y + 32) } }
        val (x, y) = Placement.clear(290 to 228, 200, 48, Placement.Area(0, 0, 780, 276), buttons)
        assertEquals(228, y)
        assertTrue("$x", x in 104..158 || x in 422..476)
    }

    @Test fun itFindsTheOnlyGapAmongManyButtons() {
        val buttons = (0..11).flatMap { i ->
            listOf(0 to 130, 140 to 230 + 2 * i, 340 + 2 * i to 460, 704 to 768).map { (left, right) -> Placement.Area(left, 56 * i - 4, right, 56 * i + 60) }
        }
        assertEquals(460 to 624, Placement.clear(290 to 624, 200, 48, Placement.Area(0, 0, 780, 672), buttons))
    }

    @Test fun inAListItStaysUnlessTheAgentTouchesThere() {
        val rows = (100 until 2300 step 150).map { Placement.Area(0, it, 968, it + 150) }
        val home = 154 to 2183
        assertEquals(home, Placement.clear(home, 660, 117, closed, rows))
        val away = Placement.clear(home, 660, 117, closed, rows, Placement.Area(480, 2230, 500, 2250))
        assertTrue("$away", away.second + 117 <= 2230)
    }
}
