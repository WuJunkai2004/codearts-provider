import * as esbuild from "esbuild";
import { createRequire } from "node:module";
import { rmSync } from "node:fs";
import { join } from "node:path";

// DSH is optional: `@deepseek-ai/schemastery` is its only bundled dependency.
const dsh = (() => {
  try {
    createRequire(import.meta.url).resolve("@deepseek-ai/schemastery");
    return true;
  } catch {
    return false;
  }
})();

// Without that dependency the DSH half is swapped for its empty stand-in, so
// esbuild drops it (and the schema library) from the bundle.
const noImportDsh = {
  name: "no-dsh",
  setup: (build) =>
    build.onResolve({ filter: /^\.\/dsh\/index\.js$/ }, () => ({
      path: join(import.meta.dirname, "src/dsh/absent.ts"),
    })),
};

// Self-contained server-plugin bundle: zero runtime deps — type-only imports
// (`@opencode-ai/plugin`, zod) are erased, so nothing is inlined or external.
// Output overwrites tsc's dist/index.js (tests import the other dist/*.js
// modules, which stay).
await esbuild.build({
  entryPoints: ["src/index.ts"],
  outfile: "dist/index.js",
  format: "esm",
  platform: "node",
  bundle: true,
  minify: false,
  plugins: dsh ? [] : [noImportDsh],
});

if (dsh) {
  // Classic script (`window.__ModuleLoader__.load`), so an IIFE, not an ES module.
  await esbuild.build({
    entryPoints: ["src/dsh/client.ts"],
    outfile: "dist/client.js",
    format: "iife",
    platform: "browser",
    bundle: true,
    minify: false,
  });
} else {
  // A previous build with the optional dep installed may have left a client
  // bundle behind. package.json still lists it, so remove it instead of
  // publishing or serving stale client code from a build that has no DSH half.
  rmSync("dist/client.js", { force: true });
}
