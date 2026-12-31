import dotenv from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const ENV_FILE = process.env.SOLO_ENV_FILE?.trim() || resolve(here, "..", ".env");

// Load .env immediately when this module is evaluated, guaranteeing
// that process.env is populated before any dependent module reads it.
dotenv.config({ path: ENV_FILE });
