/** Text-to-speech settings shared by everything that talks to a caller. */

export const TTS = "@cf/deepgram/aura-2-en";
export const VOICE = "draco"; // British male (en-gb), warm baritone. Pandora is the British female.

// Audio we send to the ingest adapters: 48 kHz mono s16le (the adapter wants stereo, see packet.ts), in 20 ms frames.
export const RATE = 48_000;
export const FRAME_MS = 20;
export const FRAME_SAMPLES = (RATE * FRAME_MS) / 1000; // 960
export const FRAME_MONO_BYTES = FRAME_SAMPLES * 2;
