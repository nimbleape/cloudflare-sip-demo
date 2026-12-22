/**
 * A phone number with the middle removed, for logs: enough to tell callers apart, not enough to ring them.
 * Takes a SIP From header (`<sip:+447700900123@host>;tag=…`) or a bare number (WhatsApp sends those).
 */
export function maskNumber(from: string | undefined): string {
  const user = from?.match(/sips?:([^@;>]+)@/)?.[1] ?? from ?? "";
  const digits = user.replace(/\D/g, "");
  return digits.length >= 8 ? `+${digits.slice(0, 2)}…${digits.slice(-3)}` : "withheld or unknown";
}
