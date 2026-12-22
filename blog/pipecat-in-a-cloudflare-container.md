---
title: "One Pipecat server per call, in a Cloudflare Container"
description: "We ran stock Pipecat in a Cloudflare Container, one container per call, with no AI keys and no internet, and swapped Pipecat's RNNoise for our own, built on rnnoise-go."
date: 2026-12-22
# DRAFT. Frontmatter fields are a guess at your blog's format, so adjust to match.
---

*Day 3 of building voice agents on Cloudflare. On day 1 we [put one on the phone](/blog/cloudflare-sip-dial-in-voice-agent),
on day 2 we [added WhatsApp](/blog/whatsapp-calling-into-cloudflare-sfu), and today we move it to [Pipecat](https://www.pipecat.ai).*

At the end of the [WhatsApp post](/blog/whatsapp-calling-into-cloudflare-sfu) we said we wanted to try Pipecat in a
Cloudflare Container. The aim was for Pipecat to carry on using the same Workers AI models as our phone agent (Flux to
hear, phonellm-mini to think and Aura 2 to speak), with no API keys. We did it. Each call gets its own container,
running one Pipecat pipeline, which exits when the caller hangs up.

This is a technical demo, not a production app.

## Why Pipecat?

In our first two posts we built the voice agent by hand: our own loop in a Durable Object, passing audio to Flux, the
words to the LLM and the reply to Aura. It works, but every nicety after that is more code for us to write and look
after.

[Pipecat](https://github.com/pipecat-ai/pipecat) is amazing, and that's why we wanted it here. It does the hard work of making a fantastic voice agent for us:

- **Turn-taking and interruptions.** Talk over the agent and it stops and listens.
- **Fillers.** It can say something while a tool is still running, instead of leaving dead air.
- **Background sound.** Typing noises while it looks something up, so the caller knows it's busy.
- **Quiet callers.** It can notice that someone has gone silent and check they're still there.
- **Everything around the call.** Recording is a processor you drop into the pipeline, and you can swap the speech or
  language model without rewriting the rest.

This experiment uses interruptions, turn handling and recording so far. We haven't added typing noises or our own
fillers yet.

## Why a container, when Pipecat already runs in a Durable Object?

Cloudflare has an [official example](https://github.com/cloudflare/realtime-examples/tree/main/pipecat-voice-agent)
that runs Pipecat inside a Python Durable Object, one per call, and it is a good place to start. But Python Workers run
on Pyodide, which is CPython compiled to WebAssembly. Native packages have to be WebAssembly builds, and Cloudflare's
documentation lists `threading` and `multiprocessing` as not functional. The example ships a patched Pipecat wheel, and
its README says that "local VAD and Smart Turn aren't available".

A container is just Linux. We install Pipecat 1.15.0 from PyPI, unpatched, and we can put native code in the pipeline.
So **we replaced Pipecat's RNNoise noise suppression with our own**, built on
[rnnoise-go](https://github.com/VoiceBlender/rnnoise-go). We haven't tried that in a Python Worker, but from the
WebAssembly rule we don't expect it would load.

## Why one Pipecat per call

Like Cloudflare's example, we give every call its own Pipecat. The reasons we like it:

- **The code is simple.** The server accepts one WebSocket, runs one pipeline and exits. There are no sessions to keep
  apart and no pool to manage.
- **A problem stays in its call.** No shared memory and no noisy neighbours, and a crash ends only that call.
- **Everything is tied to the call.** A Durable Object starts that call's container, and tells our Worker which call
  each AI request and recording came from. The container doesn't get to say.
- **The AI comes through bindings.** The Worker in front of the container calls Workers AI through its binding, so no
  container ever holds a key.
- **Capacity follows the calls.** Another call means another container, up to whatever limit you set, and each one is
  gone when its call ends.

## The shape of it

Pipecat moves into a container, but the models stay where they were, on Workers AI. The container can't use a Worker's
AI binding itself, so it asks a Worker that has it:

![A call arrives over a WebSocket at a Worker and a Durable Object, which starts one container running Pipecat with our RNNoise. The container has no internet and reaches Workers AI only through a Worker that holds the AI binding.](diagrams/pipecat-container.png)

The audio protocol is deliberately dull: binary frames of 16-bit mono PCM both ways, plus two text messages, `clear`
when the caller interrupts and `session.ending` before we hang up.

## Our RNNoise, not Pipecat's

Pipecat ships a noise filter, `RNNoiseFilter`. It uses `pyrnnoise` and runs the model at 48 kHz, so audio at any other
rate is resampled up on the way in and back down on the way out. Phone audio is usually 8 or 16 kHz.

rnnoise-go, [VoiceBlender](https://voiceblender.org)'s Go version of RNNoise, takes 8 kHz and up directly. We wrapped it in three small pieces:

- a cgo bridge that builds it into a C shared library
- a `ctypes` loader, so Python can call it
- a Pipecat processor, placed right after `transport.input()`, so everything downstream hears the cleaned audio

In the pipeline it is one line, and Pipecat itself isn't modified:

```python
Pipeline([transport.input(), NoiseSuppressor(sample_rate), ...])
```

It runs at the call's own rate and adds a fixed 20 ms. Our test calls here were all at 48 kHz, where the stock filter
wouldn't resample either, so they don't show the difference.

## No keys and no internet

The container is started with its internet access off, and one hostname intercepted:

```ts
await container.interceptOutboundHttp(
  "ai.internal",
  this.ctx.exports.AiProxy({ props: { callId: this.ctx.id.name! } }),
);
container.start({ image: container.images.base, instance: "standard-1", enableInternet: false });
```

`AiProxy` is a `WorkerEntrypoint` in our Worker that holds the Workers AI binding. Pipecat's own Deepgram Flux, OpenAI
and Deepgram TTS services are pointed at `http://ai.internal`, with a dummy string where the API key goes. Don't let the
names fool you: "OpenAI" here is only the API format Pipecat speaks, and the model answering is phonellm-mini on Workers
AI. Nothing goes to OpenAI, or to Deepgram's own API. No secret is ever inside the container, and the tools the agent
calls run in the Worker too.

Flux is a WebSocket, and it works through the intercept. **We haven't found that documented**, so treat it as something
we observed rather than something promised.

The Worker has to speak each service's dialect. The part that needed care was the LLM stream: we rebuild each chunk
into the shape OpenAI sends, with one tool call per chunk and text kept separate, because Pipecat 1.15.0 reads only the
first tool call in a chunk.

## Building it on a Mac

Containers need `linux/amd64`, and our Apple Silicon machine can't run amd64 images. So nothing executes in the amd64
stage. Python wheels for the target are fetched in a native stage and copied across, and the Go library is
cross-compiled:

```dockerfile
FROM --platform=$BUILDPLATFORM golang:1.26-bookworm AS rnnoise-go
# ...install gcc-x86-64-linux-gnu, copy the sources...
RUN CGO_ENABLED=1 GOOS=linux GOARCH=$ARCH CC="$(cat /cc)" \
    go build -buildmode=c-shared -o librnnoise_go.so .
```

We delete numba and llvmlite after installing, since nothing here imports them. With onnxruntime (see below) and
rnnoise-go, the image is about 145 MB compressed.

## Recording, with no keys

Pipecat's `AudioBufferProcessor` sits after the output, with the caller on the left channel and the agent on the right.
The audio is encoded to Ogg Opus as the call goes, using the libsndfile that ships inside the `soundfile` wheel. When
the call ends the container POSTs the file to `http://ai.internal/recording`. The Worker knows which call it came from
because the Durable Object set that on the intercept, so the container can't claim to be another one. The file is kept
in that call's Durable Object for a day. No storage keys, and no bucket.

The greeting says the call is being recorded, and that greeting can't be interrupted.

## Swapping the turn detection, as a test

We love Flux: one model transcribes and knows when you've finished, and it stays our default. We swapped it out only as
a test, to show what Pipecat can run once it's in a container.

Add `turns=smart` and the container does the deciding, with Silero VAD and Smart Turn v3 (both ONNX models), while
Nova-3 only transcribes. That they run at all was the point, and Smart Turn took 50 to 105 ms a run on this instance.

Flux did better in our small test. We played a synthetic voice saying "I would like to know the status of", a one second
pause, then "order number three". Smart Turn was confident the caller had finished at the pause, and the agent spoke
over it, in every try. Flux never audibly did. A synthetic voice may not be a fair test of a model that listens to
intonation, so don't read this as a verdict on Smart Turn.

## What we measured

A few scripted calls on a `standard-1` instance. These are observations, not a benchmark.

- A greeting, an order lookup through a tool call, interrupting the agent and the one-minute goodbye all worked.
- First agent audio came roughly 0.5 to 1.2 seconds after the caller stopped talking. On the order question that was
  the filler ("let me check"). In the one call where we timed it, the answer was requested about 4 seconds after the
  caller stopped.
- From connecting to hearing the greeting usually took 3 to 5 seconds on a new container, occasionally longer, and
  9 to 10 seconds on the first call after a deploy. A real caller shouldn't sit through that after you've answered (see
  below).
- rnnoise-go adds a fixed 20 ms, and took about 0.3 ms of CPU for each 20 ms of 48 kHz audio.

**Does noise suppression help?** Yes. We know from experience that it makes voice agents better. Our small test here was
too easy to show it: we made three calls with it and three without, with steady fan-like noise mixed in, and Flux got
the question exactly right all six times. The denoiser was doing its job, taking that noise from an RMS of about 2000 to
24 in a local test. Competing voices, louder noise and 8 kHz phone audio are where we would look next.

## Don't answer until it's ready

A phone line can keep ringing while the container starts. Connect with `hold=1` and the container says `ready` once its
pipeline is up. You then answer the call and send `start`, and only then does it greet, start recording and start the
one-minute clock. In our test calls the greeting began 0.2 to 0.5 seconds after `start`.

There's a catch here. Cloudflare's SIP API lets us accept or reject a call, and we found no way to send audio before
answering (what SIP calls early media), so we can't play our own ringing tone or a "just a moment" while the container
starts. On WhatsApp that doesn't matter, as WhatsApp plays the caller a ring-back tone. On the phone network the carrier
may do the same, but mileage varies. We could answer straight away and play a ring tone ourselves, but then the call is
connected and being paid for, which is exactly what early media is there to avoid.

## What it costs

Estimated from list prices, one minute of call comes to about 2.8 US cents, not counting the phone or WhatsApp side or
the Workers Paid plan.

Most of that you'd be paying anyway for a voice agent on these models, wherever it ran: Aura's speech is about 1.8c and
Flux about 0.8c, with a little for the LLM. The container is at most 0.14c, about a twentieth of the total.

That is a small price for what it buys: **a voice agent that scales horizontally**. Every call brings its own server, so
handling more calls just means starting more containers, with no fleet to size and nothing sitting idle between calls.

## Where next

The interesting part isn't noise suppression as such. It is that the pipeline can now hold anything that runs on Linux:
native denoising, ONNX models, encoding, or your own DSP, with each call in its own box.

The code for the phone and WhatsApp demo, and for the container, is at https://github.com/nimbleape/cloudflare-sip-demo.

Need help with real-time voice? Get in touch.

— Dan and the Nimble Ape team
