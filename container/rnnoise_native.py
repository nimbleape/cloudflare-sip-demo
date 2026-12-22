"""Native-rate RNNoise via rnnoise-go (VoiceBlender), loaded through ctypes.

Unlike ``RnnoiseStream`` (pyrnnoise), this does not resample to 48 kHz: rnnoise-go
runs at any rate from 8 kHz up, so 8 kHz G.711 audio is denoised at 8 kHz. That
removes the resampler delay and most of the CPU cost; the only added delay is
rnnoise-go's fixed 20 ms.

The Go library is exposed to Python by a small C shared library built from
``rnnoise_go/`` (``rnnoise_go/build.sh``). Set ``RNNOISE_GO_LIB`` to load it from
elsewhere. Raises ``OSError`` / ``RuntimeError`` when it can't be used; the
caller falls back to pyrnnoise.
"""
import ctypes
import os
import sys
from pathlib import Path
from typing import Optional

MIN_SAMPLE_RATE = 8000
_LIB_NAMES = {"darwin": "librnnoise_go.dylib", "win32": "rnnoise_go.dll"}
_lib: Optional[ctypes.CDLL] = None


def _load_library() -> ctypes.CDLL:
    global _lib
    if _lib is not None:
        return _lib
    path = os.environ.get("RNNOISE_GO_LIB") or (
        Path(__file__).resolve().parent / "rnnoise_go" / _LIB_NAMES.get(sys.platform, "librnnoise_go.so")
    )
    lib = ctypes.CDLL(str(path))
    lib.rnn_new.argtypes = [ctypes.c_int, ctypes.c_double, ctypes.c_double, ctypes.c_int]
    lib.rnn_new.restype = ctypes.c_size_t
    lib.rnn_frame_size.argtypes = [ctypes.c_size_t]
    lib.rnn_frame_size.restype = ctypes.c_int
    lib.rnn_delay.argtypes = [ctypes.c_size_t]
    lib.rnn_delay.restype = ctypes.c_int
    lib.rnn_process.argtypes = [ctypes.c_size_t, ctypes.c_void_p, ctypes.c_int]
    lib.rnn_process.restype = ctypes.c_int
    lib.rnn_reset.argtypes = [ctypes.c_size_t]
    lib.rnn_reset.restype = None
    lib.rnn_free.argtypes = [ctypes.c_size_t]
    lib.rnn_free.restype = None
    _lib = lib
    return lib


class RnnoiseGoStream:
    """Streaming int16 mono PCM denoiser. ``process(bytes) -> bytes``.

    Same interface as ``noise_suppression.RnnoiseStream``. Audio is buffered into
    10 ms frames, so ``process`` may return fewer bytes than it was given (or
    none) and a later call returns the rest.
    """

    def __init__(self, sample_rate: int):
        if sample_rate < MIN_SAMPLE_RATE:
            raise RuntimeError(f"rnnoise-go needs a sample rate of at least {MIN_SAMPLE_RATE} Hz, got {sample_rate}")
        self._lib = _load_library()
        self._handle = self._lib.rnn_new(sample_rate, 0.0, 1.0, 0)
        if not self._handle:
            raise RuntimeError(f"rnnoise-go rejected sample rate {sample_rate}")
        self._rate = sample_rate
        self._frame_bytes = self._lib.rnn_frame_size(self._handle) * 2
        self._pending = bytearray()

    @property
    def delay_ms(self) -> float:
        return 1000.0 * self._lib.rnn_delay(self._handle) / self._rate

    def process(self, pcm: bytes) -> bytes:
        self._pending += pcm
        nframes = len(self._pending) // self._frame_bytes
        if nframes == 0:
            return b""
        nbytes = nframes * self._frame_bytes
        buf = bytearray(self._pending[:nbytes])
        del self._pending[:nbytes]
        c_buf = (ctypes.c_char * nbytes).from_buffer(buf)
        rc = self._lib.rnn_process(self._handle, ctypes.addressof(c_buf), nframes)
        del c_buf  # release the buffer export before returning the bytes
        if rc < 0:
            raise RuntimeError("rnnoise-go failed to process audio")
        return bytes(buf)

    def close(self):
        if self._handle:
            self._lib.rnn_free(self._handle)
            self._handle = 0
