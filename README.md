# cloudflare-sip-demo

A voice agent on Cloudflare that you can ring on an ordinary phone number or call from WhatsApp. It answers as a butler
taking pizza-order (and Christmas) questions, using Deepgram Flux, an LLM and Deepgram Aura 2 on Workers AI, with no AI
provider API keys.

- Phone: [+44 1304 796732](tel:+441304796732) or [+1 917 456 9642](tel:+19174569642)
- WhatsApp: [call the UK number](https://wa.me/441304796732)

The public demo may be switched off at any time. Calls are limited to one minute, five at once.

> **This is a demo, not a production recipe.** SIP dial-in is in beta. The WhatsApp path relies on an undocumented SFU
> session flag (`thirdparty=true`) and on behaviour we found by probing. Either could change without notice.

The agent is [Pipecat](https://github.com/pipecat-ai/pipecat), running in a Cloudflare Container, one per call.

Write-ups, a day at a time:

1. [Phone calls into Cloudflare's SFU](https://nimblea.pe/blog/cloudflare-sip-dial-in-voice-agent)
2. [WhatsApp calls into the same agent](https://nimblea.pe/blog/whatsapp-calling-into-cloudflare-sfu)
3. [One Pipecat server per call, in a Cloudflare Container](https://nimblea.pe/blog/pipecat-in-a-cloudflare-container)

## How it fits together

```
phone    -> Twilio -> Asterisk -> Cloudflare SIP ----\
                                                      >--> Worker + Durable Object per call --> Pipecat container
WhatsApp -> Meta Calling API -> Cloudflare SFU ------/                                               |
                                                        Workers AI <-- Worker (AI binding) <---------+
```

The container has no internet access and no keys: it reaches Workers AI through `AiProxy` in our Worker. A call isn't
answered until its container is ready. If it isn't ready within 12 seconds, the hand-built `VoiceAgent` takes the call
instead. `PIPECAT_ON_LIVE_CALLS` in `src/pipecat-agent.ts` switches Pipecat off altogether.

Asterisk is there because the SIP dial-in asks for digest authentication, which a Twilio Elastic SIP trunk can't
answer. WhatsApp needs no media bridge of ours.

| Path | What it is |
|---|---|
| `src/worker.ts` | Routes and webhook signature checks |
| `src/agent.ts` | Durable Object for one SIP call |
| `src/whatsapp-call.ts`, `src/whatsapp.ts` | Durable Object for one WhatsApp call, webhook parsing, message replies |
| `container/` | The Pipecat server: one call, then it exits. Includes RNNoise noise suppression via rnnoise-go |
| `src/pipecat.ts` | `PipecatBox` (one container per call) and `AiProxy` (what the container can reach) |
| `src/pipecat-agent.ts` | Carries a call's audio to and from its container |
| `src/voice-agent.ts` | The original hand-built agent, now the fallback |
| `src/sfu.ts` | Small client for the SFU and SIP REST APIs |
| `src/tools.ts`, `src/orders.ts`, `src/system-prompt.md` | What the agent can do and how it talks |
| `src/end-call.ts` | Lets the agent hang up after saying goodbye |
| `src/whatsapp-tools.ts`, `src/cards.ts` | Sends WhatsApp callers what they asked about, as a card |
| `src/card-images/`, `src/weather-images/` | The cards' header pictures, served by the Worker |
| `src/limiter.ts` | Cap on concurrent calls |
| `src/room.ts`, `src/announcer.ts` | An earlier conference-room demo (it has no web page at the moment) |
| `asterisk/` | PJSIP and dialplan templates |
| `NOTES.md` | Build log, including dead ends. Older sections are out of date |

## What WhatsApp callers get

Ask the butler for a recipe, the weather, a joke, the sleeps until Christmas, a superhero or a pizza order, and it
offers to send it to you on WhatsApp. It only sends after a yes, only to the person on the call, and at most five
times. Recipes come from TheMealDB and weather from Open-Meteo (free for non-commercial use).

## Each call as a vCon

Every call is written up as a [vCon](https://datatracker.ietf.org/doc/draft-ietf-vcon-vcon-core/) (draft 05) with the
transcript, what was looked up and sent, and a summary and mood from Workers AI. It is signed (RS256, with a
self-signed certificate the demo makes for itself) and kept for 24 hours. It holds no phone number. On recorded calls it also carries the consent, as a
[lawful basis](https://datatracker.ietf.org/doc/draft-howe-vcon-lawful-basis/) attachment: the caller is told, not asked.

WhatsApp calls are also recorded, and the caller is told, then messaged a private link. There they can listen with the
transcript following along, check the signature, redact a line (which makes a new signed version), download the vCon
or delete it. Phone calls are not recorded and their callers get no link.

The code is in `src/vcon.ts`, `src/sign.ts`, `src/call-record.ts` and `src/pages.ts`. If a `VCON_API_KEY` secret is
set, the signed records are also posted to [vcon.store](https://vcon.store), whose SCITT ledger then shows on the call
page. Redacting or deleting removes the original there too.

## Run your own

You need a Cloudflare account with Realtime SFU, Workers AI, Durable Objects and
Containers, Node, pnpm, and Docker (deploying builds
the container image). For phone calls you
also need an Asterisk server with a public IPv4 address and a SIP trunk. For WhatsApp you need a business number with
Calling enabled.

```sh
pnpm install
cp .dev.vars.example .dev.vars   # then fill it in; it is git-ignored
pnpm run types && pnpm run check
```

The Worker name is set in `cloudflare.config.ts`; change it, and the `worker:` fields that repeat it, if you want
another one.

0. **Your domain:** change `domains` in `cloudflare.config.ts` and `SITE` in `src/vcon.ts`, or remove `domains` and
   set `SITE` to your `workers.dev` address.
1. **SFU app:** `pnpm exec cf realtime sfu apps create --name sip-demo`. The secret is shown once.
2. **Deploy**, uploading the secrets: `pnpm exec cf deploy --secrets-file .dev.vars`. Every name listed in
   `cloudflare.config.ts` must have a line in the file, though the SIP config values can be placeholders at first.
   Note that this uploads *every* line of the file, so remove anything the Worker shouldn't hold (the `SIP_URI`,
   `SIP_USERNAME` and `SIP_PASSWORD` lines are only for Asterisk).

### Phone calls

3. Create a SIP config: `POST https://rtc.live.cloudflare.com/v1/apps/{appId}/sip/configs` with
   `Authorization: Bearer <app secret>` and
   `{"name": "demo", "webhook": {"url": "https://<worker>/webhooks/sip", "signingSecret": "<SIP_SIGNING_SECRET>"}}`.
   Save `id`, `sipUri`, `username` and the one-time `password` into `.dev.vars`, then deploy again.
4. `DEFAULT_DEST=agent ./asterisk/render.sh` writes the Asterisk config to `asterisk/out/` (it contains the SIP
   password). Fill in the `<PLACEHOLDERS>` for your server and include the files from `pjsip.conf` and
   `extensions.conf`.
5. Point your SIP trunk at Asterisk.

### WhatsApp calls

6. In the Meta app, set the webhook to `https://<worker>/webhooks/whatsapp` with your `WHATSAPP_VERIFY_TOKEN`, and
   subscribe to `calls` (and `messages`, if you want the automatic call-button reply).
7. Enable Calling on the number. Use a System User token for `WHATSAPP_TOKEN`; personal tokens expire.

## Licence

[MIT](LICENSE), © 2026 Nimble Ape Ltd.
