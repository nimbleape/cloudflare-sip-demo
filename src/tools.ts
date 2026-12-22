import { END_TOOL } from "./end-call";
import { XMAS_TOOLS, runXmasTool } from "./christmas";
import { HERO_TOOLS, runHeroTool } from "./heroes";
import { ORDER_TOOLS, runOrderTool } from "./orders";

export const TOOLS = [...ORDER_TOOLS, ...HERO_TOOLS, ...XMAS_TOOLS, END_TOOL];

/** Run a tool the model asked for. Always returns something JSON-serialisable, never throws. */
export async function runTool(name: string, argsJson: string): Promise<unknown> {
  let args: Record<string, unknown>;
  try {
    args = argsJson ? JSON.parse(argsJson) : {};
  } catch {
    return { error: "arguments were not valid JSON" };
  }
  try {
    if (name === "get_superhero") return await runHeroTool(args);
    return runOrderTool(name, args) ?? (await runXmasTool(name, args)) ?? { error: `unknown tool ${name}` };
  } catch (error) {
    console.error("tool failed", name, error);
    return { error: "the lookup service is not responding" };
  }
}
