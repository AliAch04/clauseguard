package com.example.myapplication.ai

import android.graphics.Bitmap
import com.google.firebase.Firebase
import com.google.firebase.ai.InferenceMode
import com.google.firebase.ai.OnDeviceConfig
import com.google.firebase.ai.ai
import com.google.firebase.ai.type.GenerativeBackend
import com.google.firebase.ai.type.PublicPreviewAPI
import com.google.firebase.ai.type.ThinkingLevel
import com.google.firebase.ai.type.content
import com.google.firebase.ai.type.generationConfig
import com.google.firebase.ai.type.thinkingConfig
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.withTimeout

class ClauseGuardAI {

    private val primaryModel = "gemini-3.5-flash-lite"
    private val fallbackModel = "gemini-3.6-flash"

    private val fastConfig = generationConfig {
        thinkingConfig = thinkingConfig {
            thinkingLevel = ThinkingLevel.LOW
        }
    }

    // On-device first, cloud fallback
    @OptIn(PublicPreviewAPI::class)
    private fun hybrid(name: String) = Firebase.ai(backend = GenerativeBackend.googleAI())
        .generativeModel(
            modelName = name,
            generationConfig = fastConfig,

            onDeviceConfig = OnDeviceConfig(mode = InferenceMode.PREFER_ON_DEVICE),
        )

    // Always cloud
    @OptIn(PublicPreviewAPI::class)
    private fun cloudOnly(name: String) = Firebase.ai(backend = GenerativeBackend.googleAI())
        .generativeModel(
            modelName = name,
            generationConfig = fastConfig,
            onDeviceConfig = OnDeviceConfig(mode = InferenceMode.ONLY_IN_CLOUD),
        )

    // Try the primary model; if it fails, try the fallback and report both errors if that fails too
    private suspend fun withFallback(block: suspend (String) -> String): String {
        val firstError: String
        try {
            return "[$primaryModel]\n" + withTimeout(30_000) { block(primaryModel) }
        } catch (e: TimeoutCancellationException) {
            firstError = "timed out after 30s"
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            firstError = "${e.javaClass.simpleName}: ${e.message}"
        }

        try {
            return "[$fallbackModel]\n" + withTimeout(30_000) { block(fallbackModel) }
        } catch (e: TimeoutCancellationException) {
            throw Exception("$primaryModel: $firstError\n\n$fallbackModel: timed out after 30s")
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            throw Exception(
                "$primaryModel: $firstError\n\n" +
                        "$fallbackModel: ${e.javaClass.simpleName}: ${e.message}"
            )
        }
    }

    suspend fun scanClause(clauseText: String? = null, photo: Bitmap? = null): String {
        val prompt = """
            You are ClauseGuard, a contract analyzer.
            Identify red flags (auto-renewals, hidden fees, IP transfer, liability waivers)
            and translate the legalese into plain, concise bullet points.
        """.trimIndent()

        val inputContent = content {
            text(prompt)
            clauseText?.let { text(it) }
            photo?.let { image(it) }
        }

        return withFallback { name ->
            hybrid(name).generateContent(inputContent).text ?: "No analysis returned."
        }
    }

    suspend fun draftCounterProposal(clauseText: String, context: String): String {
        val prompt = """
            Context: $context
            Original Clause:
            "$clauseText"

            Draft a polite, formal redline counter-proposal that protects the signer
            and aligns with standard fair market norms.
        """.trimIndent()

        return withFallback { name ->
            cloudOnly(name).generateContent(prompt).text ?: "Could not generate counter-proposal."
        }
    }
}