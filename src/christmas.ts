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

async function weather(args: Record<string, unknown>) {
  const asked = String(args.place ?? "").trim();
  if (!asked) return { error: "no place given" };
  let place = PLACES[asked.toLowerCase()];
  if (!place) {
    const geo = await getJson<{ results?: { name: string; country?: string; latitude: number; longitude: number }[] }>(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(asked)}&count=1`,
    );
    const hit = geo.results?.[0];
    if (!hit) return { error: `could not find a place called ${asked}` };
    place = { name: [hit.name, hit.country].filter(Boolean).join(", "), latitude: hit.latitude, longitude: hit.longitude };
  }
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
