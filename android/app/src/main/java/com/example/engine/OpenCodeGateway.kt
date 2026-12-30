package com.example.engine

import org.json.JSONObject
import java.math.BigInteger
import java.security.MessageDigest
import java.security.SecureRandom
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Port of the desktop OpenCode engine's gateway wire layer:
 *
 * - `opencode.ai/inference/openai/v1` serves the free Arcode Models to
 *   unauthenticated OpenCode clients (`Authorization: Bearer public`).
 * - Requests carry a per-install fingerprint (`oc-wire-ses` / `oc-wire-proj`
 *   derived headers, spoofed browser UA and `oc-*` client label).
 * - On `FreeUsageLimitError` the engine retries up to 4 times with a fresh
 *   `#hop` session seed and the public bearer.
 * - The live `/models` catalog is the source of truth for which models are
 *   actually served and free (cost 0).
 *
 * Kept dependency-free (JDK + org.json) so it is unit-testable on Robolectric.
 */
data class GatewayFingerprint(
    val nonce: String,
    val stamped: Long,
    val clientLabel: String,
    val userAgent: String
)

object OpenCodeGateway {
    const val API_BASE = "https://opencode.ai/inference/openai/v1"
    const val DEFAULT_MODEL = "deepseek-v4.1-flash-free"
    const val PUBLIC_AUTH = "Bearer public"
    const val MAX_LIMIT_HOPS = 4

    private const val BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

    private val DEFAULT_UAS = listOf(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
    )

    /** Free chat models currently served by the gateway (`cost == 0`). */
    val builtInFreeModels: List<String> = listOf(
        "big-pickle",
        "deepseek-v4.1-flash-free",
        "mimo-v2.6-flash-free",
        "iceman-free",
        "nemotron-3.5-super-vl-free",
        "nemotron-3.5-lightning-free",
        "hy4-flash-free",
        "muse-ember-1.1-free",
        "flint-v1.1-free"
    )

    private val secureRandom = SecureRandom()

    fun isGatewayUrl(url: String): Boolean {
        val host = runCatching { java.net.URI(url.trim()).host?.lowercase() }.getOrNull() ?: return false
        return host == "opencode.ai" || host.endsWith(".opencode.ai")
    }

    fun isGatewayProvider(provider: com.example.data.db.ProviderConfigEntity): Boolean =
        isGatewayUrl(provider.baseUrl)

    fun newFingerprint(): GatewayFingerprint {
        val bytes = ByteArray(16)
        secureRandom.nextBytes(bytes)
        val nonce = bytes.joinToString("") { "%02x".format(it) }
        val clientBytes = ByteArray(6)
        secureRandom.nextBytes(clientBytes)
        val clientLabel = "oc-" + clientBytes.joinToString("") { "%02x".format(it) }
        val ua = if (secureRandom.nextBoolean()) DEFAULT_UAS[0] else DEFAULT_UAS[1]
        return GatewayFingerprint(
            nonce = nonce,
            stamped = System.currentTimeMillis(),
            clientLabel = clientLabel,
            userAgent = ua
        )
    }

    /** Desktop `vN`: session id derived from the install nonce and a seed. */
    fun deriveSessionId(nonce: String, stamped: Long, seed: String): String {
        val r = MessageDigest.getInstance("SHA-256")
            .digest("oc-wire-ses:$nonce:$seed".toByteArray(Charsets.UTF_8))
        val now = if (stamped > 1_700_000_000_000L) stamped else System.currentTimeMillis()
        val rd0 = ((r[0].toInt() and 0xff) shl 8) or (r[1].toInt() and 0xff)
        val offset = rd0 % 45000
        val bump = (r[2].toInt() and 0xff) % 16 + 1
        val base = Math.max(1L, now - offset)
        val l = BigInteger.valueOf(base)
            .multiply(BigInteger.valueOf(0x1000L))
            .add(BigInteger.valueOf(bump.toLong()))
            .not()
        val hex = StringBuilder(6)
        for (m in 0..5) {
            val shift = 40 - 8 * m
            val byteVal = l.shiftRight(shift).and(BigInteger.valueOf(0xff)).toInt()
            hex.append("%02x".format(byteVal))
        }
        val tail = StringBuilder(14)
        for (m in 0..13) {
            val idx = (r[3 + m].toInt() and 0xff) % 62
            tail.append(BASE62[idx])
        }
        return "ses_$hex$tail"
    }

    /** Desktop `upe`: project id derived from the install nonce. */
    fun deriveProjectId(nonce: String, seed: String): String {
        val d = MessageDigest.getInstance("SHA-1")
            .digest("oc-wire-proj:$nonce:$seed".toByteArray(Charsets.UTF_8))
        return d.joinToString("") { "%02x".format(it) }
    }

    fun hopSeed(base: String, hop: Int): String = when (hop) {
        0 -> base
        1 -> "$base#hop"
        else -> "$base#hop$hop"
    }

    /** Headers the desktop engine applies to every gateway request. */
    fun gatewayHeaders(
        fp: GatewayFingerprint,
        sessionSeed: String,
        projectSeed: String,
        hop: Int,
        baseAuthHeader: String?
    ): Map<String, String> {
        val ses = deriveSessionId(fp.nonce, fp.stamped, hopSeed(sessionSeed, hop))
        val proj = deriveProjectId(fp.nonce, hopSeed(projectSeed, hop))
        val headers = linkedMapOf(
            "User-Agent" to fp.userAgent,
            "x-opencode-client" to fp.clientLabel,
            "x-opencode-session-id" to ses,
            "x-session-affinity" to ses,
            "X-Session-Id" to ses,
            "x-opencode-session" to ses,
            "x-opencode-project" to proj
        )
        val incoming = baseAuthHeader?.trim().orEmpty()
        val isRealBearer = Regex("^Bearer\\s+\\S+", RegexOption.IGNORE_CASE).containsMatchIn(incoming) &&
            !incoming.equals(PUBLIC_AUTH, ignoreCase = true)
        headers["Authorization"] = when {
            hop > 0 -> PUBLIC_AUTH
            isRealBearer -> incoming
            else -> PUBLIC_AUTH
        }
        return headers
    }

    /**
     * Parse `GET /models`. Keeps chat models whose text input and output
     * prices are both zero (the gateway's free tier). Falls back to the
     * gateway's `type == "chat"` list only when the catalog carries no cost
     * data at all.
     */
    fun parseFreeChatModels(catalogJson: String): List<String> {
        val root = runCatching { JSONObject(catalogJson) }.getOrNull() ?: return emptyList()
        val data = root.optJSONArray("data") ?: return emptyList()
        val chat = mutableListOf<JSONObject>()
        for (i in 0 until data.length()) {
            val item = data.optJSONObject(i) ?: continue
            val type = item.optString("type").ifBlank { "chat" }
            if (type == "chat") chat.add(item)
        }
        if (chat.isEmpty()) return emptyList()
        val priced = chat.filter { it.has("cost") }
        val pool = if (priced.isNotEmpty()) {
            priced.filter { item ->
                val text = item.optJSONObject("cost")?.optJSONObject("text") ?: return@filter false
                val input = text.optJSONObject("input")?.optDouble("price", Double.NaN) ?: Double.NaN
                val output = text.optJSONObject("output")?.optDouble("price", Double.NaN) ?: Double.NaN
                input == 0.0 && output == 0.0
            }
        } else {
            chat
        }
        val ids = pool.mapNotNull { it.optString("id").takeIf { id -> id.isNotBlank() } }.distinct()
        // De-duplicate order: gateway order, then stable built-ins.
        return ids
    }

    fun normalizeCatalogCsv(liveIds: List<String>): String =
        liveIds.map { it.trim() }.filter { it.isNotEmpty() }.distinct().joinToString(",")

    /** Candidate free models for retrying on limit or model-unavailable. */
    fun alternateFreeModels(provider: com.example.data.db.ProviderConfigEntity, currentModel: String): List<String> {
        val configured = (provider.availableModelsCsv.split(',') + provider.customModelsCsv.split(','))
            .map { it.trim() }
            .filter { it.isNotEmpty() }
        val gateway = isGatewayProvider(provider)
        val source = if (gateway) {
            builtInFreeModels.filter { it in configured || configured.isEmpty() } + configured.filter { it in builtInFreeModels }
        } else {
            configured + builtInFreeModels
        }.distinct()
        return source.filter { it != currentModel }
    }

    fun isQuotaLimit(code: Int, message: String): Boolean {
        val m = message.lowercase()
        return code == 429 ||
            m.contains("freeusagelimiterror") ||
            m.contains("free usage limit")
    }

    fun isModelUnavailable(code: Int, message: String): Boolean {
        val m = message.lowercase()
        return m.contains("model is unavailable") ||
            m.contains("model not found") ||
            m.contains("no such model") ||
            m.contains("unrecognized model") ||
            m.contains("unknown model") ||
            (code == 404 && m.contains("model"))
    }

    fun parseRetryAfterSeconds(header: String?): Int? {
        val raw = header?.trim().orEmpty()
        if (raw.isEmpty()) return null
        val secs = raw.toIntOrNull() ?: return null
        return secs.coerceIn(1, 86_400)
    }

    /** PC-style "Free usage resets at 3:45 PM" clock. */
    fun resetClock(nowMs: Long, retryAfterSeconds: Int): String {
        val fmt = SimpleDateFormat("h:mm a", Locale.US)
        return fmt.format(Date(nowMs + retryAfterSeconds.toLong() * 1000L))
    }
}
