"""Records the call (caller left, agent right) as Ogg Opus and hands it to our Worker when the call ends.

Encoded a second at a time on its own thread, so there is no pause at hang-up and no stall in the audio. The
container has no keys or storage of its own: it POSTs the file to http://ai.internal/recording.
"""

import asyncio
import io
from concurrent.futures import ThreadPoolExecutor

import aiohttp
import soundfile as sf
from loguru import logger

from pipecat.processors.audio.audio_buffer_processor import AudioBufferProcessor


class Recorder:
    def __init__(self, call_rate: int):
        rate = 48000 if call_rate == 32000 else call_rate  # Opus has no 32 kHz mode
        self._file = io.BytesIO()
        self._sound = sf.SoundFile(self._file, "w", rate, 2, format="OGG", subtype="OPUS")
        self.started = False  # an unanswered call has nothing to keep
        self._thread = ThreadPoolExecutor(max_workers=1)  # one writer, so chunks stay in order
        self.processor = AudioBufferProcessor(
            sample_rate=rate, num_channels=2, buffer_size=rate * 2
        )

        @self.processor.event_handler("on_audio_data")
        async def on_audio(_processor, audio: bytes, _rate: int, _channels: int):
            if audio:
                self._thread.submit(self._sound.buffer_write, bytes(audio), "int16")

    async def start(self):
        self.started = True
        await self.processor.start_recording()

    async def upload(self, http: aiohttp.ClientSession, ai_base: str):
        """Call once the pipeline has finished (which also waits for its event handlers)."""
        await self.processor.cleanup()
        await asyncio.get_running_loop().run_in_executor(self._thread, self._sound.close)
        data = self._file.getvalue()
        if not self.started:
            return
        try:
            async with http.post(f"{ai_base}/recording", data=data, headers={"content-type": "audio/ogg"}) as r:
                r.raise_for_status()
            logger.info(f"Recording uploaded, {len(data)} bytes")
        except Exception as e:  # noqa: BLE001 - the call is over either way
            logger.error(f"Recording upload failed: {type(e).__name__}: {e}")
