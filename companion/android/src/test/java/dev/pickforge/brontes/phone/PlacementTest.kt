package dev.pickforge.brontes.phone

import org.junit.Assert.assertEquals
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
}
