import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Loaded before every test file (see the "test" script in package.json).
 *
 * Points the app at throwaway folders and at no .env file, so a test that forgets to, or that
 * finishes writing after it has cleaned up, can never reach your real data or mail accounts.
 */
const root = mkdtempSync(join(tmpdir(), "joblio-test-"));
process.env.SOLO_DATA_DIR ||= join(root, "data");
process.env.SOLO_PROFILE_DIR ||= join(root, "profile");
process.env.SOLO_OUT_DIR ||= join(root, "out");
process.env.SOLO_ENV_FILE ||= join(root, "none.env");
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
