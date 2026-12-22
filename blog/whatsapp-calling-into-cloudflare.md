---
title: "WhatsApp calls straight into Cloudflare's SFU: one voice agent for the phone and WhatsApp"
description: "We pointed WhatsApp Business Calling at Cloudflare's Realtime SFU with no media bridge, and put it behind the same voice agent as our SIP line. Here is what had to be true for it to work."
date: 2026-12-21
# DRAFT. Frontmatter fields are a guess at your blog's format, so adjust to match.
---

In the [last post](/blog/cloudflare-sip-dial-in-voice-agent) we put a voice agent behind a phone number using Cloudflare's SIP dial-in. This time we added WhatsApp. People can now call the same agent from the WhatsApp app, and the whole thing still runs on Cloudflare: no media server, no Asterisk in the middle, and no WebRTC bridge that we operate.

Both ways in end at one voice agent. A SIP call arrives as an SFU track, a WhatsApp call arrives as an SFU session, and the agent doesn't know which it is talking to.

It did not work first time. This post covers how it is put together, and the three things that stopped WhatsApp audio from connecting. The last of those is worth knowing if you are connecting any third-party WebRTC peer to the SFU.

> **Read this before copying anything here.** The thing that makes it work is a session flag, `thirdparty=true`, that is **not in Cloudflare's documentation**. We only know it exists because Cloudflare pointed us at a legacy example. The `a=ice-lite` workaround later in the post is our own, found by probing the SFU. Neither is a supported feature as far as we know, and both could change or stop working without notice. Treat this as an experiment, not a recipe for production.

## The shape of it

![Phone calls and WhatsApp calls arrive through separate doors, each with its own Durable Object, and share one VoiceAgent that uses Workers AI.](/_emdash/api/media/file/01MACGB5N6YYPX46HMJD42P488.01MACGB5QTEB5KA0JYM55353VT.png)

The agent is the same code as before, moved into a transport-agnostic `VoiceAgent` class. It takes mono PCM in (`hear`) at whatever rate it opens Flux at, plays 48 kHz audio out (`playTo`), does barge-in, and runs the tool loop. The SIP Durable Object and the new WhatsApp Durable Object are thin shells around it. They only know how to get audio to and from their kind of call.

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

![Three attempts to connect WhatsApp to the SFU: both ICE-lite means no audio, a passive DTLS answer means no audio, an active answer with ice-lite stripped works.](/_emdash/api/media/file/01MACGB65XX54YDHZRF3XG3MEH.01MACGB68G71K4KGXBR2VK5J8N.png)

**1. Two ICE-lite agents never connect.** Meta's offer says `a=ice-lite`. A lite agent never starts connectivity checks; it only answers them. A normal SFU session also answers `a=ice-lite`. With two lite sides, nobody sends the first check, and a call that Meta accepted without error carries no audio. We confirmed this live, and reported it to Cloudflare.

**2. `thirdparty=true` makes the SFU a full ICE agent.** Cloudflare pointed us at an old example, [`openai-webrtc-relay`](https://github.com/cloudflare/realtime-examples/tree/main/openai-webrtc-relay), which connects the SFU to OpenAI's WebRTC API. It creates the session with a query parameter:

```ts
POST /sessions/new?thirdparty=true
```

**This flag is undocumented.** When we checked on 21 December 2026, the SFU's API reference listed one optional query parameter for `sessions/new`, `correlationId`, and nothing else. The only place we found `thirdparty` is that legacy example, and its README says not to use it as a production starting point. Cloudflare told us the option exists. Nobody has told us that it is supported, what it guarantees, or that it will keep its name or behaviour. With it, the SFU's answer has no `a=ice-lite` and the SFU runs ICE itself.

**3. The DTLS role was still wrong.** The call connected at the WhatsApp level and stayed up, but there was still no audio, and the SFU reported `Session appears to be disconnected`. The answer said `a=setup:passive`, which makes the SFU the DTLS server. Meta expects the answerer to be `active`, so both sides waited for a handshake the other was never going to start. So it seems as though `thirdparty=true` only does half the required job: the SFU now takes part in ICE properly, but it still doesn't take the DTLS role that Meta expects.

By probing the SFU with test offers, we saw that it answered `passive` whenever the offer contained `a=ice-lite`, and `active` when it didn't. So we strip that one line from Meta's offer before the SFU sees it. That rests on behaviour we saw by probing, not on anything written down:

```ts
const offerForSfu = metaOffer.replace(/^a=ice-lite\r?\n/gm, "");
```

With `thirdparty=true` the SFU is a full ICE agent, so it still starts the connectivity checks itself. The answer now says `setup:active` and the call carries audio both ways. This is the whole sequence:

![The sequence of a WhatsApp call: offer from Meta, strip ice-lite, new thirdparty session, active answer, accept, ICE and DTLS, then the egress adapter and the agent pull.](/_emdash/api/media/file/01MACGB66G54FPBZRCBF3MA1N2.01MACGB68WHPPMAE8MKJEMG41D.png)

That is a workaround rather than a recommendation. We have asked Cloudflare whether `thirdparty` is meant to be supported, and whether it should also take the DTLS role that a WhatsApp-style peer expects. At the time of writing we haven't had an answer. The right fix is probably for the SFU to choose its DTLS role the way a full ICE agent should, whatever the offer says about ICE.

## Getting the caller's audio

On the SIP side, the caller was a track we could read through a WebSocket adapter. WhatsApp works the same way: an egress adapter on `wa-mic` streams the caller's audio to the Durable Object.

The format differs. For a SIP call, the adapter gives G.711 at 8 kHz. For a WebRTC track like this one, it gives **48 kHz stereo signed 16-bit PCM**, 3840 bytes per 20 ms frame. Deepgram's docs recommend 16 kHz for Flux, but list 48 kHz as supported too, so for WhatsApp we skip the downsample. We average the two channels and send Flux the 48 kHz audio as it is, opening it with `sample_rate: "48000"`. SIP calls stay at 16 kHz, because G.711 is only 8 kHz at the source and there is nothing higher to send. We run WhatsApp at 48 kHz as a technical showcase. Flux transcribed our test sentence correctly, but we haven't compared it against 16 kHz, so we can't say it is any more accurate.

The agent's audio goes the other way through an ingest adapter, which we ask Aura 2 to generate at 48 kHz, and it reaches WhatsApp as Opus.

Two timing details cost us a few calls:

- **The caller's track doesn't exist until media connects.** Creating the egress adapter right after `accept` returns `not_found_track_error` ("retry after it becomes active"). Retry for several seconds. Our first version gave up after one and a half seconds and hung up on the caller.
- **Pulling the agent's track in returns `425` until the PeerConnection is up**, and `invalid_params` for a moment after a new ingest track appears. Retry on both.

## Sharing one agent

Because the agent is one class, the two Durable Objects are short. They share the same limits as the phone line: a call lasts a minute, and at most five run at once. Past the cap, a SIP call is rejected through Cloudflare's API and a WhatsApp call through Meta's. When the minute is up, the agent says goodbye, lets it finish playing, and then the Durable Object hangs up through whichever API owns the call.

Barge-in, the tool calls and the Aura voice are all unchanged. The agent works on a WhatsApp call exactly as it does on the phone.

## What to watch for

- **Tokens.** To get going quickly we used a personal Meta user token. We knew it would expire, and it did, partway through testing. Meta answered the `pre_accept` with an authentication error, and the only symptom was a call that rang out. If you're building this, skip the shortcut and start with a System User token, which can be set never to expire. Either way, log Graph errors.
- **The WhatsApp webhook is per app unless you override it.** You can set a different callback URL for a single WhatsApp number, which is how we tested without disturbing other apps on the same account.
- **Strip non-SHA-256 fingerprints.** Meta rejects anything other than SHA-256, and the SFU can list more than one.
- **Dedupe webhooks.** Meta retries, so key on the event and call ID.
- **Undocumented behaviour.** Two things here have no documentation behind them: the `thirdparty=true` session flag, and the SFU's DTLS role depending on whether the offer contains `a=ice-lite`. We have asked Cloudflare about both and are waiting to hear back. Until then, pin a test call to your deploys and re-run it after any SFU change, and ask Cloudflare before you build a product on either.
- **Beta features.** SIP dial-in is in beta too, so expect to re-test after changes.

## Was it worth it?

Yes, with a caveat. One agent now answers a phone number and a WhatsApp number, and the Cloudflare account holds both, though the WhatsApp half leans on an undocumented flag. Most of the effort went into the media handshake, which happens in a dozen lines of SDP, and almost none went into the agent.

Where that leaves us is a fully horizontally scaling voice agent that runs entirely on Cloudflare, in HD audio, with calls coming from WhatsApp. And it is one agent behind one number: ring [+44 1304 796732](tel:+441304796732) from an ordinary phone and the call arrives over the phone network, or [open the same number in WhatsApp](https://wa.me/441304796732) and tap the call button, and it arrives through Meta. Both end up talking to the same agent. Every call is its own Durable Object, so there is no server of ours to size or keep warm. Speech-to-text, the LLM and text-to-speech are all reached through the Workers AI binding, so there are no AI provider keys to create, store or rotate, and between WhatsApp and Workers AI nothing in the path is ours. Our demo caps it at five calls at once, but that is a limit we chose to protect the demo, not one in the design.

If you want to connect another third-party WebRTC peer to the SFU, the lessons carry over. Use a `thirdparty` session, check which side takes which DTLS role, and expect to retry anything that depends on the connection being up.

Next, we want to try running the agent in a Cloudflare Container with Pipecat, using the Workers AI models without API keys.

The code is here: https://github.com/nimbleape/cloudflare-sip-demo

## Update, 22 December 2026: `thirdparty` is documented

The Cloudflare team has sent us the official
[Realtime API spec](https://developers.cloudflare.com/realtime/static/realtime-api-2024-05-21.yaml), and it includes
`thirdparty` as a query parameter when you create a session. It is described as: "Session is intended to connect to an
ICE-lite peer like a third party SFU/server". So the flag we called undocumented above is a documented option, meant for
exactly this kind of peer. Thank you, Cloudflare.

The spec doesn't mention the DTLS role, so removing `a=ice-lite` from Meta's offer is still our own workaround, based on
what we saw by probing the SFU.
