import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'";

export default defineConfig({
  plugins: [
    viteSingleFile({ outputFileName: "app.html", removeViteModuleLoader: true }),
    {
      name: "mcp-app-csp",
      apply: "build",
      transformIndexHtml: html => html.replace(
        "<head>", `<head>\n    <meta http-equiv="Content-Security-Policy" content="${csp}">`,
      ),
    },
  ],
  esbuild: { legalComments: "none" },
  build: {
    outDir: "../assets",
    emptyOutDir: false,
    target: "es2022",
    modulePreload: false,
  },
});
