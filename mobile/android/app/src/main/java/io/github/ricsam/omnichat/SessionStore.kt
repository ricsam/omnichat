package io.github.ricsam.omnichat

import android.app.Activity
import android.app.Application
import android.app.NotificationManager
import android.content.Context
import android.os.Bundle
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class OmnichatApp : Application() {
    val sessions by lazy { SessionStore(this) }
    val taps = Channel<PushTarget>(Channel.CONFLATED)
    val tokenChanges = Channel<Unit>(Channel.CONFLATED)
    // The huddle this phone is in, and the huddles ringing it (FCM builds only).
    val calls by lazy { CallController(this) }
    val rings = RingBook()

    override fun onCreate() {
        super.onCreate()
        // A huddle's camera runs only while one of the app's screens is visible.
        val screens = Screens { calls.visible(it) }
        registerActivityLifecycleCallbacks(object : ActivityLifecycleCallbacks {
            override fun onActivityStarted(activity: Activity) = screens.started()
            override fun onActivityStopped(activity: Activity) = screens.stopped(activity.isChangingConfigurations)
            override fun onActivityCreated(activity: Activity, state: Bundle?) = Unit
            override fun onActivityResumed(activity: Activity) = Unit
            override fun onActivityPaused(activity: Activity) = Unit
            override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit
            override fun onActivityDestroyed(activity: Activity) = Unit
        })
    }
}

private const val KEY_ALIAS = "omnichat-session-v1"
private const val ANDROID_STORE = "AndroidKeyStore"
private const val CIPHER = "AES/GCM/NoPadding"
private const val IV_BYTES = 12

// Encrypt the complete, origin-bound record. Android backup and device transfer never
// see even the encrypted file. The activity and FCM service share this process and lock.
class SessionStore(context: Context) {
    private val file = AtomicFile(context.noBackupFilesDir.resolve("session.bin"))
    private val notifications = context.getSystemService(NotificationManager::class.java)

    private fun key(): SecretKey {
        val store = KeyStore.getInstance(ANDROID_STORE).apply { load(null) }
        (store.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_STORE).run {
            init(KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build())
            generateKey()
        }
    }

    suspend fun load(): Session? = withContext(Dispatchers.IO) { read() }

    @Synchronized
    private fun read(): Session? {
        if (!file.baseFile.exists()) return null
        val bytes = file.readFully()
        val cipher = Cipher.getInstance(CIPHER)
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, IV_BYTES))
        val plain = cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES)
        return Json.decodeFromString<Session>(plain.decodeToString())
    }

    suspend fun save(session: Session?) = withContext(Dispatchers.IO) {
        synchronized(this@SessionStore) {
            if (session?.pushToken == null) notifications.cancelAll()
            if (session == null) {
                file.delete()
                check(!file.baseFile.exists())
                return@synchronized
            }
            val cipher = Cipher.getInstance(CIPHER).apply { init(Cipher.ENCRYPT_MODE, key()) }
            check(cipher.iv.size == IV_BYTES)
            val encrypted = cipher.doFinal(Json.encodeToString(session).encodeToByteArray())
            val stream = file.startWrite()
            try {
                stream.write(cipher.iv)
                stream.write(encrypted)
                file.finishWrite(stream)
            } catch (e: Exception) {
                file.failWrite(stream)
                throw e
            }
        }
    }

    @Synchronized
    fun ifCurrent(target: PushTarget, show: () -> Unit) {
        val session = runCatching { read() }.getOrNull() ?: return
        if (target.matches(session)) show()
    }

    // Runs `block` with the stored session under the store's lock: a sign-out or opt-out, which
    // cancels every notification under the same lock, can't slip in before it posts one.
    @Synchronized
    fun <T> locked(block: (Session?) -> T): T = block(runCatching { read() }.getOrNull())

    // The opted-in, unexpired session a push belongs to, if it is still the current one.
    @Synchronized
    fun matching(target: PushTarget): Session? = runCatching { read() }.getOrNull()?.takeIf(target::matches)
}
