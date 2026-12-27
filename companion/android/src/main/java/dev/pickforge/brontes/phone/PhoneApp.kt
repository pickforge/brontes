package dev.pickforge.brontes.phone

import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class PhoneApp : Application() {
    lateinit var store: Store
        private set
    lateinit var control: Control
        private set

    override fun onCreate() {
        super.onCreate()
        store = Store(this)
        control = Control(this, store)
        Notices.create(this)
        control.switchHandsOff()
    }
}

val Context.phone: PhoneApp get() = applicationContext as PhoneApp

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (context.phone.store.pcName != null) LinkService.start(context)
    }
}

object Notices {
    const val LINK_ID = 1
    private const val ASK_ID = 2
    private const val LINK = "link"
    private const val ASK = "ask"

    private fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)

    fun create(context: Context) = manager(context).createNotificationChannels(
        listOf(
            NotificationChannel(LINK, context.getString(R.string.channel_link), NotificationManager.IMPORTANCE_LOW),
            NotificationChannel(ASK, context.getString(R.string.channel_ask), NotificationManager.IMPORTANCE_HIGH),
        ),
    )

    fun link(context: Context): Notification {
        val app = context.phone
        val car = app.control.carModeUntil
        val builder = Notification.Builder(context, LINK)
            .setSmallIcon(R.drawable.notification)
            .setOngoing(true)
            .setContentIntent(PendingIntent.getActivity(context, 0, Intent(context, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE))
        val action = { name: Int, what: String ->
            val intent = PendingIntent.getService(context, what.hashCode(), Intent(context, LinkService::class.java).setAction(what), PendingIntent.FLAG_IMMUTABLE)
            builder.addAction(Notification.Action.Builder(null, context.getString(name), intent).build())
        }
        builder.setContentTitle(
            when {
                app.control.holder != Control.Holder.NONE -> app.control.title
                car != null -> context.getString(R.string.car_mode_until, clock(context, car))
                app.store.allowed -> context.getString(R.string.ready)
                else -> context.getString(R.string.control_off)
            },
        )
        if (app.control.holder != Control.Holder.NONE) action(R.string.stop, LinkService.STOP)
        if (car != null) action(R.string.turn_off, LinkService.CAR_OFF)
        return builder.build()
    }

    fun refresh(context: Context) = manager(context).notify(LINK_ID, link(context))

    fun askToUnlock(context: Context, name: String) = manager(context).notify(
        ASK_ID,
        Notification.Builder(context, ASK)
            .setSmallIcon(R.drawable.notification)
            .setContentTitle(context.getString(R.string.wants_phone, name))
            .setContentText(context.getString(R.string.unlock_first))
            .setAutoCancel(true)
            .setTimeoutAfter(5 * 60_000)
            .build(),
    )

    fun clearUnlock(context: Context) = manager(context).cancel(ASK_ID)

    fun clock(context: Context, time: Long): String = android.text.format.DateFormat.getTimeFormat(context).format(time)
}
