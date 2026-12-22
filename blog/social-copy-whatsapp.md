# Social copy for "WhatsApp calls straight into Cloudflare's SFU"

Blog post: https://nimblea.pe/blog/whatsapp-calling-into-cloudflare-sfu (draft in the CMS, not live yet)

Images (in `blog/social/`): `social-landscape-whatsapp.jpg` (1200x675) for X, Bluesky, Mastodon and LinkedIn; `social-square-whatsapp.jpg` (1080x1080) for Instagram and Facebook.
Alt text for both: Blog: WhatsApp calls into Cloudflare's SFU, with a portrait of Dan and the Nimble Ape logo.

Before posting:
- Publish the blog post first, or the link 404s.
- The number is the demo number from the last post, so it's temporary ("a few days"). Say when you switch it off.
- The post says we've asked Cloudflare about `thirdparty`. Send Renan that question first.

---

## X (226 of 280)

```
Our voice agent now takes WhatsApp calls too. Same number, same agent, all on Cloudflare.

Ring +44 1304 796732, or open https://wa.me/441304796732 and tap call.

How we got WhatsApp into Cloudflare's SFU: https://nimblea.pe/blog/whatsapp-calling-into-cloudflare-sfu
```

### X replies, for a thread (optional)

```
The catch: it only works because of an undocumented session flag, `thirdparty=true`, that Cloudflare pointed us at in a legacy example. We say so loudly in the post. Treat it as an experiment.
```

```
Even with that flag the SFU answered Meta's offer as the DTLS server, and Meta wants the client, so there was no audio. Stripping `a=ice-lite` from Meta's offer before the SFU sees it makes it answer `setup:active`. We've asked Cloudflare about it.
```

```
For WhatsApp calls we send Flux the full 48 kHz audio instead of downsampling to 16 kHz. We haven't compared accuracy yet, so it's a showcase rather than a claim.
```

## Bluesky (243 of 300)

```
Our voice agent now answers WhatsApp calls too: same number, same agent, all on Cloudflare. Message it and you get a call button.

UK +44 1304 796732
https://wa.me/441304796732

How: https://nimblea.pe/blog/whatsapp-calling-into-cloudflare-sfu
```

## Mastodon (376 of 500, links counted as 23)

```
Our voice agent now takes WhatsApp calls as well as phone calls: same number, same agent, running on Cloudflare. Message the number and it sends you a call button.

Ring +44 1304 796732 or open https://wa.me/441304796732

How we got WhatsApp into Cloudflare's SFU, including the undocumented flag that made it work: https://nimblea.pe/blog/whatsapp-calling-into-cloudflare-sfu

#Cloudflare #WhatsApp #WebRTC #VoiceAI
```

## LinkedIn

```
We've put our Cloudflare voice agent behind WhatsApp. The same agent now answers the same number whether you ring it from a normal phone or call it from WhatsApp, and all of it runs on Cloudflare: a Durable Object per call, Workers AI for speech-to-text, the LLM and text-to-speech through the binding (so no AI provider keys), and the Realtime SFU carrying the media.

To try it, ring or open the number in WhatsApp and tap call. If you message it instead, it replies with a call button.
Phone: +44 1304 796732
WhatsApp: https://wa.me/441304796732

The interesting part is what it took. WhatsApp's offer and Cloudflare's SFU didn't connect at first, and each fix revealed the next problem:
- Both sides answered as ICE-lite, so nobody sent the first connectivity check.
- An undocumented `thirdparty=true` session flag, which Cloudflare pointed us at, made the SFU a full ICE agent.
- It still answered as the DTLS server, and Meta expects the client. Stripping `a=ice-lite` from Meta's offer made it answer `active`, and audio flowed.

We're upfront in the post that the flag is undocumented and the workaround is ours. We've asked Cloudflare about both.

Write-up and code: https://nimblea.pe/blog/whatsapp-calling-into-cloudflare-sfu

#Cloudflare #WebRTC #WhatsApp #VoiceAI
```

## Instagram / Facebook (use the square image)

```
Our voice agent now answers WhatsApp calls as well as phone calls. Same number, same agent, all on Cloudflare. Message the number and it sends you a call button.

The full write-up, including what we had to work around, is on our blog (link in bio).
```
