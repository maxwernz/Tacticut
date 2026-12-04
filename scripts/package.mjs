import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
// Match the installed layout even when npm invokes this script after pnpm install.
// Using npm's collector on pnpm's symlinks can omit native optional dependencies.
const pnpm = existsSync(resolve(root, "node_modules/.modules.yaml"));
const result = spawnSync(
  process.execPath,
  [require.resolve("electron-builder/cli.js"), ...process.argv.slice(2)],
  {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, npm_config_user_agent: pnpm ? "pnpm" : "npm" },
  },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
