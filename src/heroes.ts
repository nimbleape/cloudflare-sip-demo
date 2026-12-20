/** Superhero lookups for the voice agent, backed by the community superhero-api dataset (no key needed). */

const DATA_URL = "https://akabab.github.io/superhero-api/api/all.json";

type RawHero = {
  id: number;
  name: string;
  powerstats: Record<string, number | null>;
  biography: { fullName?: string; publisher?: string | null; alignment?: string; firstAppearance?: string };
  appearance: { race?: string | null; gender?: string };
  work: { occupation?: string; base?: string };
};

export type Hero = {
  name: string;
  fullName?: string;
  publisher?: string | null;
  alignment?: string;
  powerstats: Record<string, number | null>;
  race?: string | null;
  occupation?: string;
  firstAppearance?: string;
};

// The dataset is ~900 KB with no search endpoint, so fetch it once per isolate and match names ourselves.
let loaded: Promise<Hero[]> | null = null;

function load(): Promise<Hero[]> {
  loaded ??= fetch(DATA_URL, { cf: { cacheTtl: 86_400, cacheEverything: true } } as RequestInit)
    .then(async (res) => {
      if (!res.ok) throw new Error(`superhero data ${res.status}`);
      const raw = (await res.json()) as RawHero[];
      return raw.map((h) => ({
        name: h.name,
        fullName: h.biography.fullName || undefined,
        publisher: h.biography.publisher,
        alignment: h.biography.alignment,
        powerstats: h.powerstats,
        race: h.appearance.race,
        occupation: h.work.occupation?.slice(0, 120),
        firstAppearance: h.biography.firstAppearance,
      }));
    })
    .catch((error) => {
      loaded = null; // retry next time
      throw error;
    });
  return loaded;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Exact name, then prefix, then substring (shortest name first). So "thor" finds Thor and not Lex Luthor. */
export async function findHeroes(query: string): Promise<Hero[]> {
  const q = norm(query);
  if (!q) return [];
  const all = await load();
  const exact = all.filter((h) => norm(h.name) === q);
  if (exact.length) return exact;
  const rank = (h: Hero) => norm(h.name).length;
  const prefix = all.filter((h) => norm(h.name).startsWith(q)).sort((a, b) => rank(a) - rank(b));
  if (prefix.length) return prefix;
  return all.filter((h) => norm(h.name).includes(q)).sort((a, b) => rank(a) - rank(b));
}

export const HERO_TOOLS = [
  {
    type: "function",
    function: {
      name: "get_superhero",
      description:
        "Look up a comic book character (Marvel, DC and others) by name. Returns power stats out of 100 (intelligence, strength, speed, durability, power, combat), real name, publisher and alignment. Call it once per character, so twice to compare two.",
      parameters: { type: "object", properties: { name: { type: "string", description: "Character name, e.g. Thor or Spider-Man" } }, required: ["name"] },
    },
  },
];

export async function runHeroTool(args: Record<string, unknown>): Promise<unknown> {
  const name = String(args.name ?? "");
  const matches = await findHeroes(name);
  if (!matches.length) return { error: `no character called ${name}` };
  const [best, ...rest] = matches;
  return { ...best, otherMatches: rest.slice(0, 4).map((h) => h.name) };
}
