/** Festive tools for the voice agent: live North Pole weather, Christmas recipes, jokes and a countdown. */

const UA = { "User-Agent": "cloudflare-sip-demo (https://github.com/nimbleape/cloudflare-sip-demo)", Accept: "application/json" };

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(6000) });
  if (!res.ok) throw new Error(`${new URL(url).host} returned ${res.status}`);
  return (await res.json()) as T;
}

// ---- weather (Open-Meteo, no key) ----

const PLACES: Record<string, { name: string; latitude: number; longitude: number }> = {
  "north pole": { name: "the North Pole", latitude: 90, longitude: 0 },
  "the north pole": { name: "the North Pole", latitude: 90, longitude: 0 },
  rovaniemi: { name: "Rovaniemi, Santa's official hometown in Finnish Lapland", latitude: 66.5, longitude: 25.73 },
  lapland: { name: "Rovaniemi, Santa's official hometown in Finnish Lapland", latitude: 66.5, longitude: 25.73 },
  "santa's village": { name: "Rovaniemi, Santa's official hometown in Finnish Lapland", latitude: 66.5, longitude: 25.73 },
  "santas village": { name: "Rovaniemi, Santa's official hometown in Finnish Lapland", latitude: 66.5, longitude: 25.73 },
};

// WMO weather codes, boiled down to what you would say out loud.
function conditions(code: number): string {
  if (code === 0) return "clear";
  if (code <= 3) return "partly cloudy";
  if (code === 45 || code === 48) return "foggy";
  if (code >= 51 && code <= 57) return "drizzle";
  if (code >= 61 && code <= 67) return "rain";
  if (code >= 71 && code <= 77) return "snow";
  if (code >= 80 && code <= 82) return "rain showers";
  if (code === 85 || code === 86) return "snow showers";
  if (code >= 95) return "thunderstorms";
  return "unsettled";
}

async function findPlace(asked: string) {
  const known = PLACES[asked.toLowerCase()];
  if (known) return known;
  const geo = await getJson<{ results?: { name: string; country?: string; latitude: number; longitude: number }[] }>(
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(asked)}&count=1`,
  );
  const hit = geo.results?.[0];
  return hit && { name: [hit.name, hit.country].filter(Boolean).join(", "), latitude: hit.latitude, longitude: hit.longitude };
}

async function weather(args: Record<string, unknown>) {
  const asked = String(args.place ?? "").trim();
  if (!asked) return { error: "no place given" };
  const place = await findPlace(asked);
  if (!place) return { error: `could not find a place called ${asked}` };
  const w = await getJson<{ current: { temperature_2m: number; wind_speed_10m: number; snowfall: number; weather_code: number } }>(
    `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}` +
      `&current=temperature_2m,wind_speed_10m,snowfall,weather_code`,
  );
  const c = w.current;
  return {
    place: place.name,
    temperatureCelsius: Math.round(c.temperature_2m),
    windKilometresPerHour: Math.round(c.wind_speed_10m),
    snowfallCentimetresInTheLastHour: c.snowfall,
    conditions: conditions(c.weather_code),
  };
}

// ---- recipes (TheMealDB, no key) ----

type Meal = Record<string, string | null> & { strMeal: string; strCategory: string; strArea: string; strInstructions: string };

async function recipe(args: Record<string, unknown>) {
  const dish = String(args.dish ?? "").trim();
  if (!dish) return { error: "no dish given" };
  const found = await getJson<{ meals: Meal[] | null }>(`https://www.themealdb.com/api/json/v1/1/search.php?s=${encodeURIComponent(dish)}`);
  const meal = found.meals?.[0];
  if (!meal) return { error: `no recipe for ${dish}`, tryInstead: ["mince pies", "christmas pudding trifle", "christmas cake"] };
  const ingredients: string[] = [];
  for (let i = 1; i <= 20; i++) {
    const name = meal[`strIngredient${i}`]?.trim();
    if (name) ingredients.push([meal[`strMeasure${i}`]?.trim(), name].filter(Boolean).join(" "));
  }
  const method = meal.strInstructions.replace(/\s+/g, " ").trim();
  return {
    name: meal.strMeal,
    kind: `${meal.strArea} ${meal.strCategory}`.toLowerCase(),
    ingredients,
    method: method.slice(0, 900),
    methodContinues: method.length > 900,
  };
}

// ---- jokes (icanhazdadjoke, no key) ----

async function joke(args: Record<string, unknown>) {
  const topic = String(args.topic ?? "").trim() || "christmas";
  const search = async (term: string) =>
    (await getJson<{ results: { joke: string }[] }>(`https://icanhazdadjoke.com/search?term=${encodeURIComponent(term)}&limit=30`)).results;
  let results = await search(topic);
  if (!results.length) results = await search("christmas");
  if (!results.length) return { error: "no jokes to hand" };
  return { joke: results[Math.floor(Math.random() * results.length)].joke.replace(/\s+/g, " ").trim() };
}

// ---- countdown (no API: it is just a date) ----

function countdown() {
  // Work in UK time, so "today" matches the caller's idea of today.
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "numeric", day: "numeric" }).formatToParts(new Date());
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const [year, month, day] = [get("year"), get("month"), get("day")];
  const today = Date.UTC(year, month - 1, day);
  let christmas = Date.UTC(year, 11, 25);
  if (today > christmas) christmas = Date.UTC(year + 1, 11, 25);
  const days = Math.round((christmas - today) / 86_400_000);
  return {
    daysUntilChristmasDay: days,
    sleepsUntilChristmasDay: days,
    note: days === 0 ? "It is Christmas Day today." : days === 1 ? "It is Christmas Eve today." : undefined,
  };
}

// ---- tool definitions and dispatch ----

export const XMAS_TOOLS = [
  {
    type: "function",
    function: {
      name: "get_weather",
      description:
        "Get the current weather for a place. Works for the North Pole and Santa's village in Rovaniemi, Finland, and for any town or city. Returns temperature in Celsius, wind, snowfall and conditions.",
      parameters: { type: "object", properties: { place: { type: "string", description: "e.g. North Pole, Rovaniemi, London" } }, required: ["place"] },
    },
  },
  {
    type: "function",
    function: {
      name: "get_christmas_recipe",
      description: "Look up a recipe for a Christmas dish, such as mince pies, Christmas pudding trifle or Christmas cake. Returns ingredients and method.",
      parameters: { type: "object", properties: { dish: { type: "string", description: "e.g. mince pies" } }, required: ["dish"] },
    },
  },
  {
    type: "function",
    function: {
      name: "tell_christmas_joke",
      description: "Get a Christmas or Santa joke to tell the caller.",
      parameters: { type: "object", properties: { topic: { type: "string", description: "Optional, e.g. santa, reindeer, snow. Defaults to christmas." } } },
    },
  },
  {
    type: "function",
    function: {
      name: "days_until_christmas",
      description: "How many days, or sleeps, until Christmas Day.",
      parameters: { type: "object", properties: {} },
    },
  },
];

/** Run a festive tool, or return undefined if the name isn't one of ours. */
export async function runXmasTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case "get_weather":
      return weather(args);
    case "get_christmas_recipe":
      return recipe(args);
    case "tell_christmas_joke":
      return joke(args);
    case "days_until_christmas":
      return countdown();
    default:
      return undefined;
  }
}

// ---- what WhatsApp callers are sent ----

export type Card = {
  image?: string;
  body: string; // at most 1024 characters
  footer: string; // at most 60
  button: { label: string; url: string }; // label at most 20
  followUp?: string;
};

const ABOUT = "https://nimblea.pe/blog/pipecat-in-a-cloudflare-container";

/** The method as numbered steps, within the 4096 characters a WhatsApp text holds. */
function steps(instructions: string): string {
  let lines = instructions.split(/[\r\n]+/).map((l) => l.trim()).filter((l) => l && !/^(step\s*)?\d+\.?$/i.test(l));
  if (lines.length < 3) lines = lines.join(" ").split(/(?<=[.!])\s+(?=[A-Z])/);
  let out = "*Method*";
  for (const [i, line] of lines.entries()) {
    const next = `\n\n*${i + 1}.* ${line.replace(/^(step\s*)?\d+[.):]\s*/i, "")}`;
    if (out.length + next.length > 4000) return `${out}\n\n…`;
    out += next;
  }
  return out;
}

async function recipeCard(dish: string): Promise<Card | null> {
  const found = await getJson<{ meals: Meal[] | null }>(`https://www.themealdb.com/api/json/v1/1/search.php?s=${encodeURIComponent(dish)}`);
  const meal = found.meals?.[0];
  if (!meal) return null;
  let body = `*${meal.strMeal}*\n_${meal.strArea} ${meal.strCategory}_\n\n*You will need*`;
  for (let i = 1; i <= 20; i++) {
    const name = meal[`strIngredient${i}`]?.trim();
    const line = name && `\n• ${[meal[`strMeasure${i}`]?.trim(), name].filter(Boolean).join(" ")}`;
    if (line && body.length + line.length <= 1024) body += line;
  }
  const url = meal.strSource || meal.strYoutube;
  return {
    image: meal.strMealThumb ?? undefined,
    body,
    footer: "Your butler • Recipe from TheMealDB",
    button: url ? { label: "Original recipe", url } : { label: "How this works", url: ABOUT },
    followUp: steps(meal.strInstructions),
  };
}

const SKY: Record<string, string> = { clear: "☀️", "partly cloudy": "⛅", foggy: "🌫️", drizzle: "🌦️", rain: "🌧️", "rain showers": "🌦️", snow: "❄️", "snow showers": "🌨️", thunderstorms: "⛈️" };

/** Which of our pictures (src/weather-images/) goes with these conditions. */
function picture(sky: string, night: boolean): string {
  const dayOrNight = (name: string) => (night ? `${name}-night` : name);
  if (sky === "clear") return dayOrNight("clear");
  if (sky === "foggy") return "fog";
  if (sky === "drizzle" || sky.startsWith("rain")) return "rain";
  if (sky.startsWith("snow")) return "snow";
  if (sky === "thunderstorms") return "storm";
  return dayOrNight("cloudy");
}

async function weatherCard(asked: string, origin: string): Promise<Card | null> {
  const place = await findPlace(asked);
  if (!place) return null;
  const w = await getJson<{
    current: { temperature_2m: number; wind_speed_10m: number; weather_code: number; is_day: number };
    daily: { time: string[]; weather_code: number[]; temperature_2m_max: number[]; temperature_2m_min: number[] };
  }>(
    `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}` +
      `&current=temperature_2m,wind_speed_10m,weather_code,is_day&daily=weather_code,temperature_2m_max,temperature_2m_min&forecast_days=3&timezone=auto`,
  );
  const sky = (code: number) => SKY[conditions(code)] ?? "🌡️";
  const day = (date: string) => new Intl.DateTimeFormat("en-GB", { weekday: "long", timeZone: "UTC" }).format(new Date(date));
  const c = w.current;
  const days = w.daily.time.map(
    (date, i) => `${sky(w.daily.weather_code[i])}  *${i ? day(date) : "Today"}*  ${Math.round(w.daily.temperature_2m_max[i])}° / ${Math.round(w.daily.temperature_2m_min[i])}°`,
  );
  const night = c.is_day === 0;
  return {
    image: `${origin}/img/weather/${picture(conditions(c.weather_code), night)}.jpg`,
    body:
      `${night && c.weather_code === 0 ? "🌙" : sky(c.weather_code)}  *${place.name}*\n\nNow: *${Math.round(c.temperature_2m)}°C*, ${conditions(c.weather_code)}\n` +
      `Wind ${Math.round(c.wind_speed_10m)} km/h\n\n${days.join("\n")}`,
    footer: "Your butler • Weather by Open-Meteo.com",
    button: { label: "How this works", url: ABOUT },
  };
}

/** A recipe or the weather laid out to be read on a screen, built from the same sources the agent speaks from. */
export async function writtenCard(what: string, subject: string, origin: string): Promise<Card | null> {
  if (what === "recipe") return recipeCard(subject);
  if (what === "weather") return weatherCard(subject, origin);
  return null;
}
