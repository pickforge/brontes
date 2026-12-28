package dev.pickforge.brontes.phone

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.math.BigInteger
import java.nio.ByteBuffer
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Date
import java.util.Locale
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.security.auth.x500.X500Principal

/** Pairing and preferences. Device protected storage, readable before the first unlock. */
class Store(context: Context) {
    private val prefs = context.createDeviceProtectedStorageContext().getSharedPreferences("phone", Context.MODE_PRIVATE)

    val pcName: String? get() = prefs.getString("pc", null)

    var allowed: Boolean
        get() = prefs.getBoolean("allowed", true)
        set(value) = prefs.edit().putBoolean("allowed", value).apply()

    /** Where the person left the capsule, or null before the first drag. */
    var capsule: Placement?
        get() = if (prefs.contains("capsuleHeight")) Placement(prefs.getBoolean("capsuleRight", true), prefs.getFloat("capsuleHeight", 1f)) else null
        set(value) {
            if (value != null) prefs.edit().putBoolean("capsuleRight", value.right).putFloat("capsuleHeight", value.fraction).apply()
        }

    fun pair(name: String, token: String) {
        check(prefs.edit().putString("pc", name).putString("token", hash(token)).putBoolean("allowed", true).commit())
    }

    fun forget() {
        check(prefs.edit().remove("pc").remove("token").commit())
    }

    /** Only the hash is stored, so a copy of the phone's storage cannot open a connection. */
    fun accepts(token: String): Boolean {
        val saved = prefs.getString("token", null) ?: return false
        return MessageDigest.isEqual(saved.toByteArray(), hash(token).toByteArray())
    }

    companion object {
        private const val ALIAS = "link"

        fun hash(token: String): String =
            MessageDigest.getInstance("SHA-256").digest(token.toByteArray()).joinToString("") { String.format(Locale.ROOT, "%02x", it) }

        fun code(token: String): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(token.toByteArray())
            return String.format(Locale.ROOT, "%04d", (ByteBuffer.wrap(digest).int.toLong() and 0xffffffffL) % 10_000)
        }

        /** The private key is made in the Android Keystore and never leaves it. The PC pins its certificate. */
        fun tls(): SSLContext {
            val keys = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            if (!keys.containsAlias(ALIAS)) generate()
            val factory = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(keys, null) }
            return SSLContext.getInstance("TLS").apply { init(factory.keyManagers, null, null) }
        }

        private fun generate() {
            val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
                // Conscrypt hashes the handshake itself, so the key must also sign raw digests.
                .setDigests(KeyProperties.DIGEST_NONE, KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_SHA384, KeyProperties.DIGEST_SHA512)
                .setCertificateSubject(X500Principal("CN=Brontes phone"))
                .setCertificateSerialNumber(BigInteger(64, SecureRandom()).abs().add(BigInteger.ONE))
                .setCertificateNotBefore(Date(0))
                .setCertificateNotAfter(Date(4102444800000L))
                .build()
            KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply { initialize(spec) }.generateKeyPair()
        }
    }
}
