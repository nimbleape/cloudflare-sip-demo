---
title: "Phone calls into Cloudflare's SFU: a voice agent, a conference line and a pile of gotchas"
description: "Cloudflare's Realtime SFU can now take SIP calls directly. We built a voice agent and a conference line on it, and found out what the docs leave out."
date: 2026-12-20
# DRAFT. Frontmatter fields are a guess at your blog's format, so adjust to match.
---

<!--
BEFORE PUBLISHING (delete this block):
- [ ] Put the conference room through a real two-phone call and fill in the "TODO: how it sounded" notes below.
- [ ] Add the repo link (search for REPO_URL).
- [ ] Check every number and claim marked "(check)".
- [ ] Re-check the Cloudflare docs, the feature is in beta and the pages were dated 2026-12-17 when we read them.
- [ ] No credentials, call IDs or real phone numbers appear in this post. Keep it that way.
-->

Cloudflare has added SIP dial-in to its Realtime SFU, and it is currently in beta. A phone call arrives at Cloudflare as a SIP `INVITE` and turns up in your SFU app as an ordinary audio track. You decide what the caller hears by choosing which other tracks get mixed to them. There is no media server to run and no SIP stack to look after.

We wanted to know how that feels in practice, so we built two things on it and wrote down everything that surprised us:

1. **A voice agent** you can ring. It listens with Deepgram Flux, thinks with an LLM, speaks with Deepgram Aura 2 (all running on Workers AI), and can look things up from tools while you talk to it.
2. **A conference line** where phone callers can hear each other, with spoken announcements that go to one caller at a time.

This is deliberately not RealtimeKit. We used the SFU directly, because that is the more interesting and less documented path.

Our starting thesis was that you shouldn't need a "smart" programmable carrier to use this. A plain phone number with a plain "send calls to this SIP address" setting ought to be enough. **We could not prove that.** Most of this post is about why, because that is the part you will hit first.

## How it works

The Cloudflare side is small:

1. Create a **SIP config** with one API call. You get back a SIP address, a username and a one-time password.
2. A carrier sends calls to that address. Cloudflare challenges the `INVITE` with digest authentication, and the carrier retries with the password.
3. Cloudflare posts a signed `sip.incoming_call` webhook to your Worker. Returning `204` only acknowledges delivery. It does **not** answer the call.
4. You have 30 seconds to call `accept` (or `reject`). The response includes `callsIngress`: the caller, as an SFU track.
5. To choose what the caller hears, you `POST /mix` with a list of tracks. Cloudflare does the mixing, and you never touch the audio.

```ts
// sip.incoming_call arrived. Accept, then decide what the caller hears.
const call = await sfu.acceptCall(callId, []);         // call.callsIngress = the caller, as a track
await sfu.setMix(callId, crypto.randomUUID(), [agent]); // replaces the caller's whole mix
```

Two details worth knowing early. A mix **replaces** the previous one, so you recompute the whole list whenever anything changes. And a mix is **per call**, not per room. That second point is what lets you send audio to one particular caller and nobody else.

The whole thing we built:

```
Phone ─► Twilio ─► Asterisk ─────────► Cloudflare SIP ─► SFU
 (PSTN)  (trunk)   (stores the          (INVITE, 401,    caller = a track
                    digest password)     webhook)              │
                                                               ▼
                                              Worker + Durable Objects
                                              accept, /mix, speech in and out
```

Our Worker verifies the webhook signature, then hands each call to a Durable Object. The webhook handler only records and acknowledges. The Durable Object does the call control, one step at a time, so duplicate or out-of-order webhooks can't tangle the state.

## The voice agent

The agent is one Durable Object per call:

- The caller's track goes out through a WebSocket **egress adapter** into Flux for speech-to-text.
- Flux tells us when the caller has finished a turn. We send the transcript to `@cf/daily-co/phonellm-mini-alpha-2`, an LLM tuned for voice agents, and stream the reply back a sentence at a time.
- Each sentence goes to Aura 2, and the audio goes back through a WebSocket **ingest adapter** as a new track, which we mix into the caller's audio.
- If Flux reports the caller starting to speak while the agent is talking, we cut the agent off. That is barge-in, and it works with very little code.

Because Aura is a streamed HTTP response, not a WebSocket, you send one request per sentence. The first audio chunk arrives in roughly 175 to 235 ms in our tests, and generation runs faster than real time, so a sentence-at-a-time design keeps ahead of playback.

To make it do something useful we gave it tools. The model returns OpenAI-style tool calls, with the arguments arriving in fragments when streaming. We invented a pizza shop ("Nimble Pizza") and gave the agent order lookups. We also wired it to a public superhero dataset, so you can ask "who would win, the Hulk or Thor?" and it looks up both characters before answering. The system prompt is a Markdown file, and it currently tells the assistant to be extremely British. The voice is Deepgram's Draco, one of two British voices.

TODO: how it sounded and any good transcripts or timings from real calls.

## The conference line

Each phone is a track, and every phone has its own mix: all the browser microphones plus every *other* phone. When someone joins or leaves, we recompute and post a new mix for each caller.

Because mixes are per call, we could add spoken announcements aimed at one person: "You've connected. You're the only one here at the moment", or "Someone just joined." A small Durable Object speaks the text through an ingest adapter, and the room adds that track to one caller's mix while it plays, then takes it out.

TODO: this is built and deployed but we hadn't heard it on a real two-phone call when we wrote this section. Add how it behaved.

## What you need to know: the limitations

This is the part we would have liked to read before starting.

### 1. Getting a call in from an ordinary carrier is the hard part

Cloudflare's address is a generated username plus a digest password. Standard trunking assumes the opposite: the carrier delivers a call for a *dialled number* to a fixed host, and authenticates *to the carrier*, not to the destination.

So a plain carrier has to do two things most of them cannot:

- put Cloudflare's long generated token in the user part of the request URI, and
- answer a `401` digest challenge from the destination.

**Twilio Elastic SIP Trunking** has no field for a password on the origination URI, so it cannot answer the challenge. Our first test call failed instantly (zero duration), and nothing reached our webhook. The only Twilio route in Cloudflare's guide is a TwiML Bin with the credentials in `<Dial><Sip username= password=>`, which is the programmable-carrier approach we were trying to avoid.

**Telnyx**, going by their docs, looks no better: credentials on a connection authenticate you *to* Telnyx, and we found nothing about presenting digest credentials to a third party, or about setting a static user part. We did not buy a number to test it, so treat that as a reading of the docs and not a result.

**DIDWW** documents a static endpoint with an auth user and password, and a configurable user part. It looked like the best candidate, but TLS has to be enabled through their sales team, so we didn't try it. **VoIP.ms** looks possible too, with TLS in beta behind a support ticket. Neither is tested.

Our fix is boring and it works: **put a box you control in the middle.** The carrier sends calls to our Asterisk server, and Asterisk holds the digest credentials and dials Cloudflare over TLS:

```ini
[cloudflare-auth]
type=auth
auth_type=userpass
username=<the generated username>
password=<the one-time password>

[cloudflare]
type=endpoint
transport=transport-cloudflare   ; TLS
aors=cloudflare
outbound_auth=cloudflare-auth
disallow=all
allow=alaw,ulaw                  ; G.711 only
media_encryption=no              ; plain RTP only
direct_media=no
```

Two Asterisk traps we hit: a bare `;` starts a comment in Asterisk config files, so the `;transport=tls;destination=…` parameters on the URI have to be written `\;`. And Cloudflare needs a public IPv4 in the SDP, so `external_media_address` matters if you are behind NAT.

This is not the "no smart carrier" demo we set out to build. If you want one carrier and no extra hop, your options are a programmable carrier, a proxy like this one, or a carrier whose trunk config can store destination credentials. We think that gap is the main thing to know about this feature today.

### 2. `sips:` only secures the signalling

The address Cloudflare gives you starts with `sips:`. Carrier URI fields generally want `sip:` plus `;transport=tls`, and Cloudflare's own Twilio guide says exactly that. More importantly, the audio is **plain RTP**. `sips:` says nothing about media, so a "secure" address can carry unencrypted audio. The scheme name invites the wrong assumption.

### 3. No SRTP, G.711 only, which rules out WhatsApp Business Calling

Cloudflare accepts plain RTP and G.711 (PCMA or PCMU) only. WhatsApp Business Calling needs the opposite: TLS, SRTP and Opus, as we covered in [our WhatsApp Business Calling post](/blog/whatsapp-business-calling-with-sip). So you cannot point WhatsApp at a Cloudflare SIP address. Phone carriers still mostly use plain RTP, so ordinary dial-in is fine. The same Asterisk box that works around the carrier problem could in principle sit between WhatsApp and Cloudflare and transcode, but we have not tried it.

### 4. The adapter's audio is not what the docs say

The docs say the WebSocket adapters carry 48 kHz stereo PCM. On our calls, the **egress** adapter gave us the phone leg's native codec: 160-byte payloads, 50 per second, with `d5` as the silence byte. That is G.711 A-law at 8 kHz. We had assumed 48 kHz stereo and fed noise to Flux until we looked at the packet size. The **ingest** adapter did accept our 48 kHz stereo PCM, so the two directions behave differently, and nothing says so.

The fix is a few lines: decode the G.711, upsample to 16 kHz, and open Flux at 16 kHz. It also means the audio is telephone-band whatever the container says, which matters for speech-to-text accuracy.

Cloudflare's own `sip-phone-room` example never hits this, because it doesn't use the adapters at all. The SIP and adapter docs don't refer to each other, so someone building a voice agent finds this out alone.

### 5. Failures are silent

When a call dies before the webhook, there is nothing to look at. `GET /sip/calls` returns `405` ("reserved for future WHIP/WHEP"), so there is no call history, and you can only look a call up by an ID that arrives in the webhook you never got. Twilio's call log showed a failure with no SIP code and no packet capture.

For a while we couldn't tell whether the carrier couldn't authenticate, the TLS handshake failed, or Cloudflare dropped the `INVITE`. A hand-built `INVITE` of our own, over TLS with the right SNI, got the connection closed with no SIP reply, which may be our probe's fault or may be how Cloudflare treats a bad request. Plan for this: run the carrier side somewhere you can see packets.

### 6. Smaller limits and gotchas

- **Inbound only.** No outbound calls, no DTMF (`INFO` returns `405`), no transfer (`REFER` returns `405`), and a phone that only does SIP `REGISTER` can't connect. Voice only, so IVR menus are out.
- **Beta.** An SFU upgrade can interrupt a call, and the caller has to ring again.
- **Public IPv4 only** for media.
- **No server-side denoising.** Cloudflare's only noise cancellation is a client-side RealtimeKit package, which a phone caller can't use. Frameworks such as Pipecat have pluggable audio filters (check). Here, that stage is yours to build. We haven't needed it yet.
- **The mix can reject a fresh track.** Right after creating an ingest adapter, `POST /mix` once returned `invalid_params` because the track wasn't live yet. Retrying after a few hundred milliseconds fixed it.
- **Setup is API-only as far as we found.** `cf` has no SIP command, and we found no dashboard flow for SIP configs (check).
- **The webhook URL isn't validated** when you create a config, so a typo only shows up as calls that go nowhere.
- **Python's default user agent gets a `403` (error 1010)** from the API. Set your own.
- **Webhook secrets are used as text.** The HMAC key is the UTF-8 text of the 64-character hex secret, not its decoded bytes, which differs from Standard Webhooks.
- **Call state timestamps are strings**, while config timestamps are numbers.

## Was it worth it?

Once a call is in, the model is lovely. The caller is a track, the return path is a mix, and the agent is a few hundred lines of TypeScript on one platform, with no media server of our own. Barge-in, tool calls and per-caller announcements all fall out of the design without a fight.

Getting the call in is where the effort goes, and it is mostly not Cloudflare's code. It is how carriers and trunk settings work. If you already run Asterisk, FreeSWITCH or similar, this is an afternoon. If you want to point an ordinary phone number straight at Cloudflare, expect to need either a programmable carrier, a proxy, or a carrier you have checked first.

Next we would like to try a carrier that can store destination credentials (DIDWW is our first stop), see how the conference sounds with several people, and try the WhatsApp bridge through Asterisk.

The code is here: REPO_URL
