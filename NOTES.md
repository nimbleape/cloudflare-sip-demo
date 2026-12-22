# Cloudflare Realtime SFU SIP dial-in: working notes

Running notes for the demo and blog post. Entries are tagged:
- **[docs]**: taken from Cloudflare's docs (all pages had `dateModified` 2026-12-17, so they are very fresh and the feature is in **beta**)
- **[found]**: something we observed ourselves while building or testing (the interesting blog material)
- **[question]**: unresolved, to verify empirically

Sources read (2026-12-19):
- https://developers.cloudflare.com/realtime/sfu/features/sip/providers/
- https://developers.cloudflare.com/realtime/sfu/features/sip/api/
- https://developers.cloudflare.com/realtime/sfu/features/sip/webhooks/
- https://developers.cloudflare.com/realtime/sfu/platform/limits/#sip-dial-in
- https://developers.cloudflare.com/realtime/sfu/examples/phone-dial-in/
- https://developers.cloudflare.com/realtime/sfu/features/sip/receive-a-call/

Not yet read: SIP overview, Twilio guide (`/sip/twilio/`), observability (`/observability/sip/`), SFU connection-patterns, example repo source.

---

## 1. What it is (mental model)

**[docs]** Inbound-only SIP trunking straight into the SFU. A phone call arrives at Cloudflare as an authenticated SIP `INVITE`, and the **caller shows up as a published audio track in your SFU app**. You then decide what the caller *hears* by choosing which SFU tracks get mixed to them.

So a phone call is just another participant, with these properties:
- The caller is **published as a track** (`callsIngress` = `{sessionId, trackName}`). Anything that can pull an SFU track (browser, WebSocket adapter, etc.) can listen.
- What the caller **hears** is a server-side **mix** of up to 32 SFU tracks, controlled by REST (`/mix`). The phone never negotiates WebRTC.

Why this is interesting: no media server of your own, no SIP stack, no transcoding box. SIP/RTP-to-WebRTC bridging is Cloudflare's job.

## 2. Call flow

1. Create a **SIP config** (`POST /configs`) with a name and webhook `{url, signingSecret}`. The response has `sipUri`, `username` and a **one-time `password`**.
2. Point a provider (Twilio etc.) at `sipUri` with the credentials (digest auth).
3. Phone rings. Cloudflare POSTs `sip.incoming_call` to your webhook. You return `204`, which **does not answer the call**.
4. Within **30s** you call `POST /calls/{callId}/accept` (optionally with `initialMixConfig`) or `/reject`.
5. Accept returns `SIP_CALL_STATUS_CONNECTED` plus `callsIngress`. Subscribe to it from a separate SFU session (`/sessions/new`, then `/tracks/new` with `location: remote`) to hear the caller.
6. Change who the caller hears with `POST /calls/{callId}/mix`, which **replaces** the whole mix.
7. `sip.call_ended` fires on hangup (`reason` e.g. `caller_bye`). You can end it yourself with `POST /calls/{callId}/terminate`.

Base URLs:
- SIP API: `https://rtc.live.cloudflare.com/v1/apps/{appId}/sip`, with `Authorization: Bearer <APP_SECRET>`.
- SFU API: `https://rtc.live.cloudflare.com/v1/apps/{appId}` (sessions/tracks).
- SIP ingress host: `sip.rtc.live.cloudflare.com` (Anycast).

## 3. API reference condensed

Config management:
| Op | Request | OK |
|---|---|---|
| Create | `POST /configs` `{name, webhook:{url, signingSecret}}` | 201 |
| List | `GET /configs?limit=1..100&cursor=` | 200 |
| Get | `GET /configs/{id}` | 200 |
| Update | `PATCH /configs/{id}` (`name`, `webhook`; webhook needs **both** url + secret) | 200 |
| Rotate creds | `POST /configs/{id}/rotate-credentials` `{previousSecretTtlSeconds: 0..604800}` | 200 |
| Revoke previous | `DELETE /configs/{id}/previous-credentials` | 204 |
| Delete | `DELETE /configs/{id}` (does NOT end active calls) | 204 |

Call control (`{callId}` is Cloudflare's callId from the webhook, not the provider's Call-ID/Call SID):
`GET /calls/{id}`, `POST .../accept`, `.../reject`, `.../mix`, `.../terminate`.

Field details:
- `name`: 1 to 128 bytes. `webhook.url`: HTTPS, at most 16,384 bytes, no credentials or `#` fragment. `signingSecret`: **64 lowercase hex chars** (we generate it with `openssl rand -hex 32`).
- Create response: `id, appId, name, version, createdAtMs, updatedAtMs, username, sipUri (sips:<user>@sip.rtc.live.cloudflare.com), webhook:{url, signingSecretConfigured}, password`.
- `maxConfigsPerApp` defaults to **10** (`null` = unlimited).
- **Destination routing**: append `;destination=<VALUE>` to `sipUri` (1 to 256 chars of `[A-Za-z0-9._~-]`). It is echoed in webhooks and call state. One address can fan out to many rooms. The docs warn it is **not proof of membership** and you must authorise it.
- Call states: `PENDING` -> `ACCEPTED` -> `CONNECTED` -> `TERMINATED` (pending can jump straight to connected). Terminated reasons seen in docs: `caller_bye`, `pending_timeout`, `ack_timeout`.
- Call state JSON: timestamps and `desiredMixRevision` are **strings**, whereas config and webhook timestamps are **numbers**. A quirk worth mentioning in the post.
- Reject: `{statusCode: 400..699, reason}` sends that SIP status (e.g. 486 Busy Here, 480 Unavailable).
- Mix: `{requestId, mixConfig:{inputs:[{sessionId, trackName}]}}`. Max 32 inputs, `[]` = silence, **no variants**, audio tracks in the **same app**, codecs Opus/PCMA/PCMU, **exclude caller's own track**. Identifiers 1 to 256 bytes, with none of `:/\?#&%+=;` or whitespace. One update at a time per call. `requestId` gives idempotent retry. `409` = superseded, `422` = bad tracks (previous mix keeps playing).
- Errors: `{errorCode, errorDescription}`. Codes: invalid_params, unauthorized, not_found, invalid_state, conflict, mix_attachment_failed, sip_config_limit_exceeded, backend_error, outcome_unknown. Body cap 256 KiB.
- First accept/reject/terminate decision wins. A conflicting decision returns `409`. On timeout or 503, `GET` the call before retrying.
- OpenAPI spec: https://developers.cloudflare.com/realtime/static/realtime-api-2024-05-21.yaml

## 4. Webhooks

- Events: `sip.incoming_call`, `sip.call_connected`, `sip.call_ended`. All share the fields `id` (`<type>:<callId>`), `type`, `createdAtMs`, `appId`, `sipConfigId`, `callId`, optional `destination`, and `reason` on ended.
- **Webhooks omit `sipFrom`, `sipTo`, `callsIngress`.** You must `GET /calls/{id}` for the caller's number.
- Signing: HMAC-SHA256 with the key = **UTF-8 text of the 64-char secret** (NOT hex-decoded). Message = `<Webhook-Id>.<Webhook-Timestamp>.` + raw body. Header `Webhook-Signature: v1=<64 lowercase hex>`. Timestamp is in **seconds** and is the delivery attempt time, not `createdAtMs`. This follows the Standard Webhooks style, but the key handling differs: Standard Webhooks base64-decodes its `whsec_` secrets, while this does not.
- Retries: up to **3 attempts in 20s**, 5s timeout each, same `id` and body, new timestamp and signature. 2xx = done. 408, 429, 5xx and network errors retry. Other 3xx/4xx stop, and redirects are not followed. Return `503` if storage is down.
- Dedupe on `id`. `sip.call_connected` can arrive **before** the provider ACKs.
- Retries stop on accept, reject or hangup.
- Secret rotation: PATCH config with url + signingSecret. In-flight calls keep the old URL and secret, so retain both for a while.
- Cloudflare supplies a Web Crypto `verifySipEvent` helper (works unchanged in Workers and Node). It enforces a 5-minute skew window.

## 5. Provider and network requirements

- Needs a provider/PBX that sends an authenticated **INVITE**. A phone that only does SIP REGISTER can't connect directly.
- **SIP signaling: TLS over TCP. Audio: plain RTP over UDP, NOT SRTP.** A provider that requires SRTP can't connect. Every doc page flags this.
- SDP offer must be one audio m-line, `sendrecv`, `RTP/AVP`, no video, **G.711 PCMA (pt 8) or PCMU (pt 0), 8kHz**. PCMA is preferred if both are offered.
- Media endpoint must be a **publicly routable IPv4**. Cloudflare only accepts RTP from the advertised IP. No IPv6.
- Anycast: the initial INVITE gets a 401 challenge, and the authenticated retry can land on a **different data center**. The one that accepts handles audio. After answer, use the `Contact` header for ACK and BYE. RTP goes to the unicast IP and port in Cloudflare's SDP answer, not the anycast address. `CANCEL` must go to the same destination as the pending INVITE.
- Return audio goes to the **source port of the first valid RTP packet**. Changing ports mid-call causes one-way audio.
- Known issue: **Plivo** sends its own hostname in TLS SNI, so the handshake fails.
- The Twilio guide exists (TwiML Bin). The providers page itself lists no other providers.

### What `sips:` means (and doesn't)

The generated address is `sips:<SIP_USERNAME>@sip.rtc.live.cloudflare.com`. [docs + RFC 3261 §26.2.2, from our own reading, so worth re-checking against the RFC before publishing]
- `sips:` is a URI scheme meaning **the resource must be contacted securely**: TLS on every signalling hop to the domain in the URI. It replaces the deprecated `;transport=tls` parameter, and in practice implies TLS (default port 5061).
- It is **not** "the whole call is encrypted". The final hop behind the domain is left to the domain's local policy.
- **It says nothing about media.** RTP is negotiated separately in SDP. Cloudflare's docs confirm the audio leg is **plain RTP over UDP**, and a provider that requires SRTP cannot connect. So "sips" here secures signalling only. Worth calling out in the post, because the scheme name invites the wrong assumption.
- The RFC's "secure end to end" wording was ambiguous enough that RFC 5630 was written to clarify it. Many implementations just treat `sips:` as "TLS to the next hop".
- In a Contact header it also means later in-dialog requests go over SIPS. This matters here, because Cloudflare's `200 OK` Contact is where ACK and BYE must be sent.
- [question] To verify in the spike: log the SDP offer and answer and confirm `RTP/AVP` (not `RTP/SAVP`). Check what the provider actually sends as the request-URI scheme.
- [question] Does Telnyx (or any provider) accept `sips:` as a destination, or only `sip:` plus a transport setting?

## 6. Limits (beta)

- 10 dial-in addresses per app (default).
- Caller hears a mix of at most 32 tracks.
- 30s to accept or reject. 32s for the provider to ACK the answer.
- Old SIP password valid for at most 7 days after rotation (default is immediate expiry).
- **Not supported**: outbound calls, SIP REGISTER, **DTMF (`INFO` returns 405)**, **call transfer (`REFER` returns 405)**.
- "During the beta, an SFU upgrade can interrupt an active SIP call. The caller must dial again."
- Wider SFU limits: 50 req/s per session, 64 tracks per request, tracks GC'd after 30s of no media.
- Docs say the DTMF digits are not exposed to the backend at all, so IVR-style demos are out. Voice only.

## 7. Cloudflare's own example

`sip-phone-room` at https://github.com/cloudflare/realtime-examples/tree/main/sip-phone-room (Worker + one Durable Object owning the line + browser operators).
- One call at a time, with 486 when busy and 480 when no operators.
- Browser keeps one publishing PC (mic) and a separate receiving PC per caller.
- Protected with Cloudflare Access, with `/webhooks/sip` bypassed for signed webhooks.
- Worker secrets: `REALTIME_SFU_APP_ID`, `REALTIME_SFU_BEARER_TOKEN`, `SIP_CONFIG_ID`, `SIP_SIGNING_SECRET`, `CF_ACCESS_*`.
- Needs Node 22.19+.

## 8. Design observations (for the post)

- **The SIP API is call *control* only. The media plane is the normal SFU API.** The caller is a published track, and "what the caller hears" is a server-side mix of existing tracks. This is a clean separation, and it is why you don't need RealtimeKit.
- The phone-side audio is 8kHz G.711 and a browser is Opus. Cloudflare transcodes, and the caller's track arrives as PCMA/PCMU, so browsers need to allow those codecs.
- Webhook ack vs call answer are decoupled by design. Webhook handling is idempotent, with retries and 3 attempts in 20s.
- Because accept requires an existing `{sessionId, trackName}`, **you need a publisher up before you answer** (a mic, an AI agent, or a recording). That affects demo architecture.
- The `destination` mechanism makes multi-tenant routing cheap.

## 9. Open questions to test

- [question] Can the mix include a track from a **WebSocket adapter** (server-side audio, e.g. TTS or an AI agent)? That would enable AI voice agent demos with no browser.
- [question] Can the caller's `callsIngress` track be piped out with a WebSocket adapter (egress) to STT? That would give a speech-to-text or voice-AI demo.
- [question] Can we build a phone conference (many callers hearing each other)? The mix excludes only the caller's own track, so it seems possible by mixing other callers' `callsIngress` tracks.
- [question] Real latency, quality and cold-start behaviour of `accept` -> audio.
- [question] What does the SIP observability page say about debugging? (unread)
- [question] What happens on the 30s timeout (`pending_timeout`) from the caller's side?

## 9b. Answers found after the first pass

**Observability page (`/observability/sip/`)** [docs]
- Troubleshooting SIP codes: `488` = bad SDP offer (video, SRTP, private IP). `503` on answer with `setup_failed` = no G.711 in the offer. `401` repeating = wrong username or stale password. `480` = no live listener.
- `terminatedReason` values seen so far: `caller_bye`, `caller_cancelled`, `pending_timeout`, `ack_timeout` (32s), `setup_failed`.
- A missed `sip.call_ended` can leave stale app state (the example returns 486 forever). Reconcile with `GET /sip/calls/{id}`.

**Media transport adapters (WebSocket)** [docs] answer our open questions. The SIP overview explicitly suggests "send the caller's track to a transcription service and mix a separate generated speech track back to the phone".
- `POST /v1/apps/{appId}/adapters/websocket/new` and `/close`, same Bearer auth. A batch takes 1 to 4 tracks.
- **Ingest** (your WebSocket -> SFU track): `{location:"local", trackName, endpoint:"wss://...", inputCodec:"pcm"}`. Returns a `sessionId`. That `{sessionId, trackName}` can then go into a SIP **mix**, which is how TTS or an AI agent reaches the phone. No auto-reconnect.
- **Egress** (SFU track -> your WebSocket): `{location:"remote", sessionId, trackName, endpoint, outputCodec:"pcm"}`. Use the caller's `callsIngress` here to get the phone audio into STT. Returns an `adapterId`. Reconnects to the same endpoint for up to 15s.
- Wire format: binary WS messages carrying a protobuf `Packet {sequenceNumber=1 u32, timestamp=2 u32, payload=5 bytes}`. Audio payload is **s16le, 48 kHz, stereo interleaved**. Max 32 KB per message.
- Partial batch failures return HTTP 200 with per-item errors. If all fail it is 503.
- Cloudflare's `ai-audio` example (TTS Durable Object -> ingest adapter; caller -> egress adapter -> STT DO -> Workers AI) is a template for the AI agent demo. Repo docs: `TTSAdapter.md`, `STTAdapter.md`.
- [question] Protobuf fields 3 and 4, any WS subprotocol or keepalive, and close codes are unspecified.

**Cloudflare example source (`sip-phone-room/src`)** [found by reading]
- ~730 lines total. `realtime.ts` is a hardened API client (10s timeout, `redirect: "manual"`, strict response validation, whitelisted error codes). `line.ts` is the call state machine (a Durable Object alarm `tick()` reconciles every 2s or 15s, with `done:`, `end:` and `incoming:` keys and a 6-minute replay window).
- Pattern: the webhook handler only **records** events. A separate `tick()` makes accept, mix and terminate decisions. This avoids doing call control inline in the webhook, and stays correct when events duplicate or arrive out of order.
- A subscriber **gets a fresh `POST /sessions/new` session per track** (`#addTrack`). The mic publisher uses its own session. The mic track name is fixed at `mic`.
- Note the accept happens on the *next* tick, not inside the webhook request.

## 9c. Telnyx as the provider (desk research, UNVERIFIED until we test a real call)

Neither Cloudflare nor Telnyx documents this pairing. Findings below come from Telnyx docs, and the setup is **our inference**.

- **Number-level "Forward to" can't be used.** It is PSTN-only, with no SIP URI, auth or TLS options.
- **Best candidate: a Call Control application.** Our webhook gets `call.initiated`, answers, then issues `POST /v2/calls/{call_control_id}/actions/transfer`. Relevant fields: `to` (SIP URI), `sip_auth_username`, `sip_auth_password`, `sip_transport_protocol` (UDP/TCP/**TLS**), `media_encryption` (default `disabled`, which is what we want), `preferred_codecs` (e.g. `"PCMA,PCMU"`), `sip_region`, `custom_headers`, `early_media`. `dial` has the same fields.
- Alternative: TeXML `<Dial><Sip username= password=>`, which documents no transport or codec attributes.
- Telnyx supports TLS 1.2 and 1.3 (inbound docs). Nothing is documented for outbound TLS to third parties.
- Likely needs an outbound voice profile on the app (inferred).
- RTP port range 16384-32768 UDP. `anchorsite_override` can pin the media PoP, which is useful for a stable media IP.
- **Undocumented, so test with a real call and ideally a capture:**
  1. **TLS SNI.** Is it `sip.rtc.live.cloudflare.com`? Plivo got this wrong, so it is *the* risk.
  2. Does Telnyx accept `sips:` in `to`? Fallback: `sip:...;transport=tls` plus `sip_transport_protocol: TLS`, with `:5061`.
  3. Does Telnyx answer a 401 digest challenge from a third-party registrar-less peer?
  4. Is `preferred_codecs` a hard restriction? Cloudflare returns 488 or 503 `setup_failed` if the SDP has no G.711.
  5. Does the SDP-advertised IP equal the RTP source IP? Cloudflare only accepts RTP from the advertised address. Media anchoring or failover could break it.
  6. ptime and telephone-event in the offer.
- **Architecture consequence:** with Telnyx, *our own Worker gets a second webhook* (Telnyx `call.initiated`) before Cloudflare's `sip.incoming_call`. Two webhook hops per call.

**Preference (set by Dan): avoid Telnyx-specific code.** Ideal is a plain Telnyx SIP connection told to send calls to the Cloudflare SIP URI, with no Call Control app or webhook of ours in the path. Call Control is the fallback. Open questions for the plain-connection route:
1. Can the request-URI be set to `<SIP_USERNAME>@sip.rtc.live.cloudflare.com`? A plain FQDN connection normally puts the dialled number there.
2. Where does the connection store outbound digest credentials for a third-party peer?
3. Can it send over TLS on 5061 with the right SNI?

If a plain trunk can't do this, that is a blog finding in its own right: Cloudflare's address model (username in the URI plus digest auth) isn't what a standard trunk expects.

### 9d. Telnyx no-code route: research verdict (docs only, untested)

**Verdict: no documented no-code Telnyx mechanism meets Cloudflare's requirements.** Two blockers:
1. **No way to set an opaque user part in the Request-URI.** `inbound.dnis_number_format` accepts `+e164`, `e164`, `national`, `sip_username`. No static or custom string, no per-number override. `sip_username` is documented as credential-connection-only. The FQDN schema lists it, but whether it works there is unknown. If it did, it would be one static username per connection.
2. **No outbound digest credentials toward a third-party peer.** FQDN `user_name`/`password` authenticate the customer *to* Telnyx. Nothing documents Telnyx answering a 401/407 on the delivery leg. Inference: it would treat the 401 as a failed call.

Direction of travel: for a call arriving at a Telnyx number, delivery to our peer is the "inbound" side of the connection. Telnyx's docs describe digest only for the customer authenticating *to* Telnyx.

What does work on a plain FQDN connection (docs):
- `POST /v2/fqdns` with `fqdn`, `dns_record_type: "a"`, `port: 5061`, `connection_id`.
- `transport_protocol: "TLS"` on the connection.
- `inbound.codecs` can be restricted to `G711A`/`G711U`.
- SRTP is off by default (`encrypted_media: null`), and Telnyx says SRTP isn't mandatory with TLS.
- With a port set, Telnyx does an A lookup (no SRV).

Per mechanism: FQDN connection = partial. IP connection = no. Credential connection = no (registration only). Number-level forwarding = no (phone numbers only). ANI/DNIS manipulation = no. `;destination=` URI param = undocumented, treat as unsupported. Dial to SIP URI without an app = not documented (Call Control and TeXML only).

Not documented anywhere: outbound TLS SNI, certificate validation, answering a peer 401/407, single audio stream, public IPv4 in SDP, RTP source IP equals SDP IP.

Cheap empirical test: FQDN connection (TLS, port 5061, G.711 only), call it, and capture the INVITE Cloudflare would see. Expect an E.164 user part and a failure at the 401. That failure is worth recording as a blog finding.

**Practical routes if the plain trunk fails:** (a) Call Control or TeXML `transfer`/`Dial` to the SIP URI with `sip_auth_username`/`sip_auth_password` (small custom hop), or (b) a minimal B2BUA/proxy (Kamailio or FreeSWITCH) between Telnyx and Cloudflare that adds the token and digest. Or ask Telnyx support: SNI behaviour, 401/407 handling, custom user-part overrides.

## 9e. "Dumb carrier" research: who can do this with config only? (docs only, untested)

Goal: a plain DID to SIP URI setting, with no programmable voice. Needs (1) a full URI with a custom user part, (2) stored digest credentials presented to the destination, (3) outbound TLS with correct SNI, (4) SRTP off, (5) G.711 only.

Labels: [DOC] official docs, [INF] inference, [UNDOC] not documented. Everything below was relayed by a research agent and should be re-checked before publishing.

**Requirement (2) eliminates most carriers.** Cloudflare needs the carrier to retry the INVITE with digest creds after its 401.

| Carrier | Custom user part | Dest. digest creds | TLS | SNI | Notes |
|---|---|---|---|---|---|
| **DIDWW** (Static Endpoint trunk) | [DOC] "User Part of R-URI" (default `{DID}`), literal very likely OK [INF] | **[DOC] "Enable Authorization", "Auth User", "Auth Password"** | [DOC] TLS option, but **account must be enabled via sales** | [UNDOC] | SRTP default off [DOC]. Codec list editable (remove G729/G723) [DOC]. Media from 46.19.208.0/21 and 185.238.172.0/22. "Force Symmetric RTP" and "Allowed RTP IPs" exist. |
| **VoIP.ms** (SIP URI routing) | [DOC] extended format `username:password:authname:...:transport@host` | [INF] the password field implies digest | [DOC] TLS is **BETA**, needs a support ticket | [UNDOC] | Wiki pages returned 403, so the format is from search excerpts. |
| Twilio Elastic SIP Trunking | [DOC] fixed user part on origination URI | [UNDOC] (expect fail at 401) | [DOC] `;transport=tls` | [UNDOC] | Cheap to test. |
| Telnyx FQDN connection | [DOC] none, only number formats | [UNDOC] | [DOC] TLS option | [UNDOC] | See 9d. |
| Flowroute | [INF] maybe not | [UNDOC] | [DOC] 5061, valid cert | [UNDOC] | US-centric |
| Sinch / Vonage / Bandwidth / Anveo / Zadarma | various | **none documented** | various | [UNDOC] | Blocked by (2). |

**Ranking:** 1. DIDWW. 2. VoIP.ms with an extended SIP URI. 3. Twilio ESIT (low odds, cheap to test).

**Observations**
- **SNI is undocumented for every carrier.** This is the single biggest unknown, and Plivo is the only provider Cloudflare reports testing (and it failed). We should capture the TLS ClientHello in the spike, since that is a real finding either way.
- **Registration-style options don't help.** Telnyx "UAC" connections and DIDWW "Dynamic Registration" are registration-based. Cloudflare says phones that only support SIP registration can't connect. It needs an authenticated INVITE.
- **Cloudflare's own Twilio guide, per the research agent (not yet read by us):** says to change the leading `sips:` to `sip:` and append `;transport=tls`. If so, `sip:<token>@sip.rtc.live.cloudflare.com;transport=tls` is the carrier-friendly shape of the address. This matters for the `sips:` discussion above. To verify by reading `/realtime/sfu/features/sip/twilio/`.
- Cloudflare's only validated carrier path is Twilio Programmable Voice with a TwiML Bin (`<Dial><Sip username= password=>`).

**Questions for DIDWW support:** will they enable TLS on the account? Does "User Part of R-URI" accept a literal string? What SNI do they send?

## 9f. Cloudflare-hosted speech models (for the agent demo)

**Decision (Dan): agent demo uses `@cf/deepgram/flux` (STT) and `@cf/deepgram/aura-2-en` (TTS).** [docs, read via an agent from developers.cloudflare.com/workers-ai/models/ on 2026-12-19; 54 models in the catalogue]
- **TTS is all Deepgram Aura**: `aura-1`, `aura-2-en`, `aura-2-es` (the last ID is inferred). No other TTS provider is hosted. Aura-2 is $0.03 per 1k characters, with ~40 voices. Inputs: `text`, `speaker`, `encoding` (`linear16`, `flac`, `mulaw`, `alaw`, `mp3`, `opus`, `aac`), `container`, `sample_rate`, `bit_rate`. **`linear16` gives raw PCM**, which suits the WebSocket adapter's ingest format (s16le, 48 kHz, stereo). Cloudflare's own voice-agent docs warn the default TTS returns MP3, which the Workers runtime can't decode, so telephony needs raw PCM.
- **Flux** is conversational STT with end-of-turn events (`Update`, `StartOfTurn`, `EagerEndOfTurn`, `TurnResumed`, `EndOfTurn`). WebSocket-only, $0.0077 per audio minute. Input encoding is `linear16` only, with `sample_rate` as a string in Hz. Tunables: `eager_eot_threshold` (0.3-0.9), `eot_threshold` (default 0.7), `eot_timeout_ms` (default 5000), `keyterm`.
- `nova-3` is the alternative (batch plus WebSocket, $0.0092 per minute realtime).
- The model pages give no code snippet for the Flux WebSocket or binding call. [question] How to open a Flux session from a Worker or DO, and whether it accepts 48 kHz directly.
- Planned pipeline: caller `callsIngress` -> egress WS adapter (48 kHz stereo PCM) -> DO -> Flux -> LLM (Workers AI) -> Aura-2 `linear16` -> ingest WS adapter -> new track -> added to the caller's `/mix`. Selected by `;destination=agent`.
- **Exact call shapes** [found by reading the source of `agents@0.37.1`, `dist/voice/workers-ai.js`, which is what Cloudflare's own voice classes do]:
  - **Flux STT** opens a WebSocket through the AI binding: `const resp = await env.AI.run("@cf/deepgram/flux", { encoding: "linear16", sample_rate: "16000", eot_threshold?, eager_eot_threshold?, eot_timeout_ms?, keyterm? }, { websocket: true }); const ws = resp.webSocket; ws.accept();`. All values are **strings**. Send raw PCM as **binary** frames and read **JSON text** messages `{ event: "StartOfTurn"|"Update"|"EagerEndOfTurn"|"TurnResumed"|"EndOfTurn", transcript }`. The SDK default is **16 kHz mono**, so 48 kHz stereo from the adapter needs downsampling and downmixing (or try `sample_rate: "48000"`, untested).
  - **Aura TTS**: `await env.AI.run("@cf/deepgram/aura-2-en", { text, speaker: "asteria", encoding: "linear16", container: "none", sample_rate: 48000 }, { returnRawResponse: true })`, then `await response.arrayBuffer()`. The SDK only passes `text` and `speaker` (so it gets MP3). The encoding options come from the model schema, so verify that raw PCM comes back.
  - Cloudflare's Agents SDK also ships telephony adapters for **Twilio, Plivo and Telnyx** (`@cloudflare/voice-*`). That is a *different* path from SFU SIP (the carrier streams audio to the agent over a WebSocket rather than SIP-trunking into the SFU). Worth a paragraph in the post as a contrast.
- [question] Resampling and downmixing (48 kHz stereo to what Flux wants) and Aura's sample rate to the adapter's 48 kHz stereo both need handling in the DO. Barge-in should use Flux's `StartOfTurn` to cut the TTS track.

## 9g. Gap: no server-side denoising (compared with Pipecat)

Dan's hunch is right as far as the docs show. [docs, searched 2026-12-19]
- Cloudflare's only noise suppression is **`@cloudflare/realtimekit-noise-cancellation`**, a **client-side** package for RealtimeKit **web** meetings ("audio processing runs on their device before sending audio to the meeting"). Mobile SDKs are not supported, and it needs an initialised RealtimeKit meeting. It is therefore **unavailable to this demo** (SFU only), and irrelevant to phone callers, who have no browser or SDK.
- Nothing equivalent in the SFU, the SIP feature, the media transport adapters, or the Workers AI catalogue (54 models, none for denoising or enhancement). The only audio-pipeline model that isn't STT or TTS is `smart-turn-v2` by **Pipecat** (turn detection), a "Dumb Pipe" type model.
- **Pipecat comparison** [from general knowledge, NOT verified this session, so check before publishing]: Pipecat has pluggable audio input filters (e.g. Krisp, RNNoise) and VAD/turn-detection analyzers (Silero, smart-turn) as part of its pipeline, so denoising is one line of config there. On Cloudflare the same stage is something we'd have to build ourselves.
- **Why it matters here:** a phone caller's audio is **8 kHz G.711 over PSTN**, then decoded and (we infer) up-sampled by Cloudflare to the 48 kHz stereo PCM our egress adapter delivers. [DOC] adapters document only `pcm` (48 kHz stereo), with no PCMU/PCMA option, so we can't ask for the native 8 kHz stream. [INF] The container is 48 kHz but the content is still telephone-band (nothing above ~4 kHz), which matters for Flux accuracy and for RNNoise (trained on wideband speech). Option: downsample to 16 kHz in the DO. Flux at 8 kHz is untested. [OBS] Cloudflare's `sip-phone-room` example never touches this: it uses no WebSocket adapters (its only WebSockets are operator signalling) and has no mention of sample rate, PCM or 8 kHz beyond "G.711 over plain RTP". The SIP and adapter docs are not cross-referenced, so a voice-agent builder meets the 8 kHz-in-a-48 kHz-container question unaided. Verify on the first real call. Background noise from the caller's side arrives baked in, and there is no client-side hook. Anything denoising has to sit in the **server path** between the egress adapter and Flux.
- **Option if we need it:** run an open-source denoiser (RNNoise compiled to WASM, which works on 10 ms frames of 48 kHz mono, a natural fit for our mono 48 kHz Flux input) inside the agent Durable Object. [untested, and CPU cost per call in a DO is unknown.]
- **Don't assume we need it:** Flux has its own end-of-turn logic, and deepgram models are usually trained on noisy telephony audio. [question] Test Flux accuracy on a real narrowband phone call with background noise before adding anything. The first real call will tell us.
- Related: barge-in uses Flux's `StartOfTurn`, so background noise that triggers a false `StartOfTurn` would cut the agent off mid-sentence. That is the failure mode to listen for.

## 10. Build log / findings

### Finding: getting calls into Cloudflare SIP from a generic provider is awkward

Cloudflare's address model is `sips:<generated-username>@sip.rtc.live.cloudflare.com` plus a **digest password**. Standard trunking assumes the opposite: the carrier delivers a call for a **dialled number** to a fixed host, and authenticates **to the carrier**, not to the destination.

So for a generic provider:
- The Request-URI user part must be Cloudflare's generated token, not the dialled number. Most carriers can't set a static user part per number.
- The carrier has to answer a `401` digest challenge from the *destination*. Most trunk configs have no field for that.
- Both must work over **TLS with correct SNI** and with **plain RTP**, with G.711 only.

Result: a plain "forward this number to a SIP address" setting usually isn't enough. You need either provider-side call instructions (Telnyx Call Control `transfer`, or a TeXML `<Dial><Sip username= password=>` response) or a small SIP proxy or B2BUA between the carrier and Cloudflare. **The instructions can be entirely static**: the credentials are generated once, so there is no logic to run. The gap is that the carrier has nowhere to store "this destination, with these credentials", not that anything needs computing. Static TwiML/TeXML is enough in principle (to verify for Telnyx: whether a hosted static document, or a Twilio-style "bin", suffices). Cloudflare's docs only ship a Twilio recipe (a TwiML Bin), which is the same pattern: provider-side code to hold the credentials.

Clarification (Dan's question): the username and password are **per SIP config, not per call**. They are created once and reused, so no token has to be minted when a call arrives. The provider-side code only needs to present fixed credentials. A TeXML response (call arrives, reply with XML naming the URI and credentials) is the closest to "no transfer step". Call Control needs a separate `transfer` API call.

**Blog angle:** the Cloudflare side is 4 REST calls and a webhook. The pain is on the provider side.

**Demo thesis (Dan):** show that you do *not* need a "smart" programmable carrier (Telnyx, Twilio) to reach Cloudflare SIP. A plain DID with a plain "route to SIP URI" setting should be enough. Telnyx/Twilio are therefore the wrong test, and the programmable routes (TwiML Bin, TeXML, Call Control) are the fallback we'd be arguing against. Next step: find which dumb carriers can hold (1) a full SIP URI with a custom user part, (2) destination digest credentials, (3) TLS with correct SNI, as pure configuration. See 9e.

### Build log

**2026-12-19: scaffold**
- `cf realtime sfu apps create --name sip-demo` returns `{uid, name, created, modified, secret}`. `uid` is the App ID. The secret is only shown on create, so we redirected it straight into a git-ignored `.dev.vars`. A new app starts with `configs: [], configCount: 0, maxConfigsPerApp: 10`, so SIP dial-in is available without any opt-in on this account.
- SIP endpoints answer on the new app straight away (`GET /sip/configs` returned 200).
- Structure: one Worker (`worker.ts`), one Durable Object `Room` (`room.ts`) holding conference state, a thin `Sfu` REST client (`sfu.ts`), the Cloudflare-style webhook verifier (`verify.ts`), and a plain-JS browser client.
- Design decision: **the Worker does signature verification and the DO does call control.** The webhook handler only dedupes, returns `204`, and queues the work, because `204` does not answer the call. All state changes run through one promise queue so mix updates never interleave.
- Design decision: a phone's mix = every browser mic + every *other* phone's `callsIngress`. Each change replaces the whole mix, so we recompute it from the room state rather than patching.
- Webhook verification tested locally with `openssl dgst -hmac` signed bodies: valid 204, duplicate 204, bad signature 401, stale timestamp 401. The scheme (key is the UTF-8 text of the hex secret, body prefixed with `id.timestamp.`) works exactly as the docs describe. **Gotcha for the post:** `openssl dgst -hmac "$SECRET"` treats the secret as text, which matches this scheme. It is easy to double-decode if you use `-mac HMAC -macopt hexkey:`.
- First real API call from our code: `acceptCall` with a made-up callId returned `400 invalid_params` (as documented). It confirms the app secret works for the SIP API.
- npm printed an "install-scripts" warning for `workerd`'s postinstall, but `wrangler dev` still ran fine.

**2026-12-19: Aura 2 and Flux probe (real Workers AI, through `wrangler dev`, so the AI binding is remote)**
- **Aura 2 returns raw PCM** when asked: `env.AI.run("@cf/deepgram/aura-2-en", { text, speaker:"asteria", encoding:"linear16", container:"none", sample_rate }, { returnRawResponse:true })` gave `200`, `content-type: audio/l16;rate=<sample_rate>`, headerless s16le **mono**. Byte counts matched the expected duration at both 16 kHz (171,520 B, 5.36 s) and **48 kHz** (487,678 B, 5.08 s). So no MP3 decoding and no resampling is needed on the way out, only mono to stereo for the adapter.
- **Flux accepts `sample_rate: "48000"`** (untested at 48 kHz in the SDK docs, but it works). With Aura's own speech as input it returned the exact sentence at both 16 kHz and 48 kHz: *"Hello. This is a test of the Cloudflare Voice Agent. Please tell me the time."* So the 48 kHz stereo egress stream only needs to be **downmixed to mono**, not resampled.
- Flux event stream seen in practice: `Connected` (first message), many `Update`, then `StartOfTurn` (with the first word), further `Update`s, and finally `EndOfTurn` with the full transcript. We fed it faster than real time plus 2 s of silence, and `EndOfTurn` came ~1.4-2 s after the speech ended. Opening the session took ~150-260 ms.
- **Aura is NOT a WebSocket API on Workers AI, it's a streamed HTTP response.** Calling `env.AI.run("@cf/deepgram/aura-2-en", ..., { websocket: true })` (the call Flux uses) returned a plain `Response` with **status 400** and no `webSocket`, whereas Flux returns one. The model page marks Aura-2 as "Real-time: Yes" but never says WebSocket (only Flux's pricing line says "(websocket)"), so "real-time" there seems to mean streaming. [caveat: we only tried one handshake form and a 400 might also be about our input; treat "no WebSocket TTS" as observed, not guaranteed.] Consequence: you cannot push text incrementally into one open TTS session. You send **one request per sentence** and stream the audio back.
- **Latency, corrected:** the ~4 s earlier was the full body, because we awaited `arrayBuffer()`. Streaming the body, **the first audio chunk arrives in ~175-235 ms** (two runs, a ~34-word text), and the rest of the ~11 s of audio is generated at roughly **1.5x real time** (10.7 s of audio finished in 7.3 s; 11.2 s in 7.5 s). Chunks are small (1-4 KB, about 10-40 ms of 48 kHz mono audio). So: start forwarding to the ingest adapter at the first chunk, and per-sentence requests will keep ahead of playback.
- Probe code was temporary and has been removed.

**2026-12-19: agent demo written (UNTESTED against a real call)**
- **LLM choice: `@cf/daily-co/phonellm-mini-alpha-2`**. The Workers AI catalogue describes it as "an open model tuned for voice agents" (Daily, based on Nemotron Nano 30B, thinking disabled), with function calling, a 262k context, zero data retention, and $0.06/M input and $0.24/M output tokens. Streaming is `env.AI.run(model, { messages, stream: true })`. The stream format is unconfirmed (we parse both the native `{response}` and OpenAI-style `choices[].delta.content` chunks). The voice-agent docs example instead uses `@cf/deepseek-ai/deepseek-v4.1-flash-1017`.
- **Architecture** (`src/agent.ts`, one Durable Object per call, `idFromName(callId)`): accept the call **in silence** (`{}`) -> create an **ingest** adapter (our TTS audio -> SFU track `agent`) and an **egress** adapter (caller's `callsIngress` -> us) -> when the ingest socket connects, `POST /mix` with the agent track and play a greeting. Flux gets mono 48 kHz PCM, `EndOfTurn` triggers the LLM, the reply is split by sentence and each sentence is one Aura request streamed into a playout buffer.
- **Why accept before the agent track exists:** the ingest track is only created once the adapter is made, and `accept` with an unknown track would presumably fail (`mix_attachment_failed`). So the call connects in silence for a few hundred ms before the agent's audio is mixed in. [question] Does `accept` with a not-yet-connected ingest track work? Untested. It would save the dead air.
- **We pace the audio ourselves:** a 20 ms timer sends one 3840-byte stereo frame (960 samples x 2 ch x 2 B) per tick. It plays queued speech or **silence** when idle, so the track keeps flowing (the SFU garbage-collects a track with no packets for 30 s). Timestamps advance by 960 per frame (assumed to be samples at 48 kHz, since the docs don't say what unit the packet timestamp uses).
- **Barge-in:** Flux's `StartOfTurn` while the agent is speaking aborts the in-flight TTS request, clears the playout buffer and cancels the current reply.
- **Adapter URLs can't use our passcode** (Cloudflare connects out to them), so each URL carries `?token=HMAC(callId)`, keyed with the webhook signing secret. [question] Does Cloudflare send any auth header or fixed subprotocol on those connections? Docs are silent.
- **Routing:** the same SIP address serves both demos. `;destination=agent` goes to the agent, no destination (or `room`) goes to the conference, and anything else is rejected with 404.
- Unit-tested locally: the protobuf `Packet` codec (round trips, 32-bit values, skipping unknown fields 3 and 4, truncated input) and stereo/mono conversion. The real adapter response shapes are logged on first use (`ingest adapter response`, `egress adapter response`) because the docs don't show them.

**Not yet tested:** a real call, browser WebRTC publish/subscribe, the mix across several participants, SNI and carrier behaviour.

_(append further findings as we go)_

### Build log: SIP config created (2026-12-20)

- `POST /sip/configs` returned `201`. Response keys: `appId, createdAtMs, enabled, id, name, sipUri, updatedAtMs, username, version, webhook` plus the one-time `password`. [OBS] It has an `enabled` field the docs table didn't list.
- **Username format [OBS]:** `sc1.<base64url token>.<configId>`, so the config id is embedded in the user part. The address is `sips:<username>@sip.rtc.live.cloudflare.com`.
- **Webhook URL was a placeholder** (`https://cloudflare-sip-demo.example.com/webhooks/sip`). [OBS] Creation accepted a URL that doesn't exist, so it isn't validated for reachability. It must be PATCHed (url + signingSecret together) once the Worker is deployed.
- **[OBS] Python's default `urllib` user agent gets `403 error code: 1010` from `rtc.live.cloudflare.com`** (Cloudflare's own edge, browser-signature rule). Set a `User-Agent` header. A small trap for anyone scripting this.
- sipUri, username, password and config id are in git-ignored `.dev.vars` (mode 600). The password was never printed.

### Blog-post item: the `sips:` to `sip:` swap

- **What Cloudflare gives you:** `sips:<username>@sip.rtc.live.cloudflare.com` [OBS, from the create response].
- **What a carrier wants [INF, from a research agent's reading of Cloudflare's Twilio guide; not yet verified by us]:** `sip:<username>@sip.rtc.live.cloudflare.com;transport=tls`. Change the scheme to `sip:` and move the security into a transport parameter.
- **Why it matters:** carrier URI fields generally don't accept `sips:`, and `sips:` only secures signalling anyway (see section 5, "What `sips:` means"). So the address you are handed can't be pasted into a carrier as is. Anyone wiring up a trunk has to know to rewrite it. This belongs in the "generic carriers are awkward" finding.
- **To verify:** read `/realtime/sfu/features/sip/twilio/` and watch what Twilio actually sends. Does it honour `;transport=tls`, and what SNI does it use?

### Build log: deployed (2026-12-20)

- Worker at `https://cloudflare-sip-demo.nimbleape.workers.dev`. Webhook on the SIP config PATCHed to `/webhooks/sip` (`200`, `version` went 1 to 2). An unsigned POST returns `401`, and the page serves `200`.
- Secrets uploaded with `wrangler secret bulk` from a temporary JSON file (deleted afterwards).
- [OBS] The webhook PATCH accepted url + signingSecret together and returned `signingSecretConfigured: true`, never echoing the secret.

- [OBS] `GET /sip/calls` returns `405 reserved for future WHIP/WHEP`, so there's no call-history list to check. You can only look up a call by id (`GET /sip/calls/{id}`), and the id only arrives in the webhook. If a call is dropped before the webhook (for example at the 401), the API gives no trace of it. Hence the need for carrier-side logs, and the observability page we haven't read yet.

### Build log: first call from Twilio ESIT (2026-12-20, 06:06 PST)

- **Setup [OBS]:** DID +44 7… (Twilio test number, redacted) on a Twilio Elastic SIP trunk. Origination URI `sip:<username>@sip.rtc.live.cloudflare.com;transport=tls;destination=agent` (the `sips:` swap above). No credentials configured, as Twilio's origination URI has no field for them.
- **Result [OBS]:** call log `Status: Failed`, duration 0:00, direction `Trunking Originating`, type `sip-pstn`. **No SIP response code, no error code, and "SIP PCAP Log: Not available".** The To field shows our URI exactly as configured. No webhook request reached our Worker (`wrangler tail` showed nothing) and no `/sip/calls/{id}` can exist.
- **Finding [OBS]:** the failure is invisible from both ends. Twilio's console gives no reason, and Cloudflare's API has no failed-attempt history (see the `GET /sip/calls` 405 note). Debugging this needs a PCAP or Voice Insights on the Twilio side. [UNVERIFIED] whether the PCAP needs enabling on the trunk.
- **Our own probe [OBS]:** a TLS handshake to `sip.rtc.live.cloudflare.com:5061` with that SNI succeeds (TLS 1.3, cert CN `sip.rtc.live.cloudflare.com`). But a raw unauthenticated `INVITE` (correct URI forms, with and without `;destination=agent`, G.711-only SDP) and even an `OPTIONS` each got **the connection closed with no SIP reply**. So we did not get the documented `401` challenge from our probe. [INF] Cloudflare may silently drop anything it dislikes, or my hand-built message is missing something. Not conclusive.
- **Hypotheses, not confirmed:** (1) Twilio can't answer the digest `401`; (2) Twilio's TLS handshake or SNI fails; (3) Twilio dislikes `;transport=tls` plus the `destination` param; (4) Cloudflare drops the INVITE for another reason.

### Verified: Cloudflare's Twilio guide (read 2026-12-20, `/realtime/sfu/features/sip/twilio/`)

- [DOC] The `sips:` to `sip:` plus `;transport=tls` swap **is** the documented recipe ("For Twilio's TLS syntax, change the leading `sips:` to `sip:` and append `;transport=tls`. This encrypts signaling only. Keep any existing address parameters."). This upgrades the earlier [INF] to [DOC].
- [DOC] The only documented Twilio route is a **TwiML Bin**: `<Dial answerOnBridge="true"><Sip username="…" password="…">sip:…;transport=tls</Sip></Dial>`, attached to a number's "A call comes in". Digest credentials are supplied as attributes on `<Sip>`. The guide warns that anyone who can view the bin XML can read the SIP password.
- [DOC] Needs a paid Twilio account: trials block `<Dial><Sip>`.
- [DOC] The guide never mentions Elastic SIP Trunking. So our ESIT test (origination URI with no credentials) is off the documented path. [INF] Expect a failure at the digest challenge, but we couldn't observe it.
- [DOC] Its troubleshooting advice is to check "the SIP response on the dialed leg in Twilio's call logs" and the observability page. Our ESIT call log showed no SIP response, so that advice didn't work for us.

### Finding (confirmed by Dan in the Twilio console, 2026-12-20): Twilio Elastic SIP Trunking has no place for a destination password

- [OBS] Dan checked the trunk's Origination settings in the Twilio UI: **you cannot put a password (or any credentials) on an Elastic SIP trunk's origination URI.** This confirms the earlier [INF] from the docs desk research.
- **Consequence:** a Twilio ESIT trunk cannot answer Cloudflare's digest challenge, so it cannot deliver calls to a Cloudflare SIP config at all. This matches the failed call at 06:06 PST (zero duration, no webhook).
- **The only documented Twilio route** is therefore Programmable Voice with a TwiML Bin (`<Dial><Sip username= password=>`), which is exactly the "smart carrier" pattern this demo set out to avoid.
- **Blog-post framing:** Cloudflare's SIP dial-in requires digest auth on every INVITE, and the plain "forward this number to a SIP URI" feature on a major carrier cannot supply it. The carrier needs programmable call routing, a proxy, or a carrier that supports origination credentials (DIDWW is the best candidate).

### Decision (Dan, 2026-12-20): no TwiML, no programmable-carrier workaround

- The demo **must work with a regular SIP carrier**. TwiML Bins, TeXML and Call Control are out, even as a stopgap. Twilio ESIT is ruled out (no credentials field, see above).
- Candidates to try next: DIDWW Static Endpoint (needs TLS enabled by sales), VoIP.ms SIP URI route (TLS beta via ticket). A proxy/B2BUA would only be documented as a fallback, not the demo.

### Consequence of plain RTP: no WhatsApp Business Calling (Dan, 2026-12-20)

- [DOC] Cloudflare SIP dial-in accepts **plain RTP only, no SRTP** (an SRTP offer gets `488`). Signalling can be TLS, but media is always unencrypted.
- [INF, from general knowledge, not checked this session] WhatsApp Business Calling's SIP interface requires **encrypted media (SRTP)** as well as TLS signalling. If so, WhatsApp can't be pointed at a Cloudflare SIP address, so voice agents on WhatsApp calls can't use this feature. To verify against Meta's docs before the post claims it.
- **Blog framing:** the lack of SRTP isn't just a security footnote. It rules out a whole class of modern SIP-based sources that mandate encrypted media. Phone-network carriers still mostly use plain RTP, which is why this feature suits PSTN dial-in but not WhatsApp-style calling.
- Related: `sips:` only secures signalling (see section 5), which is how a "secure" URI can still carry unencrypted audio.

### Telnyx re-check before buying a number (2026-12-20, web search + two guides read)

- [DOC] Telnyx's SIP connection docs use credentials for **outbound calls from the customer to Telnyx** ("Outbound Calls Authentication" tab). Digest `401`/`407` challenges appear on registration and on customer-originated calls. **No page documents Telnyx presenting digest credentials to a third-party destination on an inbound (Telnyx to you) leg.**
- [DOC] Telnyx's own LiveKit guide (FQDN connection pointing at LiveKit's SIP URI, number assigned to the connection) and Vapi guide show the inbound pattern: **no credentials toward the destination.** LiveKit's side authorises by number (`numbers: [...]`), not by digest. The "Outbound Calls Authentication" credentials in the LiveKit guide are for LiveKit calling *out through* Telnyx.
- [DOC] "SIP URI Calling" (inbound to Telnyx connections) must be enabled per connection and the username must start with a letter. That is a different direction from what we need.
- [INF] So Telnyx would deliver the INVITE with an E.164 user part and no digest answer, and fail against Cloudflare as Twilio did. Not tested. Testing needs a purchased number, as there's no way to trigger a Telnyx-to-destination call without one.
- [DECISION] Don't buy a number on this evidence. Ask Telnyx support first; also ask DIDWW and VoIP.ms before buying anything.

## 11. Decision (Dan, 2026-12-20): Twilio -> our Asterisk -> Cloudflare, and the limitations are the story

- **Why:** having to ask carriers (support tickets, sales-enabled TLS) defeats the point of the demo. Twilio ESIT can't present digest credentials, so a box we control sits in between and answers Cloudflare's `401`.
- **Call path:** PSTN -> Twilio number -> Elastic SIP trunk origination URI -> **Asterisk** (inbound, plain carrier config) -> **Asterisk dials `sip:<token>@sip.rtc.live.cloudflare.com:5061;transport=tls;destination=agent` with stored digest credentials** -> Cloudflare SFU. Config templates in `asterisk/` (`render.sh` renders them with credentials from `.dev.vars` into git-ignored `asterisk/out/`).
- **Asterisk gotchas found while writing the config [OBS]:** a bare `;` starts a comment in Asterisk config files, so the `;transport=tls;destination=` URI parameters must be written `\;`. Cloudflare needs a public IPv4 in the SDP and Via/Contact, so `external_media_address` and `external_signaling_address` matter behind NAT. Keep codecs to `alaw,ulaw`, `media_encryption=no`, `direct_media=no`. [UNVERIFIED] whether PJSIP sends the right SNI, and whether `verify_server=yes` works against Cloudflare's cert chain.

### Blog-post spine: what you actually have to know (limitations section is a headline, not a footnote)

1. **No SRTP.** Plain RTP only, so no WhatsApp Business Calling and anything else that mandates encrypted media. `sips:` only secures signalling.
2. **Digest auth on every INVITE.** The carrier must answer a `401`. Twilio ESIT has no password field, Telnyx documents none, so you need a box you control (Asterisk here) or a programmable carrier (TwiML Bin).
3. **`sips:` is not what carriers want.** Rewrite to `sip:...;transport=tls`.
4. **Inbound only.** No outbound calls, no DTMF/transfer (`405`).
5. **G.711 only, 8 kHz.** The adapter hands you telephone-band audio in a 48 kHz container. No server-side denoising on Cloudflare (compare Pipecat).
6. **Failure is invisible.** Twilio shows no SIP code, Cloudflare has no call list (`GET /sip/calls` is `405`). A dropped INVITE leaves no trace on either side.
7. **Public IPv4 required**, registration-only phones can't connect, beta upgrades can drop calls.
8. **Setup is API-only** as far as we've found: no CLI command for SIP configs and no documented dashboard flow (unverified).
9. **Quirks:** unvalidated webhook URL, 1010 for Python's default user agent, string timestamps in call state, undocumented `enabled` field.

### Build log: first call that connected (Twilio -> Asterisk -> Cloudflare, 2026-12-20)

- [OBS] **The Asterisk route works at the SIP layer:** Asterisk answered the digest challenge and Cloudflare delivered `sip.incoming_call` to our webhook, and `sip.call_connected` and `sip.call_ended` followed. This is the first proof that the whole SIP leg works over TLS with a box that can store digest credentials.
- [OBS] **Webhook deliveries arrived in quick succession** (two within about 1 s, then the end event 16 s later), all answered `204`.
- [OBS] **Egress adapter payload is NOT 48 kHz stereo.** The first caller packet had a **160-byte payload** (seq 51614, timestamp 3515459704). Over the 15 s call, `bytesProcessed` on close was 118,560 = 741 packets x 160 B, i.e. 50 packets per second of 160 B. That is exactly 20 ms of 8 kHz G.711 (one byte per sample). So `outputCodec: "pcm"` appears to hand over the SIP track's native G.711 unchanged, contradicting the documented "48 kHz stereo s16le". **Dan was right** that it's 8 kHz. The timestamp looks RTP-style. [UNVERIFIED] whether it is PCMU or PCMA (next call logs the first bytes), and whether it is a payload rate of 8 kHz in the timestamp units.
- [OBS] **Consequence for our code:** we treated each payload as stereo 48 kHz and fed garbage to Flux. Needs a G.711 decode and 8 kHz to Flux (Flux's accepted rates at 8 kHz are untested).
- [OBS] **The agent track mix was rejected: `POST /mix` returned `invalid_params`** for `{sessionId: <ingest sessionId>, trackName: "agent"}` roughly 300 ms after the ingest socket connected. So the caller heard nothing. Cause unknown. Candidates: the track isn't live yet, the ingest socket was closed by Cloudflare (the tail shows the ingest socket request ended as `canceled`), or our 48 kHz stereo frames were not what ingest expects. Diagnostics added (ingest close code/reason and any message from the SFU, hex of first egress packets, raw error body).

### Build log: second call, greeting heard, no reply (2026-12-20)

- [OBS] **Dan heard the greeting.** The agent track reached the caller, so the ingest adapter and `/mix` work. The previous call's `invalid_params` on `/mix` did not recur, so it looks like a **timing race** (the track wasn't live ~300 ms after the ingest socket opened). We now retry up to 4 times on `invalid_params`.
- [OBS] **The egress adapter delivers G.711 A-law (PCMA), 8 kHz, 160 B per 20 ms packet.** Silence bytes were `d5`, the A-law idle value, and the packet timestamp advanced by 160 per packet (8 kHz units, RTP style). Cloudflare prefers PCMA when both are offered, which matches. So `outputCodec: "pcm"` is a misnomer for SIP tracks: **you get the SIP leg's native codec bytes**, not 48 kHz stereo PCM as the docs state. [UNVERIFIED] what a browser-published (Opus) track gives on egress, and whether µ-law arrives if the carrier offers only PCMU (we auto-detect from the idle byte).
- [OBS] **Ingest and egress formats differ.** The agent's 48 kHz stereo PCM played fine into the ingest adapter, while the egress gives raw 8 kHz G.711. So the adapter's ingest side does transcode PCM, and the egress side does not. This asymmetry is undocumented. [UNVERIFIED] whether ingest accepted our 48 kHz stereo because it's what the docs say, or whether it would take anything.
- **Why there was no reply:** we handed the A-law bytes to Flux as 48 kHz PCM, so it heard noise. Fix: decode G.711 (A-law, or µ-law if the idle byte says so), upsample 2x to 16 kHz by linear interpolation, and open Flux at 16 kHz (the rate we tested). The decoder is unit-checked against the standard G.711 values.
- Added logging of Flux `StartOfTurn`/`EndOfTurn` with the transcript, so the next call shows what Flux heard.

### Build log: the agent works end to end; adding tool calls (2026-12-20)

- [OBS] **"Well that worked":** Dan reported the voice agent replying to speech after the G.711 fix. Whole path confirmed on a real call: Twilio -> Asterisk -> Cloudflare SIP -> egress adapter (G.711 A-law, 8 kHz) -> decode and upsample to 16 kHz -> Flux -> LLM -> Aura 2 -> ingest adapter -> `/mix` -> caller.
- **Tool calling probe (`@cf/daily-co/phonellm-mini-alpha-2`) [OBS]:** it returns **OpenAI-style** tool calls in both modes. Non-streaming: `choices[0].message.tool_calls[{id, type:"function", function:{name, arguments:"<json string>"}}]`, `content: null`, `finish_reason: "tool_calls"`. Streaming: `delta.tool_calls[{index, id, function:{name}}]` first, then the `arguments` string arrives in **fragments** that must be concatenated. A `role:"assistant"` chunk with empty content comes first. ~26 completion tokens for a one-argument call (`neurons` 2.2). Given "where is my pizza order number 3?" with one tool defined, it called the tool correctly with `{"order_number": 3}`.
- **Demo data:** a fake "Nimble Pizza" back end (`src/orders.ts`, five orders) with two tools, `get_order_status(order_number)` and `find_orders_by_name(name)`. Also served read-only at `GET /api/orders/{n}` so the "back end" is visible in a browser. The agent's loop runs tools and calls the model again, at most 3 rounds. The system prompt asks it to say a short "one moment" phrase before a tool call, to cover the lookup latency.

### Candidate data APIs for the voice agent (tested from this machine, 2026-12-20, none need a key unless noted)

- **PokéAPI** `pokeapi.co/api/v2/pokemon/{name}`: 200 in ~0.1 s. Huge, fast, names are short.
- **Superhero API (akabab)** `akabab.github.io/superhero-api/api/id/{n}.json`: 200 in ~0.6 s. Marvel and DC characters with powerstats (intelligence, strength, speed...). Static JSON on GitHub Pages, so no key and no rate limit worth worrying about, but it is a community project.
- **Star Wars API** `swapi.dev/api/people/1/`: 200 in ~0.05 s.
- **Rick and Morty API** `rickandmortyapi.com/api/character/?name=morty`: 200 in ~0.1 s.
- **Studio Ghibli** `ghibliapi.vercel.app/films`, **Harry Potter** `hp-api.onrender.com/api/characters`, **Futurama** `api.sampleapis.com/futurama/characters`, **Open Trivia DB** `opentdb.com/api.php`: all 200.
- **TV Quotes API** `quotes.jepcd.com/quotes/random?show=The%20Office`: 200, 111,173 quotes across 31 shows. **No Ted Lasso** ("No quotes found for show Ted Lasso"). Two guessed Ted Lasso API hosts (`ted-lasso-quotes.onrender.com`, `.herokuapp.com`) were dead. A web search found no dedicated Ted Lasso quotes API.
- **Marvel's official API** (`gateway.marvel.com/v1/public/characters`): 500 without a key, so unverified. Needs a key and an MD5-signed request.
- **Dead or broken:** Simpsons quote API (`thesimpsonsquoteapi.glitch.me`, 410 Gone).

### Build log: superhero tool added (2026-12-20)

- Third tool `get_superhero(name)` backed by `akabab.github.io/superhero-api/api/all.json`. [OBS] The dataset is **563 characters** (not the ~730 the project's name suggests), a single 918 KB file that loads in ~0.2 s, with **no search endpoint**, so the Worker fetches it once per isolate (cached 24 h at the edge) and matches names itself: exact, then prefix, then substring, shortest name first ("thor" finds Thor, not Lex Luthor).
- [OBS] Data quirks that will come out in conversation: Thor's `publisher` field is "Rune King Thor", Captain America's strength is 19, Doctor Strange's strength is 10 (intelligence 100). Worth a laugh in the post, and a reminder that the agent repeats whatever the data says.
- Prompt: "who would win" questions look up both characters (two tool calls in one round), then give a short verdict mentioning at most two numbers. Tool dispatch is now `src/tools.ts` (async, never throws, returns `{error}` so the model can say the lookup failed).
- Local test: 9 of 10 names resolved (Gandalf correctly not found).

### Build log: voice changed to a British one (2026-12-20)

- Dan: the American voice (Asteria) "doesn't work well" on a phone line. Switched to `pandora`.
- [DOC] Cloudflare's `@cf/deepgram/aura-2-en` page lists 40 `speaker` values but **gives no accent or gender for any of them**, so you can't choose a voice from the Cloudflare docs alone. [DOC, Deepgram TTS models page] `pandora` = British (en-gb) feminine, "smooth, calm, melodic, breathy", for IVR and informative use. `draco` = British masculine, "warm, approachable, baritone". `hyperion` and `theia` are Australian. [UNVERIFIED by ear] that the Cloudflare-hosted voices match Deepgram's descriptions.
- The accent is the only thing the voice setting changes. Aura 2 still renders from text, so it is not tuned for 8 kHz: the audio goes out at 48 kHz and Cloudflare transcodes down to G.711 for the phone. That narrowband step may be part of why some voices sound worse on a call.

### Build log: browser UI removed (2026-12-20)

- Dan is showing off the voice agent over SIP, so the Worker no longer serves any web page. `public/` (the conference room's join page and client) was moved to the scratchpad, not deleted, and the `assets` block was removed from `wrangler.jsonc`. `/` now returns a plain `404 not found`. The conference-room Worker code (`src/room.ts`, `/ws`, `/api/publish|subscribe|answer|close`) is still in the repo, but has no UI, so it is effectively dormant until a page is restored. `GET /api/orders/{n}` still serves the pizza data.

### Build log: system prompt moved to `src/system-prompt.md` (2026-12-20)

- The agent's system prompt was a string concatenated with `+` in `agent.ts`. It is now `src/system-prompt.md` (headed sections: role, how to speak, about this demo, tools), imported as text: `import SYSTEM_PROMPT from "./system-prompt.md"`. Needs a `rules` entry in `wrangler.jsonc` (`{"type":"Text","globs":["**/*.md"],"fallthrough":true}`) and a one-line `declare module "*.md"` in `src/text.d.ts`. [OBS] Wrangler bundles it as a separate text module next to `worker.js`. The wording is the same as before, just organised, so behaviour should not change.

### Build log: switched to pnpm (2026-12-20)

- Dropped `package-lock.json` and `node_modules`, installed with pnpm 12.18 (`packageManager` pinned in `package.json`, lockfile is `pnpm-lock.yaml`). Resolved `wrangler` 4.176.0 and `typescript` 5.9.3.
- [OBS] pnpm blocks dependency install scripts by default and the install **fails** with `ERR_PNPM_IGNORED_BUILDS` until you approve `esbuild` and `workerd` (both download native binaries). In pnpm 12 the approval lives in `pnpm-workspace.yaml` (`allowBuilds`), written by `pnpm approve-builds esbuild workerd`. The old `"pnpm": {"onlyBuiltDependencies": [...]}` key in `package.json` was ignored. A fresh clone needs only `pnpm install`, since the approval is committed in that file.
- Commands from here: `pnpm run check`, `pnpm exec wrangler deploy`, `pnpm exec wrangler tail cloudflare-sip-demo`.

### Build log: migrated from `wrangler.jsonc` to `cloudflare.config.ts` with `cf migrate` (2026-12-20)

- **Not JSON, TypeScript:** the new format is `cloudflare.config.ts` (`defineConfig` from `cf/config`, with `bindings.*` and `exports.*` helpers). `wrangler.jsonc` is gone (backup in the scratchpad).
- `cf migrate --dry-run` previews and wrote nothing. The real run needed **`--force`** because the worktree wasn't clean (nothing here is committed yet). It wrote `cloudflare.config.ts` and `wrangler.config.ts`, added `cf` (`^1.2.0`) to `package.json` and updated the lockfile. [OBS] Global `cf` here is `1.0.0-beta.30`, the project dependency is newer.
- **What moved where [OBS]:** bindings (`ROOM`, `AGENT` Durable Objects, `AI`) and the DO classes (`exports.durableObject({storage:"sqlite"})`) went to `cloudflare.config.ts`. The **`*.md` text-module rule** (for `src/system-prompt.md`) went to `wrangler.config.ts` via `defineWranglerConfig`, i.e. the Wrangler-only settings still live in a second file. The **DO migration tags (`v1`, `v2`) disappeared**: the new config declares the class and its storage type and no tag history. [UNVERIFIED] how `cf deploy` reconciles that with the already-deployed classes.
- **Secrets are not migrated:** `cf migrate` never reads `.dev.vars`; it just lists it as an `[info]` item. We declared the five secrets the Worker reads by hand as `bindings.secret()`. [DOC] Without `secrets.required`, local dev binds every key in `.dev.vars`, which would include `SIP_PASSWORD`. Declaring them is the tidy fix.
- **Types:** `cf` generates `.cloudflare/types/index.d.ts` (git-ignored, includes runtime types), replacing `worker-configuration.d.ts`. `tsconfig.json` now points there, and the `types` script is `cf workers types`.
- **Scripts:** `dev` is `cf dev`, `deploy` is `cf deploy`. [OBS] `cf deploy` "delegates to Wrangler" for the build, so `wrangler` stays a dev dependency.
- Validation: `pnpm run check` passes, and `cf deploy --dry-run` shows the same 35.85 KiB upload and the same three bindings as the old config. **Not deployed yet.** A real `cf deploy` replaces any active traffic split with a 100% rollout.

### Build log: spoken announcements to individual callers in the conference room (2026-12-20)

- Dan's point: every phone has **its own mix** (`POST /sip/calls/{id}/mix`), so audio can be sent to one particular caller and nobody else, e.g. "you've connected" at the start. That is the SFU model working for us: a mix is per call, not per room.
- **Design:** a new Durable Object `Announcer` (one per announcement): creates an ingest adapter (track `announce`), waits for the adapter's socket, speaks the text with Aura 2, then closes. The Room adds that track to **only that caller's** mix while it plays and removes it afterwards. Shared voice and frame settings moved to `src/voice.ts`. Adapter route `/adapter/announce/{id}` (HMAC token, as for the agent).
- **When it speaks (decided in the Room's `#updateMixes` by comparing how many other participants a caller can hear):** on connect ("You've connected. You're the only one here at the moment" or "...There are N other people here"), "Someone just joined", "Someone just left", and "Everyone else has left. You're the only one here now." A message is skipped, not queued, if one is already playing to that caller.
- **Gotcha handled [OBS from the agent]:** the freshly created adapter's track may not be live when the mix is first posted (`invalid_params`), so the mix update retries up to 4 times, 300 ms apart.
- **Untested:** none of this has run on a call. Needs a deploy. Note also the Room is only reachable when Asterisk routes a number to `;destination=room`.

### Build log: very British persona (2026-12-20)

- `src/system-prompt.md` has a new "Personality" section (polite butler, dry understatement, British spelling, at most one small joke a reply, keep it short) and the greeting is now "Good day, and welcome to the Cloudflare SIP demo line. How may I be of service?". (The greeting had already been changed from "S I P" to "SIP" by Dan, so we keep "SIP".) Voice is `pandora` (British female); personality and accent are separate settings, so the prompt changes the wording and the voice changes the sound.

- Voice changed from `pandora` to `draco` (British male, "warm, approachable, trustworthy, baritone" per Deepgram) to suit the butler persona. The voice constant now lives in `src/voice.ts`, so the agent and the room announcements always sound the same.

### Build log: first real `cf deploy` (2026-12-20)

- [OBS] `cf deploy` delegated the build to Wrangler, reported **"Durable Object exports reconciliation: Created: Announcer"** and left Room and AgentCall alone. So the new config format handled the added class without any migration tag. Version `9460131c-1d7d-4ee1-ad04-99131a8b9e73`. Upload 42.83 KiB.
- [OBS] **Secrets survived the switch from `wrangler deploy` to `cf deploy`:** a self-signed webhook (HMAC with the signing secret) got `400 unknown app or config`, which is the app-ID check, so the signing secret and app ID are both present. An unsigned request still gets `401`.
- Live now: draco voice, British persona, per-caller announcements in the room, tool calls (pizza, superheroes).

### Decision (Dan, 2026-12-20): every caller goes into the one conference room

- The conference room is a plain conference without the agent. Routing between room and agent by number or menu is dropped: **all calls go to one destination**, chosen when the Asterisk config is rendered (`DEFAULT_DEST`, default `room`; `DEFAULT_DEST=agent ./asterisk/render.sh` switches back to the assistant). The old `ROOM_DID` number match is gone.
- Consequence: while the dialplan says `room`, **the voice agent can't be reached by phone**, though it is still deployed behind `;destination=agent`.

### Verified from our own blog (2026-12-20): WhatsApp Business Calling needs TLS, SRTP and Opus

- [DOC, nimblea.pe/blog/whatsapp-business-calling-with-sip, our own post] "SIP over TLS is mandatory. SRTP for media (or DTLS if you're using WebRTC). Opus is the required codec." This upgrades the earlier [INF]: WhatsApp can't be pointed at Cloudflare SIP for **two** reasons, no SRTP **and** G.711-only versus Opus-required. An Asterisk box could in principle bridge the two (untested).

### Blog draft (2026-12-20)

- First draft in `blog/cloudflare-sip-dial-in.md`. Open items are marked `TODO` and `(check)`; there's a pre-publish checklist in a comment at the top.

### Blog post created as a draft in EmDash (2026-12-20)

- Created through the EmDash MCP (`nimblea.pe`, connected with `/mcp`): collection `posts`, id `01MAA27MX2ESGA48Z56SGKXYGW`, slug `cloudflare-sip-dial-in-voice-agent` (will be `/blog/cloudflare-sip-dial-in-voice-agent`), **status draft**, author Dan. Not published.
- The `posts` fields are `title`, `date`, `excerpt` ("Blurb"), `featured_image` ("Hero image"), `author` (a reference to `team_members`) and `content` (Markdown is converted to Portable Text). It round-trips: code fences, the diagram and links survived, ordered lists come back numbered `1.` throughout (renders as a list).
- The local file `blog/cloudflare-sip-dial-in.md` is now the older copy. The CMS version has the house "Need help?" section and "- Dan and the Nimble Ape team" sign-off added, and the frontmatter and pre-publish comment removed.
- Still open before publishing: two `TODO` paragraphs, the `REPO_URL` placeholder, two `(check)` claims, no hero image, no category or tags.

### Blog draft edits (2026-12-20): Dan's rewritten intro, and "your backend can be anything"

- Dan rewrote the intro in the CMS. We fixed typos ("a more than a little" to "more than a little", VOIP to VoIP, TWIML to TwiML, cloudflare to Cloudflare), split the long thesis paragraph under a new "Our starting thesis" heading, and softened the Telnyx claim to match section 1 (Twilio confirmed by testing; Telnyx is a reading of its docs, untested).
- Dan's point: **the demo isn't tied to a Worker.** [DOC] The webhook is any HTTPS URL (no Cloudflare-specific host is required, max 16,384 bytes), SIP call control is plain REST with a bearer token, and the WebSocket adapters connect out to any `wss://` address we give them. Added a "Your backend can be anything" subsection and changed the diagram label. We only ran it on Workers, and the post says so.
- The CMS draft is at version 4, still a draft. `blog/cloudflare-sip-dial-in.md` locally is the old copy and no longer matches.

- **Telnyx (Dan, 2026-12-20): "we know from previous experience this doesn't work."** A plain Telnyx connection can't present digest credentials to a destination or set a static user part. The post now says so in the intro and in section 1, credited to earlier projects, and says we did not re-test it in this build. The docs reading in the Telnyx re-check above agrees. This supersedes the "[INF] untested" labelling for the blog. CMS draft is at version 5, still a draft.

- Blog wording (Dan, 2026-12-20): the "does not have to run on Cloudflare" line didn't make sense. Reworded to say the Cloudflare HTTP and WebSocket side is small and doesn't have to run on Cloudflare, **but if you're doing Cloudflare SIP you'll want everything else Cloudflare offers: Workers, Durable Objects, and Workers AI including STT and TTS.** The subsection is now "Does the backend have to be Cloudflare?" and answers "No, but we'd suggest running it on Cloudflare". CMS draft at version 7, still a draft. (A CMS save bumped the version to 6 mid-edit with identical text, which caused one CONFLICT on update; re-reading and retrying fixed it.)

- Blog (Dan, 2026-12-20): SIP config creation is **API-only, as far as we can tell** (not in the dashboard, and `cf` has no SIP command). Step 1 of "How it works" now says so, and the section 6 bullet matches, minus its `(check)` marker, plus a line that the password is shown only once. Dan's remark ("you can't do this via the UI it seems?") is the basis, so it is hedged "as far as we can tell". CMS draft at version 8, still a draft.

- Blog style (Dan, 2026-12-20): the sentence "A Node, Go or Python service on a VM, or in your own data centre, should work the same way, but we only ran it on Workers, so treat that as the docs' promise and not something we tested" read as AI-written. Replaced with "Anything that can take an HTTPS request and open a WebSocket should work too, though we've only run it on Workers." Lesson for further edits: short, plain, no stacked hedges or "treat this as...". CMS draft at version 9, still a draft.

### Public demo number (Dan, 2026-12-20)

- The post now has a "Ring it" section near the top: **+44 1304 796732** is connected to the voice agent "for a few days" (switched off afterwards). Wording: it's a very British butler, try pizza order 3 or Hulk versus Thor, it's an AI and a demo so don't tell it anything private, and if it doesn't pick up it has been switched off. CMS draft at version 10, still a draft.
- Asterisk side: `DEFAULT_DEST=agent ./asterisk/render.sh` renders the dialplan so every call goes to `;destination=agent`. Dan has to install it on the box and reload the dialplan. While it says `agent`, the conference room is unreachable by phone.
- [OBS] **The agent has no call-length cap and no concurrency limit.** A public number means anyone can hold a call open and run up Workers AI (Flux per audio minute, Aura per character, LLM tokens) and Twilio minutes. Not yet changed.

- Blog tone (Dan, 2026-12-20): "This is the part we would have liked to read before starting" implied the docs let us down. It's a brand new first-release beta and we knew there'd be things we wanted more from. Reworded the limitations intro ("a brand new feature, in beta and in its first release, so we expected some rough edges and a few things we'd want more from. Here is what we ran into, and what we'd like to see next.") and softened three lines with "yet"/"currently" (adapter doc mismatch, docs not linking to each other, no call history). Frame for any more edits: expected rough edges in a first release, not a complaint. CMS draft at version 11, still a draft.

- Blog (Dan, 2026-12-20): removed the "Two Asterisk traps we hit" paragraph: for an Asterisk-fluent author those aren't traps, and presenting them as discoveries was wrong. (The `\;` comment gotcha and the public-IPv4 note stay in these notes section 11 only.) Replaced with the real cost of the workaround: **with Asterisk in the middle, all the signalling and all the media now go through a box we run**, whereas the point of the feature, and of our thesis, was carrier straight into Cloudflare with no media server or SIP stack of our own, which wasn't possible in the setup we pushed for. Also reworded "Our fix is boring and it works" to "Our workaround is to put a box we control in the middle". CMS draft at version 12, still a draft.
- [IDEA, untested, not in the post] A SIP *proxy* that only answers Cloudflare's digest challenge (for example Kamailio with UAC auth) and leaves the SDP alone might keep the media going carrier to Cloudflare directly, which would remove the media hop. Needs the carrier to send the right user part, which Twilio ESIT can set (fixed origination URI). Worth a try before the follow-up post.

- Blog (Dan, 2026-12-20): new limitation "2. TLS on a SIP trunk is still rare". Cloudflare wants TLS for signalling, many carriers don't offer it, and where they do it's often only on request or at an extra cost. Some are getting better: DIDWW and VoIP.ms both document a TLS option. Wording is careful: DIDWW enables TLS through sales and VoIP.ms has it in beta behind a ticket, and we haven't tried either, and the post does **not** claim they are free (we don't know their pricing). Later limitations renumbered 3 to 7. CMS draft at version 13, still a draft.

### WhatsApp codec correction (Dan, 2026-12-20)

- Dan: WhatsApp now allows G.711. [DOC, checked 2026-12-20 against Meta's Cloud API Calling docs via search: developers.facebook.com/documentation/business-messaging/whatsapp/calling and /calling/sip] Opus is the default and always offered; `PCMA` and `PCMU` can be added as additional codecs. Media security is ICE + DTLS + SRTP, or SDES SRTP (which must be explicitly enabled); SIP also needs TLS. A third-party post (Retell AI community) reports its SIP endpoint takes G.711 and G.722 but not Opus, which is one provider's limitation.
- So the earlier blog claim "TLS, SRTP and Opus" was out of date. **SRTP alone** rules WhatsApp out of Cloudflare SIP (plain RTP only). The post's section 4 is now titled "No SRTP, which rules out WhatsApp Business Calling" and says the codec used to be a second problem but G.711 is now allowed. The bridging idea changed from "transcode" to "bridge SRTP to plain RTP". CMS draft at version 14, still a draft.
- Nimble Ape's own earlier WhatsApp post (Sep 2025, nimblea.pe/blog/whatsapp-business-calling-with-sip) says Opus is required and may want a note or update.

### WhatsApp and digest auth (Dan's hunch, checked by search 2026-12-20)

- [DOC, Meta's Cloud API Calling SIP docs and integration guides, seen via search excerpts only] **Meta generates the SIP user password**, unique per business phone number + app, fetched from the get-call-settings endpoint. For business-initiated calls Meta challenges our INVITE with a `407`; for user-initiated calls Meta recommends we challenge its INVITE with digest auth (optional). Asterisk examples use the business phone number as the digest username and the Meta password.
- [OBS from a community thread, unconfirmed by Meta] WhatsApp's INVITE carries the business number as the user part (plus `;transport=tls`), even with `request_uri_user_params` empty. No documentation found for setting a custom user part.
- [INF] So WhatsApp could answer a digest challenge, but with its own number and Meta's password, not Cloudflare's token username and password. Same two mismatches as the carriers (user part and credentials), on top of SRTP. Untested. Not in the post yet; suggested sentence: "Ironically, WhatsApp does support digest authentication, but Meta generates the password itself, so it couldn't present Cloudflare's credentials either."

- Blog (2026-12-20): added to the end of section 4: "Ironically, WhatsApp does support digest authentication, but Meta generates the password and Cloudflare generates its own, and you can't set either, so they could never match." Basis: Cloudflare's create-config body only takes `name` and `webhook`, and rotate-credentials only a grace period (our API notes); Meta generates the SIP user password (its docs, via search excerpts). Claim limited to the password, not to user parts. CMS draft at version 15, still a draft.

- Blog (Dan, 2026-12-20): replaced "We haven't needed it yet" in the denoising bullet. It wrongly implied denoising isn't important. Now: "We left it out because this is a proof of concept, but a real voice agent needs it: callers are in cars, kitchens and the street, and background noise hurts speech recognition and can trigger false interruptions." Dan's point: denoising matters more, not less, for real voice agents. Still open: the Pipecat `(check)` claim in the same bullet. CMS draft at version 16, still a draft.

- Blog (Dan, 2026-12-20): (1) New limitation **"5. G.711 means 8 kHz audio, and the phone network has moved on"**: G.711 is narrowband (nothing above ~4 kHz), but in some regions and between some endpoints, mainly mobile phones, the PSTN can now deliver HD voice. Limiting STT to 8 kHz costs accuracy before the audio reaches the model, and upsampling afterwards (as we do for Flux) restores nothing. Wish: wideband codecs, G.722 and Opus the obvious candidates. The old adapter-audio section (now 6) points back to it. Later sections renumbered: adapter audio 6, silent failures 7, small gotchas 8. (2) Closing line before the code link: "It's early, and a first release is allowed some rough edges. The core idea, a phone call as just another track in your SFU, is a good one, and we're looking forward to it becoming more fully fledged." CMS draft at version 17, still a draft.
- [UNVERIFIED] The HD-voice claim is Dan's and general knowledge, not source-checked this session. It is hedged in the post ("in some regions, and between some endpoints, mainly mobile phones"). Interconnect between carriers often still drops to G.711, so a real call being HD end to end depends on both ends and every hop.

- Blog (Dan, 2026-12-20): removed ", with nothing above about 4 kHz" from section 5. It now reads "G.711 is 8 kHz audio: the narrowband sound of an old phone call." CMS draft at version 18, still a draft.

- Blog (Dan, 2026-12-20): end of section 5 now names AMR-WB: "We'd like to see wideband codecs supported. G.722 and Opus are the obvious candidates, but AMR-WB is the one we'd most like to see, because it's what the mobile network actually gives you. It comes with its own challenges, so we're not expecting it overnight." The post doesn't spell out the challenges (Dan didn't, and I didn't want to guess: likely codec complexity, payload-format modes and licensing, none checked). CMS draft at version 19, still a draft.

### Repo and post updates (2026-12-20)

- **Repo created and pushed (private):** github.com/nimbleape/cloudflare-sip-demo, one commit on `main`, no co-author trailer (Dan's instruction). Left out: `.dev.vars`, `asterisk/out/` (git-ignored) and the stale local `blog/` copy (the post lives in EmDash). Redacted the personal Twilio test number from this file before committing. **Flip to public before the post goes live** (`gh repo edit nimbleape/cloudflare-sip-demo --visibility public --accept-visibility-change-consequences`). The post's link currently points at it.
- **Pipecat (Dan, 2026-12-20): "pipecat does have pluggable audio filters."** Taken as confirmed, `(check)` removed from the post.
- **Cloudflare docs links added to the post** (Dan: "link to the cloudflare sip docs a bit more where relevant"). All URLs checked to return 200 first: SIP dial-in overview, API reference (create config, mix, REST), provider requirements (digest, G.711 and plain RTP), webhooks (HTTPS endpoint), Receive a call (accept within 30 s), Twilio guide (TwiML Bin, `sips:` to `sip:`), WebSocket adapter docs (twice), AI audio pipelines example, `sip-phone-room` on GitHub, SIP troubleshooting guide (observability), and the limits page `#sip-dial-in`. CMS draft at version 21, still a draft.

- **Repo made public (Dan, 2026-12-20):** github.com/nimbleape/cloudflare-sip-demo is now public (anonymous fetch returns 200), so the link in the post resolves. Note this edit to `NOTES.md` is local until committed and pushed.

- **Hero image (2026-12-20):** generated with the blogs repo's `scripts/hero.mjs` (Nimble Ape orange, "Blog:" over the title, Dan's portrait, logo), using the short title "Phone calls into Cloudflare's SFU" (the full title is also an option). Dan uploaded `hero-short.jpg` (1500x500) in the EmDash media library and attached it to the draft himself (CMS version 22). The media record's alt text is set to "Blog: Phone calls into Cloudflare's SFU", but the post's hero field showed an empty alt when last read. Draft still unpublished.
- **Still open before publishing:** the two `TODO` paragraphs (how the agent and the conference line sounded on real calls), a call-length cap and a concurrent-call limit on the public number, and the post's hero alt text.

- Blog (Dan, 2026-12-20): removed both `TODO` paragraphs (the voice-agent "how it sounded" and the conference-line "not heard on a real two-phone call" notes). Text was byte-identical to my previous save beforehand, so no edits of Dan's were lost. The hero image attachment is kept. **Honesty note:** the conference line has still never been tested on a real two-phone call. The post now only says we "could add" announcements and ends by saying we'd like to "see how the conference sounds with several people", which is the only remaining signal. CMS draft at version 23, still unpublished.

- Blog (Dan, 2026-12-20): section 4 now says SIP isn't the only way WhatsApp can reach the SFU: **WhatsApp Business Calling also supports WebRTC, signalled through the Graph API and webhooks**, and the SFU speaks WebRTC, so handling those webhooks and API calls yourself "you should be able to get WhatsApp Business calls into the SFU today, just not through the SIP feature. We haven't tried it." (Dan wrote "graphql webhooks"; it is the Graph API, corrected in the post.) Basis: Meta's calling docs (via search excerpts) list WebRTC (ICE + DTLS + SRTP) with Graph API + webhook signalling as the default mode, SIP as the alternative. Section 4's title now ends "...over SIP", and the closing "next we'd like to try" line says WhatsApp "either over WebRTC straight into the SFU or bridged through Asterisk". Untested. CMS draft at version 24, still unpublished.

- Blog (Dan, 2026-12-20): added a promise of a follow-up: the WhatsApp-over-WebRTC-into-the-SFU paragraph in section 4 now ends "We haven't tried it, but we'll do a follow-up blog post on that scenario." **That is now a public commitment to write a second post**, so that scenario (Graph API webhooks and calls, Meta's SDP offer and answer, the SFU's session and track API, SRTP/DTLS, Opus) needs building and testing. CMS draft at version 25, still unpublished.

### Call-length cap on the public number (2026-12-20)

- Dan: "call length is a great idea... lets limit it in cloudflare??" [DOC, checked] Cloudflare's SFU limits page and the SIP API page list only inactivity and webhook timeouts. **There is no maximum call duration setting for SIP calls**, so the cap is enforced in our own Worker.
- Implementation (`src/agent.ts`): when a call is accepted, the `AgentCall` Durable Object sets an **alarm** for `MAX_CALL_MS` = 3 minutes. When it fires, `alarm()` stops any reply in flight, says "I'm afraid that's all the time we have for this demo…", waits for the audio to play out, calls the SIP API's `POST /calls/{id}/terminate` (reason `time_limit`), and tears down the adapters. While closing, Flux events are ignored. The alarm is cleared when the call ends, and `callId` is persisted so the alarm still works if the object was evicted.
- [UNTESTED on a real call at the time of deploy]: needs a call that stays on the line for three minutes. Not done: a **concurrent-call limit** (needs a counter in a shared Durable Object).

### Christmas tools added to the voice agent (2026-12-20)

- New `src/christmas.ts`, wired into `src/tools.ts`, with four tools (all keyless APIs, tested live from this machine before deploy): **`get_weather(place)`** via Open-Meteo (North Pole, Rovaniemi/"Santa's village" built in, any other place via Open-Meteo's geocoding API; returns Celsius, wind, snowfall, conditions), **`get_christmas_recipe(dish)`** via TheMealDB (mince pies, Christmas pudding trifle, Christmas cake, any other dish too; ingredients plus the first 900 characters of the method), **`tell_christmas_joke(topic?)`** via icanhazdadjoke (falls back to "christmas" if a topic has no jokes), and **`days_until_christmas`** (no API, UK-time date maths: 5 days on 2026-12-20). System prompt updated (temperatures spoken in whole degrees with "minus", recipes in short, jokes as setup then punchline, tool failures admitted).
- [OBS] Open-Meteo returned `503 "The service is overloaded"` once on first try and `200` on retry; the tool's error path hands the model an error instead of throwing, and the prompt tells it to say so briefly.
- [OBS] TheMealDB's search is not Christmas-only: "pizza" returns a "Cassava pizza" recipe, which is fine. The tool description steers the model to Christmas dishes.
- [OBS] Live values when tested: North Pole -14 C, wind 15 km/h, light snow; Rovaniemi -1 C; London 8 C.
- Untested on a real call. Pizza and superhero tools kept. Local test harness: `scratchpad/xmas.test.mjs` (esbuild-bundled, because Node's native TS runner can't resolve extensionless imports).

- Blog (Dan, 2026-12-20): added a closing paragraph after "It's early, and a first release is allowed some rough edges...": "We've talked to our friends at Cloudflare, who reassure us that improvements are coming. This is the very first release, after all, so rough edges were always going to be part of the deal, and we'll be watching it grow." The claim that Cloudflare gave that reassurance is Dan's, from his own conversations; the post attributes it to "us". CMS draft at version 27, still unpublished.

- Blog (Dan, 2026-12-20): "Ring it" now lists example questions to ask the agent (North Pole and Santa's village weather, mince pies, a Santa joke, sleeps until Christmas, pizza order 3, Hulk versus Thor). CMS draft at version 28, still unpublished. The three-minute call limit is deliberately **not** mentioned in the post until it has been tested on a real call.
- Dan also has a **US Twilio number** for testing and wants it offered in the post as well. Number not yet given; the same Asterisk dialplan would need to receive it (Twilio trunk origination to the Asterisk box).

- Blog (Dan, 2026-12-20): "Ring it" now offers **two numbers**, UK +44 1304 796732 and US +1 917 456 9642 ("use whichever is closer to you"), and says both are switched off after a few days. CMS draft at version 29, still unpublished. **Needs on Dan's side:** the US Twilio number must point at the same trunk/Asterisk box. My dialplan (`DEFAULT_DEST=agent`) sends every call arriving from Twilio to the agent whatever number was dialled, so Asterisk needs no change, but nothing has been tested on the US number. The 3-minute call cap applies to both. US inbound minutes are billed by Twilio.

- Call cap changed (Dan, 2026-12-20): `MAX_CALL_MS` is now **60 seconds** (was 3 minutes), deployed. A one-minute cap makes a test call quick: ring, ask one thing, and the goodbye should come at about the 60 s mark, followed by a hang-up. Still untested on a real call. Consequence: a caller gets roughly one or two exchanges after the greeting, so the "Ring it" examples are best asked one at a time. The post still doesn't mention the limit.

### Concurrent-call limit of 5 (2026-12-20)

- Dan: "concurrent session... set it to 5?" Built a `CallLimiter` Durable Object (singleton named "agent", `src/limiter.ts`) holding the in-progress call ids with timestamps. `AgentCall.#start` asks it for a slot (`acquire`, max `MAX_CONCURRENT_CALLS` = 5) before accepting. If the line is full, the call is **rejected with SIP 486 "Busy Here"**, so the caller hears a busy tone; teardown gives the slot back (`release`). **Slots expire after twice the call cap (2 minutes)**, so a missed hang-up event can't hold one forever. The pure bookkeeping is in `src/slots.ts`, unit-tested in Node (8 checks: fills to 5, sixth refused, retried webhook for an admitted call doesn't take a second slot, freed slot reusable, expired slot reclaimed).
- **Live test (no real callers involved):** six signed fake `sip.incoming_call` webhooks fired at once with made-up call ids. Result in the Worker logs: **5 took a slot** (then failed at accept, as fake calls must) and **1 hit "line busy, rejecting"**; a follow-up call afterwards got a slot, so slots are released. The reject itself returns 400 for a fake call id (caught), so **what a real caller hears on the 486 is untested.**
- [DOC] `cf deploy` again reconciled the new class: "Created: CallLimiter". RPC on a Durable Object stub needed a cast, because the generated `Env` types don't know which class a binding holds.
- The limiter only covers the agent path. Version `01801808-ac87-4910-bffb-f26edc5c3b8a`.

### What danjenkins-69 reported about the live Asterisk box (2026-12-20)

- [from the other Claude session, which looked at the box read-only] Both demo numbers are routed to Cloudflare with `destination=agent`, via `[DID-Extensions]` (`+441304796732` and `+19174569642` -> `Goto(Cloudflare-Agent,s,1)`). The box's layout is **not my template**: context `Cloudflare-Agent`, endpoint `cloudflare-endpoint`, URI `sips:<user>@sip.rtc.live.cloudflare.com:5061;destination=agent` set in the `Dial()` string (Asterisk drops params from an AOR contact), 60 s dial timeout, no call-length limit on the box, shared `transport-tls` with `verify_server=no` (Cloudflare's certificate is **not verified**). Twilio calls match on the `X-Twilio-AccountSid` header, not on a context named `from-twilio`. The UK number also has a WhatsApp route to an echo test.
- That session believed **no call had completed to Cloudflare yet**, going on one failed attempt at 14:47 UTC. That is out of date: our own Worker logs show real calls reaching Cloudflare and the agent answering from about 14:53 UTC onwards, and Dan heard the greeting and the replies.

### First real test of the Christmas tools, call cap and limiter path (Dan, 2026-12-20, ~17:23 UTC)

- [OBS, from the Worker logs and the SIP call record] A real call: greeting played, Flux heard "Can you tell me about the weather in the north" / "North Pole" / "How do you make mince pies?", the agent called **`get_weather {"place":"North Pole"}`** (returned -14 C, 15 km/h, snow) and **`get_christmas_recipe {"dish":"mince pies"}`**, and spoke the results in character ("about minus fourteen degrees, with a light snow drift and a gentle fifteen-kilometre breeze"). Barge-in fired twice. Flux misheard "North Pole" once as "The North Powell".
- [OBS] **The one-minute cap works end to end:** the alarm fired exactly 60 s after the call started (17:23:08 to 17:24:08), the agent spoke the goodbye, and Cloudflare's own record of the call says `terminatedReason: "time_limit"`, i.e. our `terminate` call ended it. An earlier four-second call ended `caller_bye`.
- [OBS] One transient `POST /mix` 400 `invalid_params` right at the start (the known fresh-track race); the retry worked and the greeting played.
- [GAP] Which number was dialled is not visible from Cloudflare: the call record's `sipTo` is the Cloudflare address Asterisk built, not the DID. So the **US number has not been confirmed to work**; the UK/US distinction needs Dan to say which he rang. The busy tone for the 6th caller is also still untested with a real caller.

### PUBLISHED (2026-12-20, 17:26 UTC)

- The post is live: https://nimblea.pe/blog/cloudflare-sip-dial-in-voice-agent (HTTP 200; title, both numbers, the "Ring it" section, the repo link, the closing line and the hero all present; listed on the blog index). Published from CMS version 29 via the EmDash MCP, `publishedAt` 2026-12-20T17:26:24Z. Published after Dan confirmed a caller reached the demo on the US number; the UK number and the one-minute cap had been confirmed on his own call.
- **Follow-ups owed:** (1) switch the two numbers off "after a few days" as the post promises (Asterisk dialplan or the Twilio side); (2) a follow-up post on **WhatsApp Business Calling over WebRTC into the SFU**, promised in section 4; (3) the inline-code styling fix in `company-blogs-template` (`src/styles/globals.css`) is **not deployed**, so inline code on the live page is still plain `<code>` without the pill style; (4) the post has no category or tags and blank SEO fields.

- Blog (Dan, 2026-12-20, after publication): added a closing paragraph after the "friends at Cloudflare" one: "We only see good things coming from this. Horizontally scaling compute, your AI models, and speech-to-text and text-to-speech all running close to one another, with the phone network now arriving in the same place, holds a lot of promise for voice agents. There's no media server or inference box to look after, and keeping the pieces close together should help with latency too. We're excited to see where it goes." The latency sentence is hedged ("should help"): we only measured Aura's time to first audio (175 to 235 ms), not end-to-end. Editing a published post stages a draft, so it needed `content_publish` again; republished and checked on the live page.

### WhatsApp Business Calling via the Graph API into the SFU: feasibility check (2026-12-20)

- [DOC, Meta Cloud API Calling docs, fetched] In Graph API + webhooks mode the media is WebRTC (ICE + DTLS + SRTP), Opus by default with PCMA/PCMU as additional codecs. Flow for a user-initiated call: a `connect` webhook carries WhatsApp's **SDP offer** (`ice-options:trickle`); the business may `pre_accept` (recommended, lets the media connection establish first) and then `accept`, both `POST /{phone-number-id}/calls` with `session: {sdp_type: "answer", sdp}`. **The SDP answer in `accept` must match the one given to `pre_accept`.** Needs the `calls` webhook field subscribed, an eligible number (2,000-unique-recipient daily messaging limit, or sandbox accounts and public test numbers). I saw no renegotiation action in the reference (only connect, pre_accept, accept, reject, terminate).
- [DOC, Cloudflare SFU] "A Realtime SFU session has one WebRTC PeerConnection and one offer/answer state machine." Pulling a track into a session makes the **SFU send its own offer** (`requiresImmediateRenegotiation: true`) which the peer must answer via `PUT /sessions/{id}/renegotiate`. Our room's browser client avoids this by using a separate session per subscribed track.
- [OBS, probe against our real SFU app, no WhatsApp involved] Hand-built offer shaped like WhatsApp's (one `m=audio`, Opus 111, `sendrecv`, `setup:actpass`) posted to `tracks/new` with a local track: **the SFU answers with `a=recvonly`, `a=setup:passive`**. So a single WhatsApp m-line yields caller-to-SFU audio only. Pulling a remote track into that session returned `425 "Session is not ready yet... PeerConnection is connected"` because the fake peer never connects, so **the downstream half (SFU to WhatsApp) was NOT observed**; per the docs it would need an SFU-initiated offer, i.e. a renegotiation Meta's API doesn't appear to offer.
- [INF] Conclusion: pointing WhatsApp's offer straight at the SFU gives one-way audio. Two-way almost certainly needs a small WebRTC endpoint in between that answers Meta's offer with a real WebRTC stack and acts as an ordinary two-session client of the SFU (publish one session, subscribe another). Workers can't run a WebRTC stack, so it would be a container (Cloudflare Containers, as in Cloudflare's cloud-gaming example) or any host (Pion in Go fits Nimble Ape). Upside: WhatsApp audio is Opus, so a voice agent would get **wideband** input, avoiding the 8 kHz limit of the SIP path.

### Update: WhatsApp direct to the SFU works at the SDP level, no bridge (2026-12-20)

The earlier worry (one offer/answer, SFU can't send audio back without renegotiating) is answered by the SFU's bidirectional transceiver support. Tested with a throwaway `werift` peer standing in for WhatsApp (one `sendrecv` Opus m-line, one offer, one answer, nothing else):

1. `POST /sessions/{a}/tracks/new` with the offer and `tracks:[{location:"local", mid:"0", trackName:"wa-mic", bidirectionalMediaStream:true}]` returns `requiresImmediateRenegotiation:false` and an answer with `a=sendrecv` (without the flag, a single sendrecv line got `recvonly`).
2. Pull a remote track into that same transceiver: `tracks:[{location:"remote", sessionId, trackName, mid:"#wa-mic", kind:"audio"}]`. Response: `requiresImmediateRenegotiation:false`, no SDP offer from the SFU.
3. Result: 139 RTP packets from another session's track arrived on the single connection within 3 s.

So: WhatsApp `connect` webhook SDP offer → SFU `tracks/new` (bidirectional) → SFU answer → `pre_accept`/`accept` to Meta → pull the agent's TTS track via `#<trackName>`. The agent's speech can be an ingest-adapter track in another session, exactly as the SIP agent does today.

Still unproven: Meta's actual SDP (ICE/DTLS roles, trickle, extra attributes), and whether a pull replacing/changing the pulled track later needs anything.

### WhatsApp step 0: what the SFU gives a WebRTC (Opus) track (2026-12-21)

Tested with a throwaway `werift` peer (real Opus from `opusscript`) and a local WebSocket server behind a `cloudflared` quick tunnel. No Worker changes.

- **[OBS] Egress adapter on a WebRTC Opus track delivers 48 kHz stereo s16 PCM**, 3840 bytes per 20 ms packet (same protobuf `Packet` framing as SIP). For the SIP call it was native G.711 (160 B); for a WebRTC track the SFU decodes the Opus for us. The first packets were silence. So the Worker needs a 48k stereo to 16k mono step for Flux and no Opus decoder.
- **[OBS] Ingest-adapter track pulled into a `bidirectionalMediaStream` transceiver (`mid: "#<trackName>"`) arrives as Opus**, payload type 96 (`OPUS/48000/2`, negotiated in the SFU answer alongside `PCMU/8000`), 485-byte packets, ~50 per second. It decoded to the expected level. Frequency check was inconclusive because the test tone restarted its phase each frame.
- **[OBS] First attempt at creating both adapters returned `503 internal_error "Backend error"` and the SFU never connected;** the same calls succeeded on a retry a minute later against the same tunnel. Treat adapter creation as retryable.
- Pull succeeded on the first attempt once the peer was connected (no 425 seen when the pull came after `connected`).

### CORRECTION: WhatsApp direct into the SFU is blocked at the ICE/DTLS layer (2026-12-21)

The earlier "WhatsApp direct to the SFU works at the SDP level" entry only proved the SDP exchange and RTP forwarding with a normal, full-ICE test peer (werift). Meta's real behaviour is different, and the SFU cannot adapt:

- **[OBS] The SFU always answers `a=ice-lite` and `a=setup:passive`.** Tested four offers: `actpass`; `passive`; `actpass` + `a=ice-lite`; `passive` + `a=ice-lite`. Every answer was `a=ice-lite` + `a=setup:passive`, even when the offer itself was `passive` (two DTLS servers) or `ice-lite` (two lite agents). It never takes the DTLS client role and never acts as a full ICE agent.
- **[DOC] Meta's user-initiated offer is `a=ice-lite` + candidates + `a=setup:actpass`** (Meta calling reference, sample SDP structures). Meta's sample answer is the reverse: `a=setup:active`, no `ice-lite`, no candidates, port 9. The business side is expected to be the full ICE agent (it sends the connectivity checks) and the DTLS client.
- **[DOC, third party] An older nimbleape Go service (`Channels.Live.WhatsApp`, pion) hit exactly this:** "WhatsApp's media servers expect the answerer to take the DTLS client (active) role ... Force active or the handshake never completes (fatal DecryptError after our ServerKeyExchange)", and "ICE candidates are gathered synchronously before the SDP is sent ... the answer must already contain every local candidate" (no trickle after accept).
- **[INFERENCE, not tested live] Two ice-lite agents never send connectivity checks, so ICE cannot complete, and the DTLS roles conflict as well.** Not proven with a real Meta call (a local test peer behind NAT cannot receive the SFU's checks), but both facts come from Meta's and Cloudflare's own SDP, so a real call is very unlikely to connect.
- So WhatsApp user-initiated calls need a real, full-ICE WebRTC endpoint (DTLS client, sending its own STUN checks) between Meta and anything else. The SFU cannot be that endpoint today.
- Ways in that remain: a WebRTC endpoint we run (for example Pipecat's own WhatsApp transport, which uses aiortc), or a future SFU change (ask Cloudflare: can the SFU act as a full ICE agent / DTLS client against an ice-lite peer?).
- Meta's number setup: a number left in **SIP mode** disables the calling Graph endpoints; `set-number-to-sip.sh --disable-sip` (from `nimbleape/whatsapp-business-sip-setup`) turns it off. Meta Graph per-number webhook override: `POST /{phone-number-id}` with `webhook_configuration.override_callback_uri` + `verify_token`.

### First real WhatsApp call into the SFU: signalling fine, no media (2026-12-21, ~10:43 UTC)

Live Worker (`cloudflare-sip-demo`), Meta app "(Unofficial) RNLI Launches", number +44 1304 796732, call placed from a WhatsApp client.

- **[OBS] Meta's webhook, signature check and verify handshake all worked** (GET verify answered 200, signed POST accepted once the real app secret was set).
- **[OBS] Meta accepted the SFU's SDP answer.** `pre_accept` and `accept` returned no Graph error; the WhatsApp client showed the call as answered.
- **[OBS] Real Meta offer:** `a=ice-lite`, `a=setup:actpass`, `m=audio 3480 UDP/TLS/RTP/SAVPF 111 126`, `a=mid:audio`, 2 candidates, Opus 111. **SFU answer:** `a=ice-lite`, `a=setup:passive`, `m=audio 9 ... 111`, 2 candidates. Both lite, SFU is DTLS server.
- **[OBS] No media ever arrived.** Creating the caller-audio egress adapter returned `503 empty_track_error: "No track data from remote peer. Make sure the publisher peer is connected and sending packets for this track"` at +10 s and again at +19 s. Meta then sent a `terminate` webhook, `status: FAILED`, `duration: 20`, at 10:43:50.
- **[OBS] The pull of the agent track into the caller's bidirectional transceiver (`#wa-mic`) was accepted** (attempt 3; attempts 1-2 raced the ingest adapter's creation and failed with "Missing trackName"), and the agent's greeting was generated, but with no ICE/DTLS there was nothing to send it over.
- **Conclusion:** confirmed live. Both ends ICE-lite and the SFU is always the DTLS server, so the connection never establishes. A full-ICE WebRTC endpoint is required on our side (see the CORRECTION entry above).
- Side notes: the agent keeps generating speech for ~10 s after a caller hangs up (reply loop is not stopped by teardown; pre-existing); the Graph token in use was a personal user token expiring 12:00 UTC without the management scope, so calling settings could not be read or written, and were not changed.

### Sent to Cloudflare (Renan), 2026-12-21

Short message: WhatsApp Business Calling can't connect to the SFU because Meta's offer is `a=ice-lite` + `a=setup:actpass` and expects the answerer to be the full ICE agent and DTLS client, while the SFU always answers `a=ice-lite` + `a=setup:passive` (offers with actpass / passive / ice-lite / both all got the same answer). Live test: Meta accepted the SFU's answer, but no packets arrived (`empty_track_error`) and Meta ended the call as FAILED after 20 s. Asked: can the SFU act as a full ICE agent and DTLS client against an ice-lite peer, and is that planned? **No reply yet.**

### Next: Pipecat in a Cloudflare Container (keyless, to Workers AI)

Goal: the agent brain runs as Pipecat in a Container behind a Durable Object, talking to Workers AI (Flux STT, LLM, Aura TTS) with no API keys, and audio in/out over WebSockets. Spike first, in a separate Worker, so the live demo is untouched. Open questions to prove: (1) DO <-> container WebSocket for audio; (2) container -> Workers AI over HTTP via an outbound intercept `WorkerEntrypoint` with the AI binding; (3) container -> Flux over a WebSocket via the same intercept (undocumented); (4) cold start; (5) outbound UDP from a container (matters for terminating WhatsApp WebRTC in the container).

### Pipecat-in-a-container spike, local results (2026-12-21)

Separate project: `~/git/nimbleape/pipecat-container-spike` (Worker + Durable Object that starts a Python/aiohttp container; `AiProxy` WorkerEntrypoint holding the Workers AI binding; container calls it as `http://ai.internal/...` via `interceptOutboundHttp`, `enableInternet: false`). Run with `cf dev` on this machine (Docker Desktop, arm64: local image is arm64; **Cloudflare needs linux/amd64**, so flip the Dockerfile `FROM --platform` before deploying). AI binding is remote in `cf dev`. **All local; not yet proven on Cloudflare** (local intercepts use a TPROXY sidecar inside Docker's VM).

- **[OBS] Keyless works.** The container has no keys (only Python's own `GPG_KEY` in env) and still reached Workers AI through the intercept.
- **[OBS] LLM via intercept:** `POST http://ai.internal/llm` streams SSE; first token 0.59 s.
- **[OBS] TTS via intercept:** raw 24 kHz s16le PCM, 3.3 s of audio, first byte 0.2 s, streamed (not buffered).
- **[OBS] Flux WebSocket via intercept works** (undocumented in Cloudflare's docs). `ws://ai.internal/flux` opens in ~0.36 s; Aura's "What is the weather in Paris right now?" resampled to 16 kHz came back as exactly that transcript (first partial at 1.2 s, EndOfTurn at 3.3 s). The Worker handler returns a `WebSocketPair` and relays to `env.AI.run(flux, ..., {websocket:true})`.
- **[OBS] Whole keyless chain (TTS -> Flux -> LLM)** ran inside the container with no keys; LLM first token 0.35 s.
- **[OBS] DO <-> container WebSocket** (via `getTcpPort(8080).fetch` with the upgrade): 1920-byte frames at 50/s, echo round trip p50 1 ms, p95 2 ms (local).
- **[OBS] Container ready ~1.1 s after first request** (tiny image, local).
- **[OBS, local only] Outbound UDP works from a container started with `enableInternet: true`:** a STUN binding request to stun.cloudflare.com got a reply (11 ms). On Cloudflare this still has to be tested (and UDP is undocumented there).
- Not yet tested: deployed on Cloudflare; real Pipecat image (onnxruntime etc.) cold start and size; `instance` sizes; Pipecat serializer and custom services.

### Deploying the container spike: blocked by "The image registry does not exist" (2026-12-21)

- Build is fine: the amd64 image builds on this Apple Silicon Mac **without emulation** by fetching the amd64 wheels on a native arm64 stage (`pip install --platform manylinux2014_x86_64 --only-binary=:all: --target /deps`) and `COPY`ing them into a `FROM --platform=linux/amd64` final stage that runs nothing at build time. (Docker Desktop here cannot execute amd64 images, so a plain `RUN pip install` in an amd64 stage fails with `exec format error`.)
- **[OBS] `cf deploy`, `cf containers push`, `cf containers images list` and `wrangler containers images list` all fail with `The image registry does not exist`.** The failing call is `GET /accounts/{account}/containers/registries/registry.cloudflare.com/credentials` -> `404`.
- The account does have Containers: one existing app (`video-processor-container`, regional policy, 5 instances, created 2025-06-05) and one configured registry, `registry.cloudchamber.cfdata.org` (created 2025-04-24). So the account appears to have the old managed registry but not the current `registry.cloudflare.com` one that the `durable_object` scheduling policy and the current CLI use. Looks like a provisioning/migration gap on Cloudflare's side. Account id ends `...e6265`.
- Not tried: an external registry (`cf containers registries create`; docs say external registries are supported with the default policy, unclear for `durable_object`), or the old `default` policy.
- Nothing was created or changed in the account by these attempts.

## WhatsApp direct to the SFU: it works (2026-12-21)

Renan's pointer (cloudflare/realtime-examples `openai-webrtc-relay`): create the session with `POST /sessions/new?thirdparty=true`. That makes the SFU a full ICE agent (no `a=ice-lite` in its answer).

Two more things were needed, both found by live calls:
1. Meta's offer carries `a=ice-lite` + `a=setup:actpass`. With that line present the SFU still answered `setup:passive` (DTLS server) and the media never connected (`session_error: Session appears to be disconnected`, caller track never appeared). Stripping `a=ice-lite` from the offer before giving it to the SFU makes it answer `setup:active`, which is what Meta expects. Two-way audio then worked.
2. The caller's track (`wa-mic`) only exists once media connects, so the egress adapter creation must retry for a few seconds (`not_found_track_error`), not 1.5 s.

Also: the Graph token expired mid-test (OAuth 190 on pre_accept) and the call silently rang out; use a system-user token for anything long-lived.

## Flux at 48 kHz on WhatsApp calls (2026-12-21)

WhatsApp calls now open Flux at `sample_rate: "48000"` (the egress adapter's native rate, channels averaged, no downsample); SIP stays at 16 kHz because G.711 is 8 kHz at the source. Workers AI accepts it and transcribed a test sentence correctly ("tell me how mince pies are made"). Kept as a technical showcase. Not compared against 16 kHz yet, so we don't know whether it improves accuracy; Deepgram recommends 16 kHz. Set the `WHATSAPP_STT_RATE=16000` secret to go back, no deploy needed.

The agent's own voice is requested from Aura 2 at 48 kHz and goes out through the ingest adapter at 48 kHz stereo; WhatsApp gets it as Opus, SIP callers get it as 8 kHz G.711.

## WhatsApp message handler (2026-12-21)

A user who messages the number gets: read ticks + "typing..." (Graph `status: read` with `typing_indicator`), a 2 s pause, then an interactive `voice_call` message ("Call the demo" button). Falls back to a plain text reply if Meta rejects the button. Needs the app subscribed to the `messages` webhook field and a token with `whatsapp_business_messaging`. Handled in `WhatsAppCall` (`/message`), one Durable Object per sender (`msg:<from>`), which dedupes Meta's retries and allows one reply per sender per minute. Messages for other phone-number IDs, delivery receipts and reactions are ignored. Confirmed working with a real message.

Token in use: a personal user token, valid, `expires_at: 0` but data access expires 2027-03-21. A System User token would be better for a long-lived public number.

## Pipecat-in-a-container spike, deployed on Cloudflare (2026-12-22)

The registry error is gone (Dan was told the account was fixed). `cf deploy --secrets-file .dev.vars` pushed the image to `registry.cloudflare.com` and deployed `pipecat-container-spike`. The probe URLs now require an `x-spike-token` header (secret `SPIKE_TOKEN`), because they start containers and spend Workers AI. All figures below are **[OBS] on Cloudflare**, a few runs each, not a benchmark.

- **Keyless works.** No keys in the container env (only the Python image's `GPG_KEY`).
- **LLM** through the intercept: first token 0.20 s. **Aura:** first bytes 0.14 s, 2.5 s of audio in 1.75 s total.
- **Flux over a WebSocket through `interceptOutboundHttp` works** (undocumented as far as we found): connected in 0.08-0.19 s, exact transcript both runs.
- **Full chain** (Aura -> Flux -> LLM) ran inside the container; LLM first token about 0.1 s.
- **Audio WebSocket** client -> Worker -> DO -> container: 100 x 640-byte frames echoed, median 11.8 ms, p95 41 ms, measured from Dan's Mac (so it includes the internet leg; not comparable with the local 1 ms).
- **Cold start:** 4.0 s for the first container, 0.9 s for a second one (tiny image: Python + aiohttp; a real Pipecat image will be much bigger).
- **Outbound UDP works** with `enableInternet: true`: STUN reply from stun.cloudflare.com in 1 ms, mapped address returned. UDP is still not documented. Inbound UDP to a container is not tested.
- One `404 error code: 1042` on a probe seconds after the first deploy; two re-runs passed.

## One Pipecat server per call, in a Cloudflare Container (2026-12-22)

`pipecat-container-spike`: the container runs a cut-down copy of an existing jambonz Pipecat server (Pipecat 1.15.0; Deepgram Flux, OpenAI-compatible LLM and Deepgram HTTP TTS services, all stock) that accepts one `/call` WebSocket and exits afterwards. It has no internet and no keys: all three services point at `http://ai.internal`, answered by the Worker with the AI binding. Interface in `CONTRACT.md`. Tools run in the Worker.

**[OBS] on Cloudflare**, one scripted call plus three short ones, instance `standard-1`:
- Greeting, one tool call (`get_order_status`, correct answer), one barge-in (`clear` 0.7 s after the caller started talking over the agent) and the 60 s goodbye all worked.
- First agent audio 0.73 s and 1.22 s after the caller stopped speaking. On the order question that first audio was the filler ("One moment, let me check"); the answer was synthesised about 4 s after the caller stopped, probably because it waits for the filler to play.
- Flux stayed connected through the intercept for the whole 60 s call.
- Connect to greeting audio: 3.1-3.8 s on a new container; 9.9 s on the first call after the deploy.
- Image about 113 MB compressed once numba, llvmlite and onnxruntime are removed (unused here).
- Model oddities: a stray "Thank you." before the order answer, and once a joke setup with no punchline (no joke tool call reached the Worker). Two later joke calls finished; one used the tool, which shows streamed tool calls get through the chunk adapter.
- The container's own logs did not show up in the Workers observability query; only the Worker's lines did.
- Not done: no denoising, no SIP (8 kHz) test, not wired to the phone or WhatsApp lines.

### rnnoise-go in the Pipecat container (2026-12-22)

Caller audio goes through `rnnoise-go` before Flux. This is the point of using a container: a native library in the
pipeline, which Pipecat running inside Python Durable Objects couldn't load.

- Cross-compiled in a Go stage (`CGO_ENABLED=1`, `-buildmode=c-shared`), so it builds on Apple Silicon.
- The server self-tests the library at all five rates before `/health` answers, and the Durable Object logs that body.
  On Cloudflare `standard-1`: fixed 20 ms delay, about 0.32 ms per 20 ms chunk at 48 kHz.
- Locally, fan-like noise on its own dropped from 1974 to 9 RMS.
- On Cloudflare, three calls each with and without it (`?denoise=0`) and that noise mixed in: Flux transcribed the
  question exactly all six times, and time to the first reply audio (usually the filler line) overlapped. No
  measurable benefit for STT in this test. Louder noise, other voices and 8 kHz phone audio are untested.
- Five of those six calls answered. In one (suppression on) the model said "let me check" and ended its reply
  without calling the tool: one LLM request, no tool request. Similar to the earlier joke with no punchline.

### Call recording and local turn detection in the Pipecat container (2026-12-22)

- **Recording:** `AudioBufferProcessor` after the output transport, caller left and agent right, encoded to Ogg Opus
  during the call with the libsndfile already in the `soundfile` wheel. Uploaded at the end to
  `http://ai.internal/recording`; the Worker takes the call id from the intercept's props (not from the container) and
  stores it in that call's Durable Object for 24 hours. `GET /recording/<id>` needs the spike token. No R2, no keys.
  The greeting says the call is being recorded. All 12 test calls saved a playable stereo file (about 300 KB).
- **`?turns=smart`:** Nova-3 (works over the binding with `{ websocket: true }`) with Silero VAD and Smart Turn v3 in
  the container, caller audio downsampled to 16 kHz. On `standard-1`: models load in ~130 ms, Smart Turn ~90 ms per run.
- **Three calls per mode per utterance, synthetic `say` voice:**
  - One sentence: reply audio 0.8-0.9 s after speech ended (Flux), 1.0-1.1 s (smart; one of the three got no reply
    before the test hung up: slow start, transcript arrived about 10 s late, cause unknown).
  - Sentence with a 1 s pause: smart answered during the pause 3/3 and was audible. Flux split it 1/3, and the reply
    was cancelled before it was heard. A synthetic voice may not be a fair test of Smart Turn.

### Container cost (2026-12-22, list prices, estimate)

Per one-minute call: Aura 2 ~1.8c (assumes 600 characters spoken), Flux 0.77c, container at most 0.14c, LLM ~0.1c,
Durable Object ~0.01c. About 2.8c in all; the container is about 5%. Excludes Twilio/WhatsApp charges, the US$5 Workers
Paid plan and free allowances. Nova-3 is 0.92c a minute. Idle memory was ~175 MB locally, so `basic` (1 GiB) may do.

Follow-up the same day:
- Smart Turn's own log for the paused sentence: at the pause it said "complete" with probability 0.92-0.97, three
  calls of three, 50-105 ms a run. So the early reply is the model's decision, on this synthetic voice.
- Flux comparison: drop its third paused run (the test caller started mid-greeting). Flux split 1 of 2 clean runs.
- The greeting is now uninterruptible when recording, so the notice is always played.
- A full one-minute call recorded to the time-up goodbye: 66.5 s stereo, 632 KB, 598 characters spoken by the agent.
- Compressed image is now about 145 MB (`docker save | gzip`) with onnxruntime and rnnoise-go.
- Container billing is assumed to stop when the process exits; not verified.

### Held calls: don't answer until the container is ready (2026-12-22)

`/call?hold=1`: the container sends `ready`, waits for `start`, then greets, records and starts the one-minute timer.
See the spike's `CONTRACT.md`. Not wired into the WhatsApp or SIP lines.

- **[OBS] Flux returns no transcript after a few seconds without audio** (held 5 s and 20 s: nothing). The container now
  feeds it silence until `start`, after which 5, 20, 25 and 40 s holds all worked. Nova-3 (`turns=smart`) survived a
  20 s hold without it.
- On Cloudflare: ready 3.5-4.1 s after connecting (9.2 s on the first call after a deploy), greeting 0.21-0.28 s after
  `start`. Caller giving up records nothing; no `start` in 45 s ends with `not_answered`.
- The Durable Object returns 503 and destroys the container if it isn't healthy within 20 s. Not exercised.
- Container start alone, 8 fresh ones: 2.7-6.0 s, median about 3.5 s. The app itself takes 3.3 s to load on a Mac.

### Calls to the live demo, 20-22 Dec (from Worker logs, UTC)

14 WhatsApp calls (mostly testing), of which five came from three other senders on 22 Dec; 9 phone calls (caller
numbers are not logged).

- Call counts above start at 20 Dec 20:28 UTC, the earliest event these logs hold; earlier calls aren't counted.
- A caller hanging up 1 s after connecting, during start-up, leaves no container running (checked 60 s later).
- **Known gap:** if Flux drops in mid-call the agent goes deaf with no error. It must be handled before a real line.

### Masked caller numbers in the live logs (2026-12-22)

`src/mask.ts`; lines `phone call from`, `whatsapp call from`, `whatsapp message from` (first two digits and last three).
Deployed; no real call had arrived yet to exercise the new lines. Phone numbers come from `GET /sip/calls/{id}`
(`sipFrom` holds the real caller ID, also after the call has ended), so no Asterisk change was needed. Looking up the
nine calls of 20-22 Dec that way: +44…670 twice, and seven other numbers once each (five +1, one +48, one +52).

### Build log: Pipecat on the live lines (2026-12-22)

- Dan: "Ok let's deploy it to the actual pstn sip and WhatsApp worker." Live version `98d21e61`. **Before this: `d263a28d`.**
- Added `src/pipecat.ts` (`PipecatBox`, `AiProxy`), `src/pipecat-agent.ts` (the bridge, same shape as `VoiceAgent`) and
  `container/` (copied from the spike, plus a separate `out_rate`). The persona and tools are the live
  `system-prompt.md` and `tools.ts`, so there is one copy of each.
- **Switch:** `PIPECAT_ON_LIVE_CALLS` in `src/pipecat-agent.ts`. Set it to `false` and deploy to go back to the
  hand-built agent. That agent is also used for a call if Pipecat isn't ready within 12 s.
- Calls are answered only once the container says `ready` (3.2 s, 7.4 s and 9.8 s in three test calls).
- **Recording is off** for real calls (`RECORD = false`).
- Containers on `durable-object` scheduling take no `maxInstances`; `CallLimiter` (5) is the cap.
- [OBS] `/api/whatsapp/simulate` deadlocked (it held the answer until the caller's audio arrived). Fixed: the test path
  now answers first.
- [OBS] Simulated WhatsApp calls passed: greeting, order lookup, two superhero lookups, Christmas joke, time-up goodbye
  and hang-up. In one later call the model said "let me check" and made no tool call (the known gap).
- [OBS] **First real PSTN call on Pipecat passed** (Dan, from the park, 15:09 UTC): container ready in 3.5 s, greeting
  1.5 s after that, two Christmas recipe tool calls, call ended by the caller. Flux wrote "mint pie" for the first
  question; the agent offered mince pies.
- **Not tested:** a real WhatsApp call from Meta, and the fallback.
- Nothing committed or pushed.
