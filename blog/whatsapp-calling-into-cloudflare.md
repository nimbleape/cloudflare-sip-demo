---
title: "WhatsApp calls straight into Cloudflare's SFU: one voice agent for the phone and WhatsApp"
description: "We pointed WhatsApp Business Calling at Cloudflare's Realtime SFU with no media bridge, and put it behind the same voice agent as our SIP line. Here is what had to be true for it to work."
date: 2026-12-21
# DRAFT. Frontmatter fields are a guess at your blog's format, so adjust to match.
---

In the [last post](/blog/cloudflare-sip-dial-in-voice-agent) we put a voice agent behind a phone number using Cloudflare's SIP dial-in. This time we added WhatsApp. People can now call the same agent from the WhatsApp app, and the whole thing still runs on Cloudflare: no media server, no Asterisk in the middle, and no WebRTC bridge that we operate.

Both ways in end at one voice agent. A SIP call arrives as an SFU track, a WhatsApp call arrives as an SFU session, and the agent doesn't know which it is talking to.

It did not work first time. This post covers how it is put together, and the three things that stopped WhatsApp audio from connecting. The last of those is worth knowing if you are connecting any third-party WebRTC peer to the SFU.

## The shape of it

```
Phone ─► Twilio ─► Asterisk ─► Cloudflare SIP ─┐
                                               ├─► SFU ─► Worker + Durable Object ─► VoiceAgent
WhatsApp ─► Meta ─► webhook + SDP ─► Worker ───┘                                   (Flux, LLM, Aura)
```

The agent is the same code as before, moved into a transport-agnostic `VoiceAgent` class. It takes 16 kHz mono PCM in (`hear`), plays 48 kHz audio out (`playTo`), does barge-in, and runs the tool loop. The SIP Durable Object and the new WhatsApp Durable Object are thin shells around it. They only know how to get audio to and from their kind of call.

## How WhatsApp calling works

WhatsApp Business Calling is part of Meta's Cloud API. For a call from a user to your business:

1. Meta sends a `calls` webhook with `event: connect` and an SDP **offer**. You verify `X-Hub-Signature-256`, which is a SHA-256 HMAC of the raw body keyed with your app secret.
2. You answer with `POST /{phone-number-id}/calls`. `pre_accept` lets media connect before the call is answered, so the first words aren't clipped. `accept` then picks up the call. Both carry your SDP **answer**, and it has to be identical in the two.
3. Meta sends `terminate` when it ends, and you can `terminate` or `reject` yourself.

You have roughly 30 to 60 seconds to accept. The SDP is plain WebRTC: one audio line, Opus. Meta is the peer, and you are the other end of a PeerConnection.

So the question for us was simple: could the SFU be that other end? Create a session, hand it Meta's offer, send Meta the answer, and let the SFU carry the audio.

```ts
const session = await sfu.newSession();            // POST /sessions/new
const answer = await sfu.publishBidirectional(session, metaOffer, mid, "wa-mic");
await graph.preAccept(callId, answer);
await graph.accept(callId, answer);
```

On paper that is all of it.

## Two-way audio on one line, without renegotiating

WhatsApp gives you a single audio line that is both directions. The SFU normally wants a published track on the way in and a separate subscription on the way out, which means an offer from the SFU and a renegotiation. We didn't want that, because Meta's side has already agreed one line.

The SFU has a way round it. Publish the caller's audio with `bidirectionalMediaStream: true`, so the SFU keeps that line as send and receive. Then pull the agent's audio *into the same line* by naming it `#wa-mic`, the track name with a `#` in front of it:

```ts
// the caller's line, published as "wa-mic"
tracks: [{ location: "local", mid, trackName: "wa-mic", bidirectionalMediaStream: true }]

// later: send the agent's track back down that same line, no renegotiation
tracks: [{ location: "remote", sessionId, trackName: "agent", mid: "#wa-mic", kind: "audio" }]
```

A WebRTC test peer proved that part works. Meta, though, would not connect.

## Why WhatsApp wouldn't connect

We watched real calls fail three different ways. Each failure had a different cause.

**1. Two ICE-lite agents never connect.** Meta's offer says `a=ice-lite`. A lite agent never starts connectivity checks; it only answers them. A normal SFU session also answers `a=ice-lite`. With two lite sides, nobody sends the first check, and a call that Meta accepted without error carries no audio. We confirmed this live, and reported it to Cloudflare.

**2. `thirdparty=true` makes the SFU a full ICE agent.** Cloudflare pointed us at an old example, [`openai-webrtc-relay`](https://github.com/cloudflare/realtime-examples/tree/main/openai-webrtc-relay), which connects the SFU to OpenAI's WebRTC API. It creates the session with a query parameter:

```ts
POST /sessions/new?thirdparty=true
```

That is the "special option". Its README labels the example legacy, and we found no other mention of the flag, so treat it as an undocumented switch that could change. With it, the SFU's answer has no `a=ice-lite` and the SFU runs ICE itself.

**3. The DTLS role was still wrong.** The call connected at the WhatsApp level and stayed up, but there was still no audio, and the SFU reported `Session appears to be disconnected`. The answer said `a=setup:passive`, which makes the SFU the DTLS server. Meta expects the answerer to be `active`, so both sides waited for a handshake the other was never going to start.

By probing the SFU with test offers, we saw that it answered `passive` whenever the offer contained `a=ice-lite`, and `active` when it didn't. So we strip that one line from Meta's offer before the SFU sees it:

```ts
const offerForSfu = metaOffer.replace(/^a=ice-lite\r?\n/gm, "");
```

With `thirdparty=true` the SFU is a full ICE agent, so it still starts the connectivity checks itself. The answer now says `setup:active` and the call carries audio both ways.

That is a workaround rather than a recommendation. We are passing this on to Cloudflare, and the right fix is probably for the SFU to choose its DTLS role the way a full ICE agent should, whatever the offer says about ICE.

## Getting the caller's audio

On the SIP side, the caller was a track we could read through a WebSocket adapter. WhatsApp works the same way: an egress adapter on `wa-mic` streams the caller's audio to the Durable Object.

The format differs. For a SIP call, the adapter gives G.711 at 8 kHz. For a WebRTC track like this one, it gives **48 kHz stereo signed 16-bit PCM**, 3840 bytes per 20 ms frame. We average the two channels and take every three samples down to 16 kHz mono, which is what the speech-to-text expects. The agent's audio goes the other way through an ingest adapter and reaches WhatsApp as Opus.

Two timing details cost us a few calls:

- **The caller's track doesn't exist until media connects.** Creating the egress adapter right after `accept` returns `not_found_track_error` ("retry after it becomes active"). Retry for several seconds. Our first version gave up after one and a half seconds and hung up on the caller.
- **Pulling the agent's track in returns `425` until the PeerConnection is up**, and `invalid_params` for a moment after a new ingest track appears. Retry on both.

## Sharing one agent

Because the agent is one class, the two Durable Objects are short. They share the same limits as the phone line: a call lasts a minute, and at most five run at once. Past the cap, a SIP call is rejected through Cloudflare's API and a WhatsApp call through Meta's. When the minute is up, the agent says goodbye, lets it finish playing, and then the Durable Object hangs up through whichever API owns the call.

Barge-in, the tool calls and the Aura voice are all unchanged. The agent works on a WhatsApp call exactly as it does on the phone.

## What to watch for

- **Tokens.** We used a Meta user token and it expired during testing. Meta answered the `pre_accept` with an authentication error, and the only symptom was a call that rang out. Use a system-user token, and log Graph errors.
- **SIP mode switches the calling API off.** If you enable SIP on a WhatsApp number, the Graph calling endpoints stop working. Pick one.
- **The webhook is per app unless you override it.** You can set a different callback URL for a single number, which is how we tested without disturbing other apps on the same account.
- **Strip non-SHA-256 fingerprints.** Meta rejects anything other than SHA-256, and the SFU can list more than one.
- **Dedupe webhooks.** Meta retries, so key on the event and call ID.
- **Beta features.** `thirdparty` is undocumented, and SIP dial-in is in beta. Expect to re-test after changes.

## Was it worth it?

Yes. One agent now answers a phone number and a WhatsApp number, and the Cloudflare account holds both. Most of the effort went into the media handshake, which happens in a dozen lines of SDP, and almost none went into the agent.

If you want to connect another third-party WebRTC peer to the SFU, the lessons carry over. Use a `thirdparty` session, check which side takes which DTLS role, and expect to retry anything that depends on the connection being up.

Next, we want to try running the agent in a Cloudflare Container with Pipecat, using the Workers AI models without API keys.

The code is here: https://github.com/nimbleape/cloudflare-sip-demo
