import { copyFile, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROJECT_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PUBLIC_ROOT_FILES = [
  "index.html", "admin.html", "app.js", "admin.js", "styles.css", "admin.css",
  "data.js", "services.js", "checkout-flow.mjs", "safe-html.mjs", "favicon.svg",
];
const PUBLIC_ASSET_EXTENSIONS = new Set([
  ".avif", ".gif", ".ico", ".jpeg", ".jpg", ".otf", ".png", ".svg", ".ttf", ".webp", ".woff", ".woff2",
]);

async function copyPublicAssets(source, destination) {
  let entries;
  try { entries = await readdir(source, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) {
      await copyPublicAssets(from, to);
    } else if (entry.isFile() && PUBLIC_ASSET_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
      await mkdir(destination, { recursive: true });
      await copyFile(from, to);
    }
  }
}

export async function buildStaticSite(root = PROJECT_ROOT, outputDirectory = resolve(root, "dist")) {
  const projectRoot = resolve(root);
  const outputRoot = resolve(outputDirectory);
  if (outputRoot === projectRoot || !outputRoot.startsWith(`${projectRoot}${process.platform === "win32" ? "\\" : "/"}`)) {
    throw new Error("Vercel output directory must be a child of the project root.");
  }

  await rm(outputRoot, { recursive: true, force: true });
  await mkdir(outputRoot, { recursive: true });
  for (const name of PUBLIC_ROOT_FILES) {
    const source = join(projectRoot, name);
    const info = await lstat(source);
    if (!info.isFile()) throw new Error(`Expected a public file: ${name}`);
    await copyFile(source, join(outputRoot, name));
  }
  const assetsRoot = join(projectRoot, "assets");
  try {
    if ((await lstat(assetsRoot)).isDirectory()) await copyPublicAssets(assetsRoot, join(outputRoot, "assets"));
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  return outputRoot;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const output = await buildStaticSite();
  console.log(`Vercel static storefront prepared in ${output}`);
}
