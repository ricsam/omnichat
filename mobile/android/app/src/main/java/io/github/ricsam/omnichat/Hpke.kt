package io.github.ricsam.omnichat

import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.PublicKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPrivateKeySpec
import java.security.spec.ECPublicKeySpec
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

// The cryptography of encrypted push (docs/push-protocol.md), in plain JCA: Android has P-256 ECDH
// on every version this app supports, while X25519 needs API 33.

/** Base64url without padding, as the push protocol writes binary values. */
fun base64url(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

/** Strict base64url: no padding, no other characters, and only the canonical encoding. */
fun fromBase64url(value: String, length: Int? = null): ByteArray {
    require(value.all { it in 'A'..'Z' || it in 'a'..'z' || it in '0'..'9' || it == '-' || it == '_' })
    require(value.length % 4 != 1)
    val bytes = Base64.getUrlDecoder().decode(value)
    require(base64url(bytes) == value)
    require(length == null || bytes.size == length)
    return bytes
}

private const val HEX = "0123456789abcdef"

/** Lowercase hex of the SHA-256 of `text`'s UTF-8 bytes. */
fun sha256Hex(text: String): String = buildString(64) {
    for (byte in MessageDigest.getInstance("SHA-256").digest(text.encodeToByteArray())) {
        append(HEX[(byte.toInt() shr 4) and 15])
        append(HEX[byte.toInt() and 15])
    }
}

/** P-256 keys, with public keys as SEC1 uncompressed points: 0x04, X and Y. */
internal object P256 {
    private val p = BigInteger("ffffffff00000001000000000000000000000000ffffffffffffffffffffffff", 16)
    private val b = BigInteger("5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b", 16)
    private val three = BigInteger.valueOf(3)

    fun generate(): KeyPair = KeyPairGenerator.getInstance("EC").run {
        initialize(ECGenParameterSpec("secp256r1"))
        generateKeyPair()
    }

    // The provider's own description of the curve, which its key factory recognizes.
    private val params: ECParameterSpec by lazy { (generate().public as ECPublicKey).params }

    /** Throws IllegalArgumentException unless `point` is an uncompressed point on the curve. */
    fun publicKey(point: ByteArray): PublicKey {
        require(point.size == 65 && point[0] == 4.toByte()) { "Expected an uncompressed P-256 public key" }
        val x = BigInteger(1, point.copyOfRange(1, 33))
        val y = BigInteger(1, point.copyOfRange(33, 65))
        // y² = x³ - 3x + b (mod p). The point at infinity has no uncompressed encoding.
        require(x < p && y < p && y.multiply(y).mod(p) == x.pow(3).subtract(x.multiply(three)).add(b).mod(p)) {
            "Not a P-256 point"
        }
        return KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(ECPoint(x, y), params))
    }

    fun privateKey(scalar: ByteArray): PrivateKey {
        require(scalar.size == 32)
        return KeyFactory.getInstance("EC").generatePrivate(ECPrivateKeySpec(BigInteger(1, scalar), params))
    }

    fun encode(key: PublicKey): ByteArray {
        val point = (key as ECPublicKey).w
        return byteArrayOf(4) + fixed(point.affineX) + fixed(point.affineY)
    }

    /** The X coordinate of the shared point, 32 bytes, as DHKEM's DH() defines it. */
    fun agree(private: PrivateKey, public: PublicKey): ByteArray = fixed(BigInteger(1, KeyAgreement.getInstance("ECDH").run {
        init(private)
        doPhase(public, true)
        generateSecret()
    }))

    // A field element as exactly 32 big-endian bytes.
    private fun fixed(value: BigInteger): ByteArray {
        val bytes = value.toByteArray()
        require(value.signum() >= 0 && value < p)
        return when {
            bytes.size == 32 -> bytes
            bytes.size > 32 -> bytes.copyOfRange(bytes.size - 32, bytes.size)
            else -> ByteArray(32 - bytes.size) + bytes
        }
    }
}

/**
 * HPKE (RFC 9180) base mode, single shot, with DHKEM(P-256, HKDF-SHA256) and HKDF-SHA256: the
 * sending side, which seals push registrations for the relay. Tested against RFC 9180's vectors.
 */
object Hpke {
    /** AES-128-GCM only exists for RFC 9180's own vectors; Omnichat uses AES-256-GCM. */
    enum class Aead(val id: Int, val keyLength: Int) { AES_128_GCM(1, 16), AES_256_GCM(2, 32) }

    /** `enc` is the sender's 65-byte ephemeral public key. */
    class Sealed(val enc: ByteArray, val ciphertext: ByteArray)

    /** A fixed ephemeral key pair, for test vectors only: the private scalar and its public point. */
    class EphemeralKey(val privateKey: ByteArray, val publicKey: ByteArray)

    private const val KEM_ID = 0x0010
    private const val KDF_ID = 0x0001
    private const val HASH_LENGTH = 32
    private const val NONCE_LENGTH = 12
    private val version = "HPKE-v1".encodeToByteArray()
    private val kemSuite = "KEM".encodeToByteArray() + i2osp(KEM_ID, 2)
    private val empty = ByteArray(0)

    private fun suite(aead: Aead) =
        "HPKE".encodeToByteArray() + i2osp(KEM_ID, 2) + i2osp(KDF_ID, 2) + i2osp(aead.id, 2)

    private fun i2osp(value: Int, length: Int) = ByteArray(length) { (value ushr (8 * (length - 1 - it))).toByte() }

    private fun hmac(key: ByteArray, data: ByteArray): ByteArray = Mac.getInstance("HmacSHA256").run {
        init(SecretKeySpec(key, "HmacSHA256"))
        doFinal(data)
    }

    // HKDF-SHA256 (RFC 5869) in its two steps. An absent salt is HashLen zero bytes.
    private fun extract(salt: ByteArray, ikm: ByteArray) = hmac(if (salt.isEmpty()) ByteArray(HASH_LENGTH) else salt, ikm)

    private fun expand(prk: ByteArray, info: ByteArray, length: Int): ByteArray {
        require(length in 1..255 * HASH_LENGTH)
        val out = ByteArrayOutputStream()
        var block = empty
        var counter = 1
        while (out.size() < length) {
            block = hmac(prk, block + info + byteArrayOf(counter++.toByte()))
            out.write(block)
        }
        return out.toByteArray().copyOf(length)
    }

    private fun labeledExtract(suite: ByteArray, salt: ByteArray, label: String, ikm: ByteArray) =
        extract(salt, version + suite + label.encodeToByteArray() + ikm)

    private fun labeledExpand(suite: ByteArray, prk: ByteArray, label: String, info: ByteArray, length: Int) =
        expand(prk, i2osp(length, 2) + version + suite + label.encodeToByteArray() + info, length)

    /** DHKEM's ExtractAndExpand: the KEM shared secret from DH(skE, pkR), enc and pkR. */
    internal fun sharedSecret(dh: ByteArray, enc: ByteArray, recipient: ByteArray): ByteArray {
        val prk = labeledExtract(kemSuite, empty, "eae_prk", dh)
        return labeledExpand(kemSuite, prk, "shared_secret", enc + recipient, HASH_LENGTH)
    }

    internal class Schedule(val key: ByteArray, val baseNonce: ByteArray)

    /** KeyScheduleS for mode_base: no PSK. */
    internal fun keySchedule(aead: Aead, shared: ByteArray, info: ByteArray): Schedule {
        val suite = suite(aead)
        val context = byteArrayOf(0) +
            labeledExtract(suite, empty, "psk_id_hash", empty) +
            labeledExtract(suite, empty, "info_hash", info)
        val secret = labeledExtract(suite, shared, "secret", empty)
        return Schedule(
            labeledExpand(suite, secret, "key", context, aead.keyLength),
            labeledExpand(suite, secret, "base_nonce", context, NONCE_LENGTH),
        )
    }

    /** AEAD sealing with the schedule's key and base nonce: the first and only message. */
    internal fun aead(mode: Int, schedule: Schedule, aad: ByteArray, input: ByteArray): ByteArray =
        Cipher.getInstance("AES/GCM/NoPadding").run {
            init(mode, SecretKeySpec(schedule.key, "AES"), GCMParameterSpec(128, schedule.baseNonce))
            updateAAD(aad)
            doFinal(input)
        }

    /** Seals `plaintext` for `recipient`, an uncompressed P-256 public key, with a fresh ephemeral key. */
    fun seal(recipient: ByteArray, info: ByteArray, aad: ByteArray, plaintext: ByteArray, aead: Aead = Aead.AES_256_GCM) =
        seal(recipient, info, aad, plaintext, aead, null)

    /** As above; tests pass the ephemeral key pair of a vector. */
    internal fun seal(
        recipient: ByteArray,
        info: ByteArray,
        aad: ByteArray,
        plaintext: ByteArray,
        aead: Aead,
        ephemeral: EphemeralKey?,
    ): Sealed {
        val pkR = P256.publicKey(recipient)
        val (skE, enc) = if (ephemeral != null) {
            P256.publicKey(ephemeral.publicKey)
            P256.privateKey(ephemeral.privateKey) to ephemeral.publicKey.copyOf()
        } else {
            P256.generate().let { it.private to P256.encode(it.public) }
        }
        val shared = sharedSecret(P256.agree(skE, pkR), enc, recipient)
        val ciphertext = aead(Cipher.ENCRYPT_MODE, keySchedule(aead, shared, info), aad, plaintext)
        return Sealed(enc, ciphertext)
    }
}
