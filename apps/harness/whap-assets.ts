import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const assets: Record<string, string> = {
  "index.html": "text/html; charset=utf-8",
  "styles.css": "text/css; charset=utf-8",
  "app.js": "text/javascript; charset=utf-8",
  "chat-state.mjs": "text/javascript; charset=utf-8",
  "hosted-client.mjs": "text/javascript; charset=utf-8",
};
const directory = new URL("../../scripts/whap-ui/public/", import.meta.url);

async function source(name: string) {
  const contents = await readFile(new URL(name, directory), "utf8");
  return name === "index.html"
    ? contents.replace('data-whap-mode="local"', 'data-whap-mode="hosted"')
    : contents;
}

/** One visual implementation for loopback Whap and the authenticated simulator.
 * This emits only public UI assets; all lead data and actions require staff APIs. */
export function whapAssets(): Plugin {
  return {
    name: "durbash-whap-assets",
    configureServer(server) {
      server.watcher.add(fileURLToPath(directory));
      server.middlewares.use((request, response, next) => {
        const pathname = new URL(request.url ?? "/", "http://localhost")
          .pathname;
        if (pathname === "/whap") {
          response.writeHead(302, { Location: "/whap/" });
          response.end();
          return;
        }
        if (!pathname.startsWith("/whap/")) return next();
        const name = pathname.slice("/whap/".length) || "index.html";
        const mime = assets[name];
        if (!mime || request.method !== "GET") {
          response.writeHead(404);
          response.end();
          return;
        }
        void source(name)
          .then((body) => {
            response.writeHead(200, {
              "Content-Type": mime,
              "Cache-Control": "no-store",
            });
            response.end(body);
          })
          .catch(next);
      });
    },
    async generateBundle() {
      for (const name of Object.keys(assets)) {
        this.emitFile({
          type: "asset",
          fileName: `whap/${name}`,
          source: await source(name),
        });
      }
    },
  };
}
