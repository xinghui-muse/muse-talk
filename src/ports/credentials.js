// Credentials port. Standalone: environment variables (see .env.example).
// Platform adapters inject their own credential store instead; keys never
// enter the repository or the character pack.
import { readFileSync, existsSync } from "node:fs";

export function loadCredentials(env = process.env, envFile = ".env") {
  const file = {};
  if (existsSync(envFile)) {
    for (const line of readFileSync(envFile, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
      if (m) file[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
  const get = (k) => env[k] || file[k] || "";
  return {
    apiKey: get("LLM_API_KEY"),
    baseUrl: get("LLM_BASE_URL") || "https://api.openai.com/v1",
    model: get("LLM_MODEL") || "gpt-4o-mini",
    imageModel: get("IMAGE_MODEL"),
    port: Number(get("PORT") || 8787),
    pack: get("COMPANION_PACK"),
  };
}
