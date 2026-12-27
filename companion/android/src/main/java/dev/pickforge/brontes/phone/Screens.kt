package dev.pickforge.brontes.phone

import android.app.Activity
import android.app.AlertDialog
import android.content.res.Configuration
import android.graphics.Typeface
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Switch
import android.widget.TextView
import java.net.InetAddress
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

/** One column, centred, readable on a folded and an open screen. */
abstract class Page : Activity() {
    protected lateinit var column: LinearLayout

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(24), dp(32), dp(24), dp(32))
        }
        val scroll = ScrollView(this).apply {
            addView(column, FrameLayout.LayoutParams(columnWidth(), WRAP_CONTENT, Gravity.CENTER_HORIZONTAL))
            setOnApplyWindowInsetsListener { view, insets ->
                val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
                insets
            }
        }
        setContentView(scroll)
    }

    private fun columnWidth() = minOf(dp(480), resources.displayMetrics.widthPixels)

    override fun onConfigurationChanged(next: Configuration) {
        super.onConfigurationChanged(next)
        column.layoutParams = column.layoutParams.apply { width = columnWidth() }
    }

    protected fun text(value: String, size: Float, color: Int = R.color.ink, face: Typeface = Typeface.DEFAULT) = TextView(this).apply {
        text = value
        textSize = size
        typeface = face
        setTextColor(getColor(color))
        add(this)
    }

    protected fun button(name: Int, main: Boolean, click: () -> Unit) = Button(this).apply {
        setText(name)
        textSize = 16f
        isAllCaps = false
        typeface = MEDIUM
        stateListAnimator = null
        background = pill(if (main) R.color.marble else R.color.surface2)
        setTextColor(getColor(if (main) R.color.on_marble else R.color.ink))
        minHeight = dp(56)
        setOnClickListener { click() }
        add(this)
    }

    protected fun add(view: View) = column.addView(view, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { bottomMargin = dp(16) })
}

class MainActivity : Page() {
    override fun onResume() {
        super.onResume()
        if (phone.store.pcName != null) LinkService.start(this)
        draw()
    }

    private fun draw() {
        column.removeAllViews()
        text(getString(R.string.app_name), 28f, face = Typeface.SERIF)
        val pc = phone.store.pcName
        if (pc == null) {
            text(getString(R.string.not_paired), 16f, R.color.muted)
            return
        }
        text(getString(R.string.paired_with, pc), 16f, R.color.muted)
        add(Switch(this).apply {
            setText(R.string.allow_control)
            textSize = 18f
            minHeight = dp(56)
            isChecked = phone.store.allowed
            setOnCheckedChangeListener { _, on ->
                phone.store.allowed = on
                if (!on) Thread { phone.control.release() }.start()
                Notices.refresh(this@MainActivity)
            }
        })
        val until = phone.control.carModeUntil
        if (until == null) {
            button(R.string.car_mode, main = true) { confirmCarMode() }
        } else {
            text(getString(R.string.car_mode_until, Notices.clock(this, until)), 18f)
            button(R.string.turn_off, main = true) { phone.control.stopCarMode(); draw() }
        }
        button(R.string.forget, main = false) { confirmForget(pc) }
    }

    private fun confirmCarMode() {
        val start = { hours: Int -> phone.control.startCarMode(hours * 3_600_000L); draw() }
        AlertDialog.Builder(this).setTitle(R.string.car_mode).setMessage(R.string.car_mode_warning)
            .setPositiveButton("1 h") { _, _ -> start(1) }
            .setNegativeButton("2 h") { _, _ -> start(2) }
            .setNeutralButton("4 h") { _, _ -> start(4) }
            .show()
    }

    private fun confirmForget(pc: String) {
        AlertDialog.Builder(this).setMessage(getString(R.string.forget_confirm, pc))
            .setPositiveButton(R.string.forget) { _, _ ->
                phone.store.forget()
                LinkService.stop(this)
                draw()
            }
            .setNegativeButton(R.string.cancel, null)
            .show()
    }
}

/** Opened by the PC over the cable. Listens on loopback only while it is on the screen. */
class PairActivity : Page() {
    private var server: LinkServer? = null
    private var answer: CompletableFuture<Boolean>? = null

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        setTurnScreenOn(true)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    override fun onStart() {
        super.onStart()
        waiting()
        server = LinkServer(phone, InetAddress.getLoopbackAddress(), ::ask)
    }

    override fun onStop() {
        server?.close()
        answer?.complete(false)
        super.onStop()
    }

    private fun waiting() {
        column.removeAllViews()
        text(getString(R.string.app_name), 28f, face = Typeface.SERIF)
        text(getString(R.string.pair_waiting), 16f, R.color.muted)
    }

    /** Leaving closes the listener, so the PC gets its answer first. */
    private fun done() {
        column.removeAllViews()
        text(getString(R.string.ready), 28f, face = Typeface.SERIF)
        column.postDelayed({ startActivity(android.content.Intent(this, MainActivity::class.java)); finish() }, 1_200)
    }

    private fun ask(name: String, code: String): Boolean {
        val choice = CompletableFuture<Boolean>()
        // One request at a time. A second one cannot replace the name the person is reading.
        synchronized(this) {
            if (answer?.isDone == false) return false
            answer = choice
        }
        runOnUiThread {
            column.removeAllViews()
            text(getString(R.string.pair_question, name), 24f, face = Typeface.SERIF)
            text(getString(R.string.pair_code, code), 18f)
            button(R.string.allow, main = true) { if (choice.complete(true)) done() }.filterTouchesWhenObscured = true
            button(R.string.not_now, main = false) { choice.complete(false); finish() }
        }
        val allowed = runCatching { choice.get(PAIR_MS, TimeUnit.MILLISECONDS) }.getOrNull()
        // Too late now: a tap on Allow must not look like it worked.
        if (allowed == null && choice.complete(false)) runOnUiThread(::waiting)
        return choice.get()
    }

    private companion object {
        /** A little less than the PC waits, so the phone never accepts what the PC gave up on. */
        const val PAIR_MS = 110_000L
    }
}
