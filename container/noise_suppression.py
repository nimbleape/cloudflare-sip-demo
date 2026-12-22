"""RNNoise (rnnoise-go) on the caller's audio, straight after ``transport.input()``.

rnnoise-go runs at the call's own rate (8 kHz and up) and adds a fixed 20 ms.
"""

import random
import time
from array import array

from loguru import logger

from pipecat.frames.frames import Frame, InputAudioRawFrame
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor

from rnnoise_native import RnnoiseGoStream

# Set if the denoiser fails in mid-call. The call carries on with raw audio, and session.ending says so, because the
# container's own logs can't be read on Cloudflare.
last_error: str | None = None


def self_test(rates: tuple[int, ...]) -> dict:
    """Load the library and denoise a second of noise at each rate. Raises if it can't: better no server than one
    that silently passes noise through."""
    rng = random.Random(1)
    report = {}
    for rate in rates:
        stream = RnnoiseGoStream(rate)
        chunk = array("h", (rng.randint(-3000, 3000) for _ in range(rate // 50))).tobytes()  # 20 ms
        started = time.perf_counter()
        out = sum(len(stream.process(chunk)) for _ in range(50))
        ms = (time.perf_counter() - started) * 1000 / 50
        if out != len(chunk) * 50:
            raise RuntimeError(f"rnnoise-go returned {out} bytes for {len(chunk) * 50} at {rate} Hz")
        report[str(rate)] = {"delay_ms": round(stream.delay_ms, 1), "ms_per_20ms_chunk": round(ms, 3)}
        stream.close()
    return report


class NoiseSuppressor(FrameProcessor):
    def __init__(self, sample_rate: int, **kwargs):
        super().__init__(**kwargs)
        self._stream: RnnoiseGoStream | None = RnnoiseGoStream(sample_rate)

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        global last_error
        await super().process_frame(frame, direction)
        if self._stream and isinstance(frame, InputAudioRawFrame) and direction == FrameDirection.DOWNSTREAM:
            try:
                audio = self._stream.process(frame.audio)
            except Exception as e:  # noqa: BLE001 - keep the call, lose the denoising
                logger.error(f"RNNoise failed, passing audio through unchanged: {e}")
                last_error = str(e)
                self._stream = None
            else:
                if audio:  # empty while less than one 10 ms frame has arrived
                    await self.push_frame(
                        InputAudioRawFrame(audio=audio, sample_rate=frame.sample_rate, num_channels=1), direction
                    )
                return
        await self.push_frame(frame, direction)

    async def cleanup(self):
        await super().cleanup()
        if self._stream:
            self._stream.close()
            self._stream = None
