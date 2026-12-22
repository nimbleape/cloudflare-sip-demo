/** Lets the agent hang up, once the goodbye has been heard. */

export const END_TOOL_NAME = "end_call";

export const END_TOOL = {
  type: "function",
  function: {
    name: END_TOOL_NAME,
    description: "Hang up the call. Only use this when the caller says goodbye, or says there is nothing else they need.",
    parameters: { type: "object", properties: {} },
  },
};

export const END_RESULT = { ok: true, then: "The call ends as soon as you stop speaking. Say one short goodbye sentence, or nothing at all if you have already said goodbye." };

const QUIET_MS = 2_500; // longer than the pause between the tool call and the goodbye being spoken
const LONGEST_MS = 12_000;

/** Resolves once `busy` has been false for a little while. */
export async function untilQuiet(busy: () => boolean): Promise<void> {
  const start = Date.now();
  let quietSince = start;
  while (Date.now() - start < LONGEST_MS && Date.now() - quietSince < QUIET_MS) {
    await new Promise((r) => setTimeout(r, 100));
    if (busy()) quietSince = Date.now();
  }
}
