"""`?turns=smart`: the container decides the turns, with Silero VAD and Smart Turn v3, and the STT only transcribes.

Both are ONNX models run by onnxruntime. They are loaded once, at start-up, which this one-call server can afford.
"""

import time

import numpy as np

from pipecat.audio.turn.smart_turn.local_smart_turn_v3 import LocalSmartTurnAnalyzerV3
from pipecat.audio.utils import create_stream_resampler
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.frames.frames import Frame, InputAudioRawFrame
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor

RATE = 16000  # what Silero takes (or 8000)
decisions: list[dict] = []  # each Smart Turn run, for the Worker's log

vad: SileroVADAnalyzer
turn: LocalSmartTurnAnalyzerV3


def load() -> dict:
    """Load both models and time one run of each. Raises if either can't, before /health answers."""
    global vad, turn
    started = time.perf_counter()
    vad, turn = SileroVADAnalyzer(), LocalSmartTurnAnalyzerV3()
    loaded = time.perf_counter()
    predict = turn._predict_endpoint

    def logged(audio):
        before = time.perf_counter()
        result = predict(audio)
        decisions.append({
            "at": round(time.time(), 2),
            "complete": result["prediction"],
            "probability": round(result["probability"], 3),
            "ms": round((time.perf_counter() - before) * 1000),
        })
        return result

    vad.set_sample_rate(RATE)
    vad.voice_confidence(bytes(vad.num_frames_required() * 2))
    silero = time.perf_counter()
    predict(np.zeros(RATE * 3, dtype=np.float32))
    turn._predict_endpoint = logged
    return {
        "load_ms": round((loaded - started) * 1000),
        "silero_ms": round((silero - loaded) * 1000, 2),
        "smart_turn_ms": round((time.perf_counter() - silero) * 1000),
    }


class Downsample(FrameProcessor):
    """Caller audio to 16 kHz for Silero, Smart Turn and the STT, whatever rate the call is."""

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self._resampler = create_stream_resampler()

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, InputAudioRawFrame) and frame.sample_rate != RATE:
            audio = await self._resampler.resample(frame.audio, frame.sample_rate, RATE)
            if audio:
                await self.push_frame(InputAudioRawFrame(audio=audio, sample_rate=RATE, num_channels=1), direction)
            return
        await self.push_frame(frame, direction)
