// Wrangler bundles *.md files as text modules (see `rules` in wrangler.jsonc).
declare module "*.md" {
  const text: string;
  export default text;
}

// and *.jpg files as their bytes (see `rules` in wrangler.config.ts).
declare module "*.jpg" {
  const bytes: ArrayBuffer;
  export default bytes;
}
