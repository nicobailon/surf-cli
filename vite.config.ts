import { defineConfig } from "vite";
import { resolve } from "path";
import { cpSync, mkdirSync, existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { fileURLToPath } from "url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  base: "/",
  define: {
    "process.env": {},
    global: "globalThis",
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
    rolldownOptions: {
      input: {
        "service-worker/index": resolve(__dirname, "src/service-worker/index.ts"),
        "content/index": resolve(__dirname, "src/content/index.ts"),
        "options/options": resolve(__dirname, "src/options/options.html"),
        "archive/archive": resolve(__dirname, "src/archive/archive.html"),
      },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
        manualChunks() {
          return undefined;
        },
      },
    },
  },
  plugins: [
    {
      name: "copy-extension-files",
      writeBundle() {
        // The extension reports the npm package version; manifest.json carries no version of its own.
        const manifest = JSON.parse(readFileSync(resolve(__dirname, "manifest.json"), "utf8"));
        const { version } = JSON.parse(readFileSync(resolve(__dirname, "package.json"), "utf8"));
        writeFileSync(
          resolve(__dirname, "dist/manifest.json"),
          `${JSON.stringify({ ...manifest, version }, null, 2)}\n`
        );

        cpSync(
          resolve(__dirname, "src/service-worker-loader.js"),
          resolve(__dirname, "dist/service-worker-loader.js")
        );

        const iconsDir = resolve(__dirname, "dist/icons");
        if (!existsSync(iconsDir)) mkdirSync(iconsDir, { recursive: true });
        for (const size of [16, 48, 128]) {
          const src = resolve(__dirname, `icons/icon-${size}.png`);
          if (existsSync(src)) {
            cpSync(src, resolve(iconsDir, `icon-${size}.png`));
          }
        }

        for (const page of ["options/options.html", "archive/archive.html"]) {
          const src = resolve(__dirname, "dist/src", page);
          if (existsSync(src)) {
            cpSync(src, resolve(__dirname, "dist", page));
          }
        }

        rmSync(resolve(__dirname, "dist/src"), { recursive: true, force: true });
      },
    },
  ],
});
