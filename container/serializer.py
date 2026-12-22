"""Raw PCM serializer for the caller's WebSocket (see ../CONTRACT.md).

Binary frames are mono s16le PCM at the call's rate, both ways: no base64, no headers, no resampling.
Text frames: `clear` (caller barged in) and `session.ending` (we are about to close) from us; with `?hold=1`, we
also send `ready` and wait for the caller's side to send `start` once it has answered the call.
"""

import json

from pipecat.frames.frames import (
    CancelFrame,
    EndFrame,
    Frame,
    InputAudioRawFrame,
    InterruptionFrame,
    OutputAudioRawFrame,
)
from pipecat.serializers.base_serializer import FrameSerializer

import noise_suppression


def session_ending(reason: str) -> str:
    message = {"type": "session.ending", "reason": reason}
    if noise_suppression.last_error:
        message["noise_suppression_error"] = noise_suppression.last_error
    return json.dumps(message)


def _type(text: str) -> str | None:
    try:
        return json.loads(text).get("type")
    except (ValueError, AttributeError):
        return None


class PcmSerializer(FrameSerializer):
    def __init__(self, sample_rate: int, on_start=None):
        """With on_start, the call is held: caller audio is dropped until a `start` message, which calls it once."""
        super().__init__()
        self._sample_rate = sample_rate
        self._on_start = on_start

    async def serialize(self, frame: Frame) -> str | bytes | None:
        if isinstance(frame, OutputAudioRawFrame):
            return bytes(frame.audio)
        if isinstance(frame, InterruptionFrame):
            return json.dumps({"type": "clear"})
        # The output transport writes these after its last audio and right before it closes the socket.
        if isinstance(frame, (EndFrame, CancelFrame)):
            return session_ending(str(frame.reason or "ended"))
        return None

    async def deserialize(self, data: str | bytes) -> Frame | None:
        if isinstance(data, str):
            if self._on_start and _type(data) == "start":
                on_start, self._on_start = self._on_start, None  # only once
                await on_start()
            return None
        if not data or self._on_start:  # nothing is heard before the call is answered
            return None
        return InputAudioRawFrame(audio=data, num_channels=1, sample_rate=self._sample_rate)
