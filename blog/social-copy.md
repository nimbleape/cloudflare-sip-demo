# Social copy for "Phone calls into Cloudflare's SFU"

Blog post: https://nimblea.pe/blog/cloudflare-sip-dial-in-voice-agent

Images (in the scratchpad `social/` folder): `social-landscape.jpg` for X, Bluesky, Mastodon and LinkedIn; `social-square.jpg` for Instagram and Facebook.
Alt text for both: Blog: Phone calls into Cloudflare's SFU, with a portrait of Dan and the Nimble Ape logo.

The numbers are temporary ("a few days"). Post soon, and say so when you switch them off.

---

## X (242 of 280)

```
We built a voice agent on Cloudflare's new SIP dial-in, and you can ring it for a few days. It's a very British butler. Ask it about the weather at the North Pole.

UK +44 1304 796732
US +1 917 456 9642

What we found: https://nimblea.pe/blog/cloudflare-sip-dial-in-voice-agent
```

### X replies, for a thread (optional)

```
The catch: Twilio and Telnyx trunks can't answer Cloudflare's digest authentication, so a plain "send calls to this SIP address" setting doesn't work. We ended up putting an Asterisk box in the middle.
```

```
Also: the phone leg is G.711 at 8 kHz, and the WebSocket adapter hands it over as that, not the 48 kHz stereo PCM the docs describe. Feeding it to speech-to-text as 48 kHz gets you noise.
```

```
And WhatsApp Business Calling can't use SIP dial-in (no SRTP), but it does speak WebRTC, so it should work into the SFU another way. We'll try it and write that up next.
```

## Bluesky (276 of 300)

```
We built a voice agent on Cloudflare's new SIP dial-in, and you can ring it for a few days. It's a very British butler: ask about the weather at the North Pole.

UK +44 1304 796732
US +1 917 456 9642

What we learned: https://nimblea.pe/blog/cloudflare-sip-dial-in-voice-agent
```

## Mastodon (412 of 500, link counted as 23)

```
We built a voice agent on Cloudflare's new SIP dial-in for the Realtime SFU, and you can ring it for a few days. It's a very British butler that can look things up while you talk: the weather at the North Pole, a mince pie recipe, a Santa joke.

UK +44 1304 796732
US +1 917 456 9642

How it works and what we ran into (carrier auth, 8 kHz audio, no SRTP): https://nimblea.pe/blog/cloudflare-sip-dial-in-voice-agent

#Cloudflare #SIP #VoIP #WebRTC
```

## LinkedIn

```
Cloudflare has added SIP dial-in to its Realtime SFU. A phone call arrives as an ordinary audio track in your SFU app, with no media server and no SIP stack to run. We've got a fair bit of VoIP and voice agent experience, so we built two things on it to see how it holds up: a voice agent and a conference line.

You can try the agent for the next few days. It's a very British butler running on Workers AI, and it can look things up while you talk (try the weather at the North Pole, or how to make mince pies):
UK +44 1304 796732
US +1 917 456 9642

The useful part is what we ran into. It's a first release, so we expected rough edges:
- Twilio and Telnyx trunks can't answer Cloudflare's digest authentication, so we put an Asterisk box in the middle.
- The phone leg is G.711 at 8 kHz, even though the adapter docs describe 48 kHz stereo.
- There's no SRTP, which rules out WhatsApp Business Calling over SIP. WhatsApp's WebRTC route should still work, and that's our next post.

We've talked to our friends at Cloudflare, who reassure us improvements are coming.

Write-up and code: https://nimblea.pe/blog/cloudflare-sip-dial-in-voice-agent

#Cloudflare #WebRTC #VoIP #VoiceAI
```

## Instagram / Facebook (use the square image)

```
We built a voice agent on Cloudflare's new SIP dial-in, and you can ring it for a few days. It's a very British butler: ask it about the weather at the North Pole, or how to make mince pies.

UK +44 1304 796732
US +1 917 456 9642

The full write-up is on our blog (link in bio).
```

