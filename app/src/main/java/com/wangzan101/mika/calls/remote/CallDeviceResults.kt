package com.wangzan101.mika.calls.remote

import com.wangzan101.mika.calls.CallRecord
import com.wangzan101.mika.calls.CallSummary
import com.wangzan101.mika.calls.CallSummaryEngine
import com.wangzan101.mika.calls.CallSummaryItem
import com.wangzan101.mika.calls.CallSummarySettings
import com.wangzan101.mika.calls.CallSummaryStatus
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.*

/** Final text depends on real call completion, not the independent recording archive job. */
internal suspend fun awaitDeviceCallRecord(workId: String?, history: StateFlow<List<CallRecord>>): CallRecord? {
    if (workId == null) return null
    return withTimeoutOrNull(20_000L) { history.first { records -> records.any { it.id == workId } }.first { it.id == workId } }
}

internal fun availableDeviceRecordings(history: Flow<List<CallRecord>>): Flow<Set<String>> =
    history.map { records -> records.mapNotNull { record -> record.recording?.id?.takeIf { !record.recordingPending } }.toSet() }
        .distinctUntilChanged()

internal const val REMOTE_SUMMARY_WINDOW_MS = 45_000L
internal const val REMOTE_SUMMARY_PHASE = "summary_ready"

/** An independently verifiable summary of saved excerpts; no provider account ID or key leaves the phone. */
private fun CallSummary.toRemoteJson(): JsonObject = buildJsonObject {
    put("model", model)
    put("generated_at_ms", generatedAtMs)
    fun group(name: String, items: List<CallSummaryItem>) = putJsonArray(name) {
        items.forEach { item ->
            addJsonObject {
                put("text", item.text)
                putJsonArray("evidence") {
                    item.evidence.forEach {
                        addJsonObject { put("line_id", it.lineId); put("quote", it.quote) }
                    }
                }
            }
        }
    }
    group("highlights", highlights)
    group("confirmed", confirmed)
    group("follow_ups", followUps)
    group("unknowns", unknowns)
}

private fun remoteSummaryFor(record: CallRecord?): JsonObject? {
    val summary = record?.summary ?: return null
    return try {
        CallSummaryEngine.validate(summary, record)
        summary.toRemoteJson().takeIf { it.toString().toByteArray().size <= 25_000 }
    } catch (_: IllegalArgumentException) { null }
}

internal fun remoteSummaryStatus(status: String, summary: JsonObject? = null): JsonObject = buildJsonObject {
    put("summary_status", status)
    summary?.let { put("call_summary", it) }
}

internal fun completedDeviceCallResult(snapshot: RemoteCallSnapshot, record: CallRecord?, autoSummary: Boolean): JsonObject {
    val summaryStatus = when {
        !snapshot.carrierEnded || snapshot.callId == null || snapshot.workId == null -> remoteSummaryStatus("unavailable")
        !autoSummary -> remoteSummaryStatus("not_requested")
        record == null || record.transcript.none { it.text.isNotBlank() } -> remoteSummaryStatus("unavailable")
        else -> remoteSummaryFor(record)?.let { remoteSummaryStatus("ready", it) } ?: remoteSummaryStatus("pending")
    }
    return buildJsonObject {
        put("reason", snapshot.reason ?: record?.result ?: "任务已结束")
        put("outcome", "needs_review")
        put("summary", if (snapshot.carrierEnded) "Android 已确认电话结束；任务办理结果请核对通话总结和转写" else "AI 任务已结束，运营商通话结束未确认")
        summaryStatus.forEach { (key, value) -> put(key, value) }
        putJsonArray("transcript") {
            // Keep original line numbers even if a pathological escaped transcript exceeds the wire budget.
            var budget = 32_000
            record?.transcript?.forEachIndexed { index, line ->
                if (line.text.isNotBlank()) {
                    val row = buildJsonObject { put("line_id", index + 1); put("role", line.role); put("text", line.text) }
                    val size = row.toString().toByteArray().size + 1
                    if (size <= budget) { add(row); budget -= size }
                }
            }
        }
    }
}

/** Wait for generation locally without delaying the carrier-ended event. A timeout never invents a summary. */
internal suspend fun awaitRemoteCallSummary(workId: String, history: StateFlow<List<CallRecord>>,
    states: StateFlow<Map<String, CallSummaryStatus>>, settings: StateFlow<CallSummarySettings>,
    remainingMs: Long): JsonObject = withTimeoutOrNull(remainingMs) {
    combine(history, states, settings) { records, statuses, config ->
        val record = records.firstOrNull { it.id == workId }
        val status = statuses[workId]
        val summary = remoteSummaryFor(record)
        when {
            !config.autoGenerate -> remoteSummaryStatus("unavailable")
            summary != null -> remoteSummaryStatus("ready", summary)
            record?.summary != null -> remoteSummaryStatus("failed")
            status == CallSummaryStatus.UNCONFIGURED || status == CallSummaryStatus.EMPTY -> remoteSummaryStatus("unavailable")
            status != null && status != CallSummaryStatus.RUNNING && status != CallSummaryStatus.BUSY -> remoteSummaryStatus("failed")
            else -> null
        }
    }.first { it != null }
} ?: remoteSummaryStatus("unavailable")

/** Keep the exact final facts until a durable commit succeeds. No dial or network operation lives here.
 * Three local attempts per trigger, six per explicit enable; reconnect only spends the remaining budget.
 */
internal class PendingDeviceCallResult(val snapshot: RemoteCallSnapshot, val result: JsonObject) {
    init { require(snapshot.terminal && snapshot.workFinished) }
    private val lock = Mutex()
    private var attempts = 0
    var delivered: Boolean = false
        private set

    /** Only the visible user enable action may replenish attempts; background restore/reconnect may not. */
    suspend fun resetForExplicitEnable(): Unit = lock.withLock {
        if (!delivered) attempts = 0
    }

    suspend fun deliver(persist: suspend (RemoteCallSnapshot, JsonObject) -> Unit): Boolean = lock.withLock {
        if (delivered) return@withLock true
        repeat(3) { burst ->
            if (attempts >= 6) return@withLock false
            currentCoroutineContext().ensureActive()
            attempts++
            try {
                persist(snapshot, result)
                delivered = true
                return@withLock true
            } catch (canceled: CancellationException) { throw canceled }
            catch (_: Exception) { /* Retain the immutable result; bounded retries only. */ }
            if (burst < 2 && attempts < 6) delay(250L * (burst + 1))
        }
        false
    }
}

/** Both completion and progress failures are contained; external cancellation remains cancellation. */
internal suspend fun observeDeviceCall(
    state: StateFlow<RemoteCallSnapshot>,
    onProgress: suspend (RemoteCallSnapshot) -> Unit,
    onCompleted: suspend (RemoteCallSnapshot) -> Unit,
    onFailure: () -> Unit,
) {
    try {
        val terminal = state.onEach {
            if (!it.terminal) {
                try { onProgress(it) }
                catch (canceled: CancellationException) { throw canceled }
                catch (_: Exception) { onFailure() }
            }
        }.first { it.terminal && it.workFinished }
        onCompleted(terminal)
    } catch (canceled: CancellationException) { throw canceled }
    catch (_: Exception) { onFailure() }
}
