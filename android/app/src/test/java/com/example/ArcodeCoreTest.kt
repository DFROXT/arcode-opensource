package com.example

import com.example.engine.AiErrorClassifier
import com.example.engine.AiErrorKind
import com.example.engine.OpenCodeGateway
import com.example.engine.SecretRedactor
import com.example.engine.ToolCallParser
import com.example.engine.WorkspaceTools
import com.example.ui.theme.ArcodeThemes
import com.example.workspace.DiffEngine
import com.example.workspace.DiffLineKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File
import kotlin.io.path.createTempDirectory

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class ArcodeCoreTest {

    @Test
    fun openCodeGatewayCatalogKeepsOnlyFreeChatModels() {
        val sample = """
            {
              "data": [
                {"id":"deepseek-v4.1-flash-free","type":"chat",
                 "cost":{"text":{"input":{"price":0},"output":{"price":0}}}},
                {"id":"paid-model","type":"chat",
                 "cost":{"text":{"input":{"price":1},"output":{"price":2}}}},
                {"id":"embed-only","type":"embedding"},
                {"id":"big-pickle","type":"chat",
                 "cost":{"text":{"input":{"price":0},"output":{"price":0}}}}
              ]
            }
        """.trimIndent()
        val ids = OpenCodeGateway.parseFreeChatModels(sample)
        assertEquals(listOf("deepseek-v4.1-flash-free", "big-pickle"), ids)
        assertTrue(OpenCodeGateway.builtInFreeModels.contains("deepseek-v4.1-flash-free"))
        assertFalse(OpenCodeGateway.builtInFreeModels.contains("deepseek-v4-flash-free"))
        assertFalse(OpenCodeGateway.builtInFreeModels.contains("grok-code"))
    }

    @Test
    fun openCodeGatewayHeadersMatchDesktopWireFormat() {
        val fp = OpenCodeGateway.newFingerprint()
        val ses = OpenCodeGateway.deriveSessionId(fp.nonce, fp.stamped, "seed-1")
        assertEquals(ses, OpenCodeGateway.deriveSessionId(fp.nonce, fp.stamped, "seed-1"))
        assertTrue(ses.startsWith("ses_"))
        assertEquals(4 + 12 + 14, ses.length)
        assertTrue(OpenCodeGateway.deriveProjectId(fp.nonce, "global").length == 40)

        val public = OpenCodeGateway.gatewayHeaders(fp, "seed-1", "global", 0, null)
        assertEquals("Bearer public", public["Authorization"])
        assertTrue(public["x-opencode-session-id"]!!.startsWith("ses_"))
        assertTrue(public.containsKey("x-opencode-project"))
        assertTrue(public.containsKey("x-opencode-client"))

        val keyed = OpenCodeGateway.gatewayHeaders(fp, "seed-1", "global", 0, "Bearer user-key")
        assertEquals("Bearer user-key", keyed["Authorization"])

        val hop = OpenCodeGateway.gatewayHeaders(fp, "seed-1", "global", 1, "Bearer user-key")
        assertEquals("Bearer public", hop["Authorization"])
        assertFalse(hop["x-opencode-session-id"] == public["x-opencode-session-id"])
    }

    @Test
    fun openCodeGatewayDetectsGatewayErrors() {
        assertTrue(OpenCodeGateway.isGatewayUrl("https://opencode.ai/inference/openai/v1"))
        assertFalse(OpenCodeGateway.isGatewayUrl("https://api.openai.com/v1"))
        assertTrue(OpenCodeGateway.isQuotaLimit(429, "FreeUsageLimitError"))
        assertTrue(OpenCodeGateway.isQuotaLimit(200, "free usage limit reached"))
        assertFalse(OpenCodeGateway.isQuotaLimit(200, "ok"))
        assertTrue(OpenCodeGateway.isModelUnavailable(400, "Upstream request failed: Model is unavailable."))
        assertFalse(OpenCodeGateway.isModelUnavailable(429, "FreeUsageLimitError"))
    }

    @Test
    fun classifierMapsGatewayErrorsToQuotaAndModelNotFound() {
        val quota = AiErrorClassifier.classify(
            rawMessage = "FreeUsageLimitError",
            httpCode = 429,
            retryAfterHeader = "3600",
            providerName = "OpenCode Native (Arcode Models)"
        )
        assertEquals(AiErrorKind.QUOTA_EXHAUSTED, quota.kind)
        assertTrue(quota.isProviderQuota)
        assertTrue(quota.userMessage.contains("Free usage resets at"))
        assertEquals(3600, quota.retryAfterSeconds)

        val gone = AiErrorClassifier.classify(
            rawMessage = "Upstream request failed: Model is unavailable.",
            httpCode = 400,
            providerName = "OpenCode Native (Arcode Models)"
        )
        assertEquals(AiErrorKind.MODEL_NOT_FOUND, gone.kind)
        assertFalse(gone.isProviderQuota)
    }

    @Test
    fun allOriginalThemesLoaded() {
        assertEquals(36, ArcodeThemes.all.size)
        assertEquals("oc-2", ArcodeThemes.findById("oc-2").id)
        assertEquals("tokyonight", ArcodeThemes.findById("tokyonight").id)
        assertEquals("catppuccin", ArcodeThemes.findById("catppuccin").id)
        assertEquals("vesper", ArcodeThemes.findById("vesper").id)
    }

    @Test
    fun toolCallParserExtractsAndStrips() {
        val raw = "Let me check.\n<arcode_tool name=\"read_file\">{\"path\":\"src/main.kt\"}</arcode_tool>\nDone."
        val calls = ToolCallParser.extract(raw)
        assertEquals(1, calls.size)
        assertEquals("read_file", calls.first().toolName)
        assertFalse(ToolCallParser.stripToolBlocks(raw).contains("arcode_tool"))
    }

    @Test
    fun secretRedactorMasksKeys() {
        val input = "token=ghp_" + "1234567890abcdefghij1234567890 and key=sk-1234567890abcdefghij"
        val out = SecretRedactor.redact(input)
        assertFalse(out.contains("ghp_1234567890"))
        assertFalse(out.contains("sk-1234567890"))
        assertTrue(out.contains("[REDACTED_SECRET]"))
    }

    @Test
    fun diffEngineDetectsAddRemove() {
        val diff = DiffEngine.compute("a\nb\nc", "a\nx\nc")
        assertTrue(diff.any { it.kind == DiffLineKind.REMOVED && it.text == "b" })
        assertTrue(diff.any { it.kind == DiffLineKind.ADDED && it.text == "x" })
        assertTrue(diff.any { it.kind == DiffLineKind.CONTEXT && it.text == "a" })
    }

    @Test
    fun workspaceToolsBlocksPathTraversal() {
        val root = createTempDirectory("arcode-test").toFile()
        try {
            val res = WorkspaceTools.execute(root, "read_file", "{\"path\":\"../../etc/passwd\"}")
            assertFalse(res.ok)
            assertTrue(res.output.contains("Blocked"))
            val writeOk = WorkspaceTools.execute(root, "write_file", "{\"path\":\"src/a.txt\",\"content\":\"hello\"}")
            assertTrue(writeOk.ok)
            assertEquals("hello", File(root, "src/a.txt").readText())
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun errorClassifierSeparatesCloudQuotaFromLocalCounters() {
        val quota = com.example.engine.AiErrorClassifier.classify(
            rawMessage = "Free usage limit reached",
            httpCode = 429,
            retryAfterHeader = "120",
            providerName = "OpenCode Native"
        )
        assertEquals(com.example.engine.AiErrorKind.QUOTA_EXHAUSTED, quota.kind)
        assertTrue(quota.isProviderQuota)
        assertTrue(quota.shouldFallbackToLocal)
        assertEquals(120, quota.retryAfterSeconds)
        assertTrue(quota.userMessage.contains("Free limit reached"))
        assertTrue(quota.userMessage.contains("Free usage resets at"))
    }

    @Test
    fun errorClassifierHandlesRateLimitAndPreventsLocalFallbackLoop() {
        val rate = com.example.engine.AiErrorClassifier.classify(
            rawMessage = "Too many requests",
            httpCode = 429,
            retryAfterHeader = "90",
            providerName = "OpenRouter"
        )
        assertEquals(com.example.engine.AiErrorKind.RATE_LIMITED, rate.kind)
        assertTrue(rate.shouldFallbackToLocal)
        assertEquals(90, rate.retryAfterSeconds)

        val localMissing = com.example.engine.AiErrorClassifier.classify(
            rawMessage = "Offline model file missing",
            providerName = "Local AI",
            isLocalProvider = true
        )
        assertEquals(com.example.engine.AiErrorKind.LOCAL_UNREADY, localMissing.kind)
        assertFalse(localMissing.shouldFallbackToLocal)
    }

    @Test
    fun localModelCatalogHasValidOfflineLiteRtUrls() {
        val models = com.example.engine.LocalModelCatalog.builtIn
        assertTrue(models.size >= 5)
        assertEquals(models.size, models.map { it.id }.distinct().size)
        assertEquals(models.size, models.map { it.fileName.lowercase() }.distinct().size)
        models.forEach { m ->
            assertTrue(m.downloadUrl.startsWith("https://huggingface.co/litert-community/"))
            assertTrue(m.fileName.endsWith(".litertlm"))
            assertTrue(m.minValidBytes > 0L)
            assertTrue(m.approxSizeBytes >= m.minValidBytes)
        }
    }
}
