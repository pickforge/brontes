package dev.pickforge.brontes.phone

import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import java.net.InetAddress
import java.net.NetworkInterface
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Waits for the paired PC on the private network. Nothing listens on Wi-Fi or mobile data. */
class LinkService : Service() {
    private val timer = Executors.newSingleThreadScheduledExecutor()
    private val servers = HashMap<InetAddress, LinkServer>()
    private val every = ArrayList<LinkServer>()

    private val network = object : ConnectivityManager.NetworkCallback() {
        override fun onLinkPropertiesChanged(network: Network, properties: LinkProperties) = rebind()
        override fun onLost(network: Network) = rebind()
    }

    private val screenOff = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = phone.control.stopCarMode()
    }

    override fun onBind(intent: Intent?) = null

    override fun onCreate() {
        startForeground(Notices.LINK_ID, Notices.link(this), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        phone.control.listener = { Notices.refresh(this) }
        val any = NetworkRequest.Builder().removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build()
        getSystemService(ConnectivityManager::class.java).registerNetworkCallback(any, network)
        registerReceiver(screenOff, IntentFilter(Intent.ACTION_SCREEN_OFF))
        timer.scheduleWithFixedDelay({ runCatching { phone.control.releaseIfIdle() } }, 15, 15, TimeUnit.SECONDS)
        rebind()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            STOP -> timer.execute { phone.control.release() }
            CAR_OFF -> phone.control.stopCarMode()
        }
        return START_STICKY
    }

    override fun onDestroy() {
        getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(network)
        unregisterReceiver(screenOff)
        timer.shutdownNow()
        phone.control.stopCarMode()
        phone.control.release()
        synchronized(servers) {
            every.forEach(LinkServer::close)
            every.clear()
            servers.clear()
        }
    }

    private fun rebind() = synchronized(servers) {
        every.removeAll(LinkServer::isDone)
        val wanted = privateAddresses(this).toSet()
        (servers.keys - wanted).forEach { servers.remove(it)?.stopListening() }
        (wanted - servers.keys).forEach { address ->
            runCatching { LinkServer(phone, address) }.onSuccess { servers[address] = it; every += it }
        }
    }

    companion object {
        const val STOP = "stop"
        const val CAR_OFF = "car_off"

        fun start(context: Context) { context.startForegroundService(Intent(context, LinkService::class.java)) }

        fun stop(context: Context) { context.stopService(Intent(context, LinkService::class.java)) }

        /**
         * Only the VPN's own addresses. Mobile carriers also use 100.64.0.0/10, and nothing may listen there.
         * Debug builds add the emulator's network.
         */
        fun privateAddresses(context: Context): List<InetAddress> {
            val manager = context.getSystemService(ConnectivityManager::class.java)
            @Suppress("DEPRECATION") // The callback alone cannot answer at once, as pairing needs.
            val vpn = manager.allNetworks
                .filter { manager.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true }
                .flatMap { manager.getLinkProperties(it)?.linkAddresses.orEmpty() }.map { it.address }
                .filter { startsWith(it, 100) && it.address[1].toInt() and 0xc0 == 0x40 }
            if (!BuildConfig.DEBUG) return vpn
            return vpn + NetworkInterface.getNetworkInterfaces().toList().flatMap { it.inetAddresses.toList() }.filter { startsWith(it, 10, 0, 2) }
        }

        private fun startsWith(address: InetAddress, vararg parts: Int) =
            address.address.size == 4 && parts.withIndex().all { (i, part) -> address.address[i].toInt() == part }
    }
}
