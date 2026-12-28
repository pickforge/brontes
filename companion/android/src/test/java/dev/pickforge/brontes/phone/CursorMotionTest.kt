package dev.pickforge.brontes.phone

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CursorMotionTest {
    /** Frames at 60 per second until nothing moves. Returns the time of the last one. */
    private fun CursorMotion.run(from: Double): Double {
        var t = from
        while (advance(t)) {
            t += 1.0 / 60
            assertTrue("never rests", t - from < 3)
        }
        return t
    }

    @Test fun theGlideNeverMakesTheAgentWaitLongAndEndsOnThePoint() {
        assertEquals(0.0, CursorMotion.Glide.seconds(0f), 0.0)
        assertTrue(CursorMotion.Glide.seconds(3_000f) <= CursorMotion.Glide.LONGEST)
        val motion = CursorMotion()
        motion.aim(300f, 700f, false, 1.0)
        motion.advance(1.0 + CursorMotion.Glide.LONGEST)
        assertTrue(motion.arrived)
        assertEquals(300f to 700f, motion.x to motion.y)
    }

    @Test fun aLiftedFingerIsNotLeftPressedAndItRests() {
        val motion = CursorMotion()
        motion.down(100f, 100f, 1.0)
        motion.drag(100f, 500f, 0.3, 1.0)
        motion.advance(1.1)
        motion.up()
        motion.run(1.1)
        // Lifted before the last frame, it still ends where the swipe did.
        assertEquals(100f to 500f, motion.x to motion.y)
        assertEquals(0f, motion.press.value, 0f)
        assertEquals(0f, motion.heat.value, 0f)
        assertTrue(motion.rings.isEmpty())
        motion.hide()
        motion.run(5.0)
        assertFalse(motion.visible)
    }

    @Test fun withoutAnimatorsItIsThereAtOnce() {
        val motion = CursorMotion().apply { still = true }
        motion.aim(300f, 700f, false, 1.0)
        assertTrue(motion.arrived)
        assertEquals(300f to 700f, motion.x to motion.y)
    }
}
