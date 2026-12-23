/** What the agent can do for a WhatsApp caller and not a phone caller: send them what they just asked about. */

import { KIND_OF_TOOL, KINDS } from "./cards";

export const SEND_TOOL_NAME = "send_to_whatsapp";

export const SEND_TOOL = {
  type: "function",
  function: {
    name: SEND_TOOL_NAME,
    description:
      "Send the caller a WhatsApp message with what you just looked up for them. Only call this after the caller has said yes to having it sent.",
    parameters: { type: "object", properties: { what: { type: "string", enum: [...KINDS] } }, required: ["what"] },
  },
};

export const WHATSAPP_PROMPT = `
# WhatsApp

This caller is on WhatsApp, so you can send them messages.

- After you give them anything you looked up (a recipe, the weather, a joke, the sleeps until Christmas, superhero
  facts or a pizza order), ask "Shall I send that to you on WhatsApp?"
- Only when they say yes, call send_to_whatsapp. Do not send anything they have not agreed to.
- For a recipe, say just the name and a few of the ingredients before asking; the message has the rest.
- Say it has been sent only if the tool says it was.
- That message is all you can send. You cannot set reminders, send updates or tell them when something happens.
`;

/** A nudge in the tool result itself, which a small model follows more reliably than the prompt alone. */
export function withOffer(name: string, result: unknown): unknown {
  if (!(name in KIND_OF_TOOL)) return result;
  if (!result || typeof result !== "object" || "error" in result) return result;
  return { ...result, then: 'Tell them, then ask exactly "Shall I send that to you on WhatsApp?". Offer nothing else: you cannot set reminders or send updates.' };
}

const YES = /^\W*(?:(?:um+|uh+|er+|erm|hmm+|ah|oh|well)\W+)*(i suppose|i guess|yes|yeah|yep|yup|sure|please|ok|okay|go on|go ahead|go for it|do it|do please|do so|of course|yes please|that'?d be|that would be|why not|i would|absolutely|certainly|definitely|lovely|great|that would)\b/i;
const NO = /\b(no|nope|not|don't|do not|never)\b/i;

/**
 * Has the caller agreed to a message? The prompt tells the model to ask first, but a small model doesn't always, so this
 * decides from what was actually said: the caller's latest words ask for it, or say yes to being asked.
 */
export function agreedToSend(said: { kind: string; text?: string }[]): boolean {
  const turns = said.filter((e) => e.kind === "caller" || e.kind === "butler");
  let last = turns.length - 1;
  while (last >= 0 && turns[last].kind !== "caller") last--;
  if (last < 0) return false;
  const words = turns[last].text ?? "";
  if (NO.test(words)) return false;
  if (/\b(send|text|message|whatsapp)\b/i.test(words)) return true;
  // The butler's question is the last thing it said before they answered, possibly over several sentences.
  let asked = "";
  for (let i = last - 1; i >= 0 && turns[i].kind === "butler"; i--) asked = `${turns[i].text} ${asked}`;
  return YES.test(words) && /\b(send|whatsapp)\b[^.!]*\?/i.test(asked);
}
