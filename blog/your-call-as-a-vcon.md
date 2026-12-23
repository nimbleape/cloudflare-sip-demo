---
title: "Hang up, and your call arrives as a vCon"
description: "Our voice agent now sends you things on WhatsApp, hangs up when you're done, and writes every call up as a signed vCon you can listen to, redact and delete."
date: 2026-12-23
# Published at https://nimblea.pe/blog/your-call-as-a-vcon
---

*Day 4 of building voice agents on Cloudflare. We've [put one on the phone](/blog/cloudflare-sip-dial-in-voice-agent),
[added WhatsApp](/blog/whatsapp-calling-into-cloudflare-sfu) and
[moved it to Pipecat](/blog/pipecat-in-a-cloudflare-container). Today you get to keep the call.*

Ring our butler on [WhatsApp](https://wa.me/441304796732), ask for a mince pie recipe, say goodbye. While you're still
on the call the recipe lands in your chat. Then the butler hangs up, and a second message arrives: **View your call**.

![Two WhatsApp messages: a Christmas joke card, then "Your call, as a vCon" with a View your call button.](diagrams/vcon-whatsapp.png)

This is a technical demo, not a production app.

## First, it learnt some manners

**It sends you things.** Recipes, the weather, jokes, superhero stats and pizza orders can all be sent as a WhatsApp
card, with a picture, a footer and a button. The words on the card come from the same data the butler just spoke from,
not from the model retyping it.

**It asks first, and the code makes sure.** Our first version told the model to ask before sending. On one test call it
sent the weather without asking at all. A prompt isn't consent, so the code now checks what you actually said: you asked
for it, or you said yes to the question.

**It hangs up.** Say goodbye and it says goodbye back, waits for the words to finish playing, and ends the call.

## What a vCon is

A [vCon](https://datatracker.ietf.org/doc/draft-ietf-vcon-vcon-core/) is an IETF draft format for a conversation: who was
there, what was said, what was analysed and what changed, in one JSON document. Think of vCard, but for a call. We wrote
ours against draft 05.

A WhatsApp call to the butler produces one with:

- **two parties**, "anonymous" and the butler. Normally your number would be in there, but this is a demo, so we
  haven't kept identifying info like that.
- **a recording**, referenced by URL and SHA-512 hash, so changed audio doesn't match
- **the messages** the butler sent you, as text dialogs
- **analysis**: the transcript, the tools it called, and a summary and mood from Workers AI
- **the lawful basis** for keeping it at all

```json
{
  "vcon": "0.5.0",
  "extensions": ["lawful_basis"],
  "parties": [{ "name": "anonymous", "type": "person" }, { "name": "The butler", "type": "bot" }],
  "sessions": [{ "parties": [0, 1], "dialog": [0, 1] }],
  "dialog": [
    { "type": "recording", "parties": [0, 1], "mediatype": "audio/ogg", "url": "…", "content_hash": "sha512-…" },
    { "type": "text", "parties": 1, "application": "WhatsApp", "body": "*Mince Pies* …" }
  ],
  "analysis": [{ "type": "transcript" }, { "type": "report" }, { "type": "summary" }, { "type": "sentiment" }],
  "attachments": [{ "purpose": "lawful_basis", "body": "…" }]
}
```

(Trimmed. The real one has times, bodies and vendors.)

## One file, including the consent

This is why we love vCons: one file holds everything you need to know about a call. Who was on it, what was said, what
was done, and why you're allowed to have any of it.

When you ring the butler on WhatsApp it says the call is being recorded, transcribed and summarised. You're told, not
asked: you carry on talking, and that goes in the file as a
[lawful basis](https://datatracker.ietf.org/doc/draft-howe-vcon-lawful-basis/) attachment, a proposed vCon extension.

```json
{
  "lawful_basis": "consent",
  "expiration": "2026-12-24T08:19:29Z",
  "purpose_grants": [
    { "purpose": "recording", "granted": true },
    { "purpose": "transcription", "granted": true },
    { "purpose": "analysis", "granted": true },
    { "purpose": "training", "granted": false }
  ],
  "proof_mechanisms": [{ "proof_type": "verbal_notice" }]
}
```

(Trimmed again.) So whoever is handed the file can see what it may be used for, and until when. Record it, transcribe it
and analyse it, yes. Train a model on it, no. There's no second system to go and ask.

![The call page: what it may be used for, and the signature check passing.](diagrams/vcon-consent.png)

## Copies with a short life

Sometimes someone else needs some of a call, say a supplier chasing a fault. Don't hand them your original. Make a copy,
redact what they have no business seeing, and give its lawful basis a short expiry. The copy gets its own UUID and names
the vCon it was made from.

Under the lawful basis draft, software has to check that date before using the data, and refuse once it has passed. It's
a rule for their software to follow, not a file that destroys itself, so it relies on who you give it to. Our demo
doesn't make copies to share.

## The vCon Foundation

A format is only useful if other people's software reads it. That's why there's the
[vCon Foundation](https://thevcon.foundation/), a non-profit in Washington DC set up to advance vCons through open
standards, education, open-source development and industry collaboration. It backs the standards work at the IETF, runs
meetups and road shows, and has a [vCon Conference](https://vconconference.com) in Fort Lauderdale on 9 to 11 February 2027.

I'm an individual member. If you work with calls or any other kind of conversation,
[go and have a look](https://thevcon.foundation/what-we-do/).

## What you can do with yours

![The call page: a summary and mood, an audio player, and the transcript as a chat.](diagrams/vcon-call-page.png)

- **Listen back**, with the transcript highlighting as it plays. You're on the left channel, the butler on the right.
- **Check nobody has changed it.** The record is signed, and a button in your browser verifies it, then shows the same
  check failing on a copy with one character added.
- **Redact a line.** You get a new signed vCon which names the one it replaced, with the line swapped for a marker, as
  the draft describes. The audio, summary, lookups and messages go too, because they could repeat what you removed. The recording is still
  listed, so you can see there was one, but there's nothing to play.
- **Download it**, signed or not.
- **Delete it.** It goes by itself after 24 hours anyway.

The link is the key: anyone you give it to can see the record.

## How it's built

All of it is the same Worker as the phone agent.

- The call's Durable Object notes each turn and tool call as it happens.
- The Pipecat container records the call and POSTs the audio back after hang-up, still with no keys and no internet.
- A second Durable Object writes the record up once: audio and hash, summary, signature, store. An alarm handles the
  audio not turning up, and another deletes everything after a day.
- The signing key is made by the Worker itself on first use, with a certificate built in a few dozen lines of code.
  It is self-signed, so it shows the record hasn't changed since the demo signed it, not who we are.
- The recipient gets a link, the vCon gets a different one for the audio. Passing on a downloaded vCon doesn't hand
  over the delete button.

## Where it's kept

The butler's signed records go to [vcon.store](https://vcon.store). It's our vCon server, and it runs on Cloudflare's
infrastructure.

## Phone calls

The demo is set up to write up calls to our phone numbers too, but without recording them, and we don't send those
callers a link. WhatsApp gives us somewhere to send it.

## Try it

WhatsApp: [wa.me/441304796732](https://wa.me/441304796732). Calls last a minute, and you're told it's recorded before you say anything. Ask for something, say yes when
it offers to send it, say goodbye, and open the card.

The code is on [GitHub](https://github.com/nimbleape/cloudflare-sip-demo).

Need help with real-time voice? Get in touch.

— Dan and the Nimble Ape team
