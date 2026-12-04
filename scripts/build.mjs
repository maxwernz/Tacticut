import { execFileSync } from "node:child_process";
import { build } from "esbuild";
await build({
  entryPoints: ["electron/main.ts", "electron/preload.ts"],
  outdir: "dist-electron",
  outExtension: { ".js": ".cjs" },
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["electron", "ffmpeg-static", "@ffprobe-installer/ffprobe", "@resvg/resvg-js"],
  sourcemap: true,
});
// Native AirPlay device list and playback; macOS only.
if (process.platform === "darwin")
  execFileSync(
    "swiftc",
    [
      "-O", "-swift-version", "5", "-target", "arm64-apple-macos14.0",
      "native/airplay.swift", "-o", "dist-electron/airplay",
      "-Xlinker", "-sectcreate", "-Xlinker", "__TEXT",
      "-Xlinker", "__info_plist", "-Xlinker", "native/airplay-Info.plist",
    ],
    { stdio: "inherit" },
  );
