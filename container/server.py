"""One Pipecat server for one call (see ../CONTRACT.md).

Durable Object -> GET /call WebSocket -> this process -> Pipecat pipeline -> our Worker at AI_BASE (STT, LLM, TTS, tools)

It accepts a single call, runs one pipeline for it, and exits.
"""

import asyncio
import os
import sys
import threading

import aiohttp
import uvicorn
from fastapi import FastAPI, WebSocket
from loguru import logger

from pipecat.frames.frames import EndFrame, InputAudioRawFrame, InterruptionFrame, TTSSpeakFrame
from pipecat.pipeline.worker import PipelineWorker
from pipecat.transports.websocket.fastapi import FastAPIWebsocketParams, FastAPIWebsocketTransport
from pipecat.workers.runner import WorkerRunner

# Imported here, not when the call arrives, so /health only answers once a call can start straight away.
import noise_suppression
import turns
from pipeline import build_pipeline
from recording import Recorder
from serializer import PcmSerializer, session_ending

AI_BASE = os.environ.get("AI_BASE", "http://ai.internal").rstrip("/")
PORT = int(os.environ.get("PORT", "8080"))
# The rates Deepgram Aura can produce as linear16, so nothing here ever resamples.
SAMPLE_RATES = (8000, 16000, 24000, 32000, 48000)
GOODBYE_MAX_SECS = 20  # to say `time_up`, before the call is cut anyway
EXIT_MAX_SECS = 10  # to tear down, before the process is killed anyway
ANSWER_MAX_SECS = 45  # a held call (?hold=1) that is never answered ends itself

logger.remove()
logger.add(sys.stderr, level=os.environ.get("LOG_LEVEL", "INFO"), diagnose=False)

app = FastAPI()
denoiser_report: dict = {}
turns_report: dict = {}
server: uvicorn.Server
call_taken = False


@app.get("/health")
async def health():
    return {"status": "ok", "call_taken": call_taken, "rnnoise_go": denoiser_report, "turn_models": turns_report}


@app.websocket("/call")
async def call(websocket: WebSocket):
    global call_taken
    try:
        rate = int(websocket.query_params.get("rate", "48000"))  # the caller's audio
        out_rate = int(websocket.query_params.get("out_rate", rate))  # ours, if it differs
    except ValueError:
        rate = out_rate = 0
    # Closing before accepting refuses the upgrade with a 403.
    if call_taken or rate not in SAMPLE_RATES or out_rate not in SAMPLE_RATES:
        logger.warning(f"Refused a call (taken={call_taken}, rate={rate})")
        await websocket.close()
        return
    call_taken = True  # nothing awaited since the check: a second caller can't get in between
    denoise = websocket.query_params.get("denoise", "1") != "0"  # ?denoise=0 to compare without it
    smart = websocket.query_params.get("turns") == "smart"  # Silero + Smart Turn here, instead of Flux's turns
    record = websocket.query_params.get("record", "1") != "0"
    hold = websocket.query_params.get("hold") == "1"  # wait for `start` before greeting (the call isn't answered yet)

    try:
        await websocket.accept()
        await run_call(websocket, rate, out_rate, denoise, smart, record, hold)
    except Exception:  # noqa: BLE001 - whatever happened, the call is over and the process must exit
        logger.exception("Call failed")
        try:
            await websocket.send_text(session_ending("error"))
            await websocket.close(code=1011)
        except Exception:  # noqa: BLE001 - already closed
            pass
    finally:
        logger.info("Call over, exiting")
        exit_soon()


async def run_call(websocket: WebSocket, rate: int, out_rate: int, denoise: bool, smart: bool, record: bool, hold: bool):
    # Short connect timeout, no total: a long sentence streams for as long as it takes.
    timeout = aiohttp.ClientTimeout(total=None, sock_connect=5, sock_read=15)
    async with aiohttp.ClientSession(timeout=timeout) as http:
        async with http.get(f"{AI_BASE}/session") as r:
            r.raise_for_status()
            session = await r.json(content_type=None)

        answered, ready = asyncio.Event(), asyncio.Event()

        async def on_start():
            answered.set()

        async def feed_silence():
            """Flux stops transcribing if no audio arrives for a few seconds, so give it silence until the answer."""
            silence = bytes(rate // 10 * 2)  # 100 ms
            while not answered.is_set():
                await worker.queue_frame(InputAudioRawFrame(audio=silence, sample_rate=rate, num_channels=1))
                await asyncio.sleep(0.1)

        silence_task = None

        async def on_ready():
            nonlocal silence_task
            ready.set()
            silence_task = asyncio.create_task(feed_silence())
            await websocket.send_text('{"type":"ready"}')

        transport = FastAPIWebsocketTransport(
            websocket=websocket,
            params=FastAPIWebsocketParams(
                audio_in_enabled=True,
                audio_out_enabled=True,
                audio_out_end_silence_secs=0,  # default 2: silence before we hang up
                serializer=PcmSerializer(rate, on_start if hold else None),
            ),
        )
        recorder = Recorder(out_rate) if record else None
        worker = build_pipeline(
            transport, session, http, AI_BASE, rate, denoise, smart, recorder, on_ready if hold else None, out_rate
        )

        @transport.event_handler("on_client_disconnected")
        async def on_client_disconnected(_transport, _websocket):
            logger.info("Caller hung up")
            await worker.cancel(reason="caller_hangup")

        async def call_clock():
            """A held call starts (greeting, recording, time limit) when it is both ready and answered."""
            if hold:
                try:
                    async with asyncio.timeout(ANSWER_MAX_SECS):
                        await answered.wait()
                        await ready.wait()  # `start` may arrive first
                except TimeoutError:
                    logger.warning("Never answered")
                    await worker.queue_frame(EndFrame(reason="not_answered"))
                    return
                await worker.begin()
            await end_when_time_is_up(worker, session)

        timer = asyncio.create_task(call_clock())
        try:
            runner = WorkerRunner(handle_sigint=False)
            await runner.add_workers(worker)
            await runner.run()
        finally:
            timer.cancel()
            if silence_task:
                silence_task.cancel()
            if turns.decisions:
                try:
                    await http.post(f"{AI_BASE}/log", json={"smart_turn": turns.decisions})
                except Exception as e:  # noqa: BLE001 - only a log line
                    logger.warning(f"Could not send turn decisions: {e}")
            if recorder:
                await recorder.upload(http, AI_BASE)


async def end_when_time_is_up(worker: PipelineWorker, session: dict):
    await asyncio.sleep(session["max_call_seconds"])
    logger.info("Time is up")
    goodbye = TTSSpeakFrame(session["time_up"])
    goodbye.interruptible = False
    # Cut off whatever is being said or generated, or it would play before the goodbye.
    await worker.queue_frames([InterruptionFrame(), goodbye, EndFrame(reason="time_up")])
    await asyncio.sleep(GOODBYE_MAX_SECS)
    logger.warning("The goodbye did not finish, cutting the call")
    await worker.cancel(reason="time_up")


def exit_soon():
    server.should_exit = True
    # A stuck connection or thread must not keep a finished container running (and billed).
    killer = threading.Timer(EXIT_MAX_SECS, os._exit, args=(1,))
    killer.daemon = True
    killer.start()


if __name__ == "__main__":
    denoiser_report.update(noise_suppression.self_test(SAMPLE_RATES))  # before /health can answer
    logger.info(f"rnnoise-go: {denoiser_report}")
    turns_report.update(turns.load())
    logger.info(f"Turn models: {turns_report}")
    server = uvicorn.Server(
        uvicorn.Config(
            app,
            host="0.0.0.0",
            port=PORT,
            log_level="warning",
            timeout_graceful_shutdown=3,
            ws_per_message_deflate=False,  # PCM doesn't compress, and the CPU is small
            # No keepalive pings: a peer or proxy that doesn't answer them would lose the call after 40 s, and
            # max_call_seconds already limits how long a dead connection can last.
            ws_ping_interval=None,
        )
    )
    logger.info(f"Ready for one call on :{PORT} (AI at {AI_BASE})")
    server.run()
