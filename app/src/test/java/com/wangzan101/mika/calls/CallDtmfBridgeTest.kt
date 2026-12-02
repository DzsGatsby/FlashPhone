package com.wangzan101.mika.calls

import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.serialization.json.*
import okhttp3.*
import okio.ByteString
import org.junit.Assert.*
import org.junit.Test

class CallDtmfBridgeTest {
    @Test fun `two menu turns route simulated model choices to the phone tone executor in order`() = runBlocking {
        val fixture = Fixture()
        val transcripts = Channel<Pair<String, String>>(4)
        val tones = mutableListOf<String>()
        val executor = CallDtmfExecutor()
        val budget = CallDtmfBudget()
        val job = launch {
            fixture.bridge.run(fixture.session, "", null, { role, text -> check(transcripts.trySend(role to text).isSuccess) },
                sendDtmf = { digits ->
                    executor.send(digits, { true }, { tones += "play:$it" }, { tones += "stop" }, budget)
                })
        }
        try {
            withTimeout(4_000) {
                val menu = listOf("For store hours press 2." to '2', "For Sunday hours press 1." to '1')
                for ((index, turn) in menu.withIndex()) {
                    val (prompt, digit) = turn
                    fixture.menu("menu-$index", prompt)
                    assertEquals("caller" to prompt, transcripts.receive())
                    assertEquals(index * 2, tones.size) // Transcription alone never sends keys.
                    // Stand in for the remote model's decision; no network or carrier is used.
                    fixture.request("choose-$index", digit.toString())
                    val reply = fixture.results.receive()
                    assertEquals("choose-$index", reply["call_id"]!!.jsonPrimitive.content)
                    assertEquals("submitted", result(reply)["status"]!!.jsonPrimitive.content)
                    assertEquals(1, result(reply)["sent_digits"]!!.jsonPrimitive.int)
                    assertFalse(result(reply)["remote_confirmed"]!!.jsonPrimitive.boolean)
                }
                fixture.menu("answer", "We open Sunday at nine.")
                assertEquals("caller" to "We open Sunday at nine.", transcripts.receive())
                assertEquals(listOf("play:2", "stop", "play:1", "stop"), tones)
            }
        } finally { job.cancelAndJoin(); fixture.close() }
    }

    @Test fun `key execution leaves audio responsive and rejects simultaneous requests without sending twice`() = runBlocking {
        val fixture = Fixture()
        val started = CompletableDeferred<Unit>()
        val finish = CompletableDeferred<Unit>()
        val digits = mutableListOf<String>()
        val job = launch {
            fixture.bridge.run(fixture.session, "", null, { _, _ -> }, sendDtmf = {
                digits += it; started.complete(Unit); finish.await()
                CallDtmfResult("submitted", it.length, it.length)
            })
        }
        try {
            withTimeout(4_000) {
                fixture.request("key1", "1#")
                started.await()
                fixture.receive("""{"type":"response.output_audio.delta","response_id":"reply","delta":"AQI="}""")
                assertArrayEquals(byteArrayOf(1, 2), fixture.audio.receive())
                fixture.request("key2", "0")
                val busy = fixture.results.receive()
                assertEquals("key2", busy["call_id"]!!.jsonPrimitive.content)
                assertEquals("busy", result(busy)["status"]!!.jsonPrimitive.content)
                finish.complete(Unit)
                val done = fixture.results.receive()
                assertEquals("key1", done["call_id"]!!.jsonPrimitive.content)
                assertEquals("submitted", result(done)["status"]!!.jsonPrimitive.content)
                assertEquals(2, result(done)["sent_digits"]!!.jsonPrimitive.int)
                assertFalse(result(done)["remote_confirmed"]!!.jsonPrimitive.boolean)
                assertFalse(result(done).toString().contains("1#"))
                assertEquals(listOf("1#"), digits)
            }
        } finally { job.cancelAndJoin(); fixture.close() }
    }

    @Test fun `ending the media bridge cancels pending keys and never sends a success result`() = runBlocking {
        val fixture = Fixture()
        val started = CompletableDeferred<Unit>()
        val stopped = CompletableDeferred<Unit>()
        val job = launch {
            fixture.bridge.run(fixture.session, "", null, { _, _ -> }, sendDtmf = {
                try { started.complete(Unit); awaitCancellation() }
                finally { stopped.complete(Unit) }
            })
        }
        try {
            withTimeout(4_000) {
                fixture.request("pending", "123#")
                started.await()
                job.cancelAndJoin()
                stopped.await()
                assertTrue(fixture.results.tryReceive().isFailure)
                assertTrue(fixture.capture.closed.count == 0L)
            }
        } finally { job.cancelAndJoin(); fixture.close() }
    }

    private fun result(item: JsonObject): JsonObject = Json.parseToJsonElement(
        item["content"]!!.jsonArray.single().jsonObject["text"]!!.jsonPrimitive.content,
    ).jsonObject

    private class Capture : InputStream() {
        val closed = CountDownLatch(1)
        override fun read(): Int {
            check(closed.await(5, TimeUnit.SECONDS))
            throw IOException("closed")
        }
        override fun close() { closed.countDown() }
    }

    private class Fixture {
        val results = Channel<JsonObject>(16)
        val audio = Channel<ByteArray>(16)
        val capture = Capture()
        val session = VolcRealtimeSession(VolcRealtimeConfig(enablePhoneDtmf = true), closeTimeoutMs = 100L)
        private val socket = object : WebSocket {
            override fun request() = Request.Builder().url("https://localhost/").build()
            override fun queueSize() = 0L
            override fun send(text: String): Boolean {
                val frame = Json.parseToJsonElement(text).jsonObject
                if (frame["type"]?.jsonPrimitive?.content == "conversation.item.create")
                    frame["items"]!!.jsonArray.forEach { check(results.trySend(it.jsonObject).isSuccess) }
                return true
            }
            override fun send(bytes: ByteString) = true
            override fun close(code: Int, reason: String?) = true
            override fun cancel() = Unit
        }
        val bridge = CallPcmBridge(capture, object : OutputStream() {
            override fun write(value: Int) = error("block only")
            override fun write(bytes: ByteArray, offset: Int, count: Int) {
                check(audio.trySend(bytes.copyOfRange(offset, offset + count)).isSuccess)
            }
        }) { true }
        init {
            session.listener.onOpen(socket, Response.Builder().request(socket.request()).protocol(Protocol.HTTP_1_1)
                .code(101).message("Switching Protocols").build())
            receive("""{"type":"session.created"}""")
            receive("""{"type":"session.updated"}""")
        }
        fun receive(frame: String) = session.listener.onMessage(socket, frame)
        fun menu(id: String, text: String) {
            receive(buildJsonObject {
                put("type", "conversation.item.input_audio_transcription.started"); put("item_id", id)
            }.toString())
            receive(buildJsonObject {
                put("type", "conversation.item.input_audio_transcription.completed")
                put("item_id", id); put("transcript", text)
            }.toString())
        }
        fun request(id: String, digits: String) = receive(buildJsonObject {
            put("type", "response.function_call_arguments.done")
            putJsonArray("items") { addJsonObject {
                put("call_id", id); put("name", "send_dtmf")
                put("arguments", buildJsonObject { put("digits", digits) }.toString())
            } }
        }.toString())
        fun close() { session.close(); capture.close() }
    }
}
