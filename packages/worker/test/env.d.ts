import type { Env } from "../src/env.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv extends Env {}
}
