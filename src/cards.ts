/** What WhatsApp callers are sent: a card for whatever the agent last looked up for them. */

import { type Card, writtenCard } from "./christmas";
import type { Hero } from "./heroes";
import type { Order } from "./orders";

export const KINDS = ["recipe", "weather", "joke", "countdown", "superhero", "order"] as const;
export type Kind = (typeof KINDS)[number];

/** Which kind of message each tool's answer can become. */
export const KIND_OF_TOOL: Record<string, Kind> = {
  get_christmas_recipe: "recipe",
  get_weather: "weather",
  tell_christmas_joke: "joke",
  days_until_christmas: "countdown",
  get_superhero: "superhero",
  get_order_status: "order",
  find_orders_by_name: "order",
};

/** What was looked up: the arguments the model used and what came back. */
export type Lookup = { args: Record<string, unknown>; result: any };

const ABOUT = { label: "How this works", url: "https://nimblea.pe/blog/pipecat-in-a-cloudflare-container" };

/** Lookups worth keeping: the latest one, except superheroes, where "who would win" needs the last two. */
export function keep(kind: Kind, before: Lookup[], latest: Lookup): Lookup[] {
  if (kind !== "superhero") return [latest];
  return [...before.filter((l) => l.result.name !== latest.result.name), latest].slice(-2);
}

const stat = (n: number | null | undefined) => (n == null ? "?" : String(n));

function heroes(found: Hero[]): string {
  const [a, b] = found;
  const stats = Object.keys(a.powerstats);
  const title = (s: string) => s[0].toUpperCase() + s.slice(1);
  if (b) {
    return `*${a.name}  vs  ${b.name}*\n\n` + stats.map((s) => `${title(s)}\n*${stat(a.powerstats[s])}*  vs  *${stat(b.powerstats[s])}*`).join("\n");
  }
  const who = [a.fullName, a.publisher].filter(Boolean).join(" • ");
  return `*${a.name}*\n${who ? `_${who}_\n` : ""}\n` + stats.map((s) => `${title(s)}: *${stat(a.powerstats[s])}*`).join("\n");
}

const STATUS: Record<Order["status"], string> = { preparing: "👨‍🍳 Preparing", "in the oven": "🔥 In the oven", "out for delivery": "🛵 Out for delivery", delivered: "✅ Delivered" };

function order(o: Order): string {
  return (
    `*Order ${o.orderNumber}* for ${o.customer}\n${STATUS[o.status]}` +
    (o.etaMinutes == null ? "" : `\nAbout *${o.etaMinutes} minutes*`) +
    (o.driver ? `\nDriver: ${o.driver}` : "") +
    `\n\n${o.items.map((i) => `• ${i}`).join("\n")}`
  );
}

/** The card for these lookups, or null if there is nothing to send. */
export async function cardFor(kind: Kind, lookups: Lookup[], origin: string): Promise<Card | null> {
  const last = lookups.at(-1);
  if (!last) return null;
  const image = (name: string) => `${origin}/img/card/${name}.jpg`;
  const card = (picture: string, body: string, footer: string): Card => ({ image: image(picture), body: body.slice(0, 1024), footer, button: ABOUT });
  const r = last.result;
  switch (kind) {
    case "recipe":
      return writtenCard("recipe", String(last.args.dish ?? r.name), origin);
    case "weather":
      return writtenCard("weather", String(last.args.place ?? r.place), origin);
    case "joke":
      return card("joke", `🎄 ${r.joke}`, "Your butler • Jokes from icanhazdadjoke.com");
    case "countdown": {
      const n = r.daysUntilChristmasDay;
      return card("countdown", n === 0 ? "🎅 *It's Christmas Day!*" : `🎅 *${n} ${n === 1 ? "sleep" : "sleeps"}* until Christmas Day`, "Your butler • Merry Christmas");
    }
    case "superhero":
      return card("versus", heroes(lookups.map((l) => l.result)), "Your butler • Stats from superhero-api");
    case "order":
      return card("pizza", (r.orders ?? [r]).map(order).join("\n\n"), "Nimble Pizza • a made-up pizza shop");
  }
}
