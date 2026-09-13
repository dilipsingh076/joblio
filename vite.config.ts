import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwind from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

/**
 * The new frontend. The Node server in `src/` is unchanged and still does the work.
 *
 * ── Why Vite and not a framework that owns the server ─────────────────────────
 *
 * `src/server.ts` holds SMTP, IMAP, a file lock and a batch runner that streams progress over SSE.
 * It is a long-lived Node process and it is the program. A framework that wants to *be* the server
 * would have to take all of that over, and solo uses none of what such a framework offers in return:
 * no routing beyond a handful of steps, one user, no SSR, no SEO, loopback only.
 *
 * So Vite builds a bundle and the existing server serves it — which is what that server already did
 * with a single HTML file. The 2,409 lines of untypechecked inline JavaScript are what this replaces.
 */
export default defineConfig({
  root: here("./web"),
  plugins: [react(), tailwind()],

  resolve: {
    alias: {
      // The judgement — which roles fit, what a letter may claim. Shared with the CLI and the server.
      "@shared": here("./shared"),
      "@": here("./web/src"),
    },
  },

  server: {
    /**
     * Fail rather than move.
     *
     * Vite takes the next free port when this one is busy, and a moved port silently breaks the proxy
     * below — the screen loads and every request 404s, which reads as the API being broken.
     */
    port: 5180,
    strictPort: true,
    host: "127.0.0.1",

    /**
     * The API stays on the Node server; only the page comes from Vite.
     *
     * That keeps one implementation of sending, drafting and the tracker rather than two, and it means
     * `npm start` is still the whole program when the bundle is built.
     */
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${process.env.UI_PORT ?? 4321}`,
        changeOrigin: false,
      },
    },
  },

  build: {
    outDir: here("./web/dist"),
    emptyOutDir: true,
    /**
     * A stack trace from this UI is the interesting kind — a screen that failed while somebody was
     * mid-application. Unreadable minified frames would cost more than the file size saves.
     */
    sourcemap: true,
  },
});
