import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

let release;
const downloadUrl = (asset) =>
  `/downloads/${asset.name}${release.zip ? `?v=${asset.sha256}` : ""}`;
const escapeHtml = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        char
      ],
  );

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  css: { postcss: { plugins: [] } },
  plugins: [
    {
      name: "release-metadata",
      configResolved({ mode }) {
        const path = mode === "windows" ? "../dist/release.json" : "./src/release.json";
        release = JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
        if (mode === "windows" && !release.zip)
          throw new Error("Run npm run publish:win to prepare the installers.");
      },
      generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: "release.json",
          source: JSON.stringify(release, null, 2) + "\n",
        });
      },
      transformIndexHtml(html) {
        const replacements = {
          VERSION: release.version,
          RELEASE_DATE: release.date,
          RELEASE_URL: release.url,
          EXE_URL: downloadUrl(release.exe),
          MSI_URL: downloadUrl(release.msi),
          ZIP_URL: release.zip && downloadUrl(release.zip),
          ZIP_SIZE: release.zip && `${(release.zip.size / 1024 / 1024).toFixed(1)} MB`,
          RELEASE_LINK: release.zip ? "GitHub 历史版本" : "GitHub 备用下载",
          EXE_SIZE: `${(release.exe.size / 1024 / 1024).toFixed(1)} MB`,
          MSI_SIZE: `${(release.msi.size / 1024 / 1024).toFixed(1)} MB`,
          EXE_HASH: release.exe.sha256,
        };
        if (!release.zip) html = html.replace(/<!-- zip:start -->[\s\S]*?<!-- zip:end -->/g, "");
        return html.replace(/\{\{([A-Z_]+)\}\}/g, (match, key) => {
          if (!(key in replacements))
            throw new Error(`Unknown release token: ${match}`);
          return escapeHtml(replacements[key]);
        });
      },
    },
  ],
  build: { target: "es2022", outDir: "dist", emptyOutDir: true },
});
