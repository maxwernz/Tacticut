import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { app, type BrowserWindow } from "electron";
import { z } from "zod";
import { airplaySyncSchema } from "../src/airplay";

const eventSchema = z.object({
  event: z.enum(["ready", "active", "failed", "picker"]),
  value: z.boolean(),
});
const rectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
});

/** Runs the native AirPlay helper, started the first time the button is used. */
export function installAirplay(
  win: BrowserWindow,
  handle: (name: string, fn: (...args: any[]) => unknown) => void,
  mediaPath: (url: string) => string | undefined,
) {
  if (process.platform !== "darwin") return;
  let child: ChildProcess | null = null;
  const binary = () =>
    (!app.isPackaged && process.env.TACTICUT_AIRPLAY_HELPER) ||
    join(__dirname, "airplay").replace("app.asar", "app.asar.unpacked");
  const notify = (event: string, value: boolean) => {
    if (!win.isDestroyed()) win.webContents.send("airplay", event, value);
  };
  const send = (command: object) =>
    child?.stdin?.write(JSON.stringify(command) + "\n");
  const start = () => {
    if (child) return;
    const started = spawn(binary(), [], { stdio: ["pipe", "pipe", "ignore"] });
    child = started;
    const ended = () => {
      if (child !== started) return;
      child = null;
      notify("active", false);
    };
    started.on("error", (error) => {
      console.error("AirPlay helper", error);
      ended();
      notify("unavailable", true);
    });
    started.on("exit", ended);
    started.stdin!.on("error", () => {});
    createInterface({ input: started.stdout! }).on("line", (line) => {
      try {
        const { event, value } = eventSchema.parse(JSON.parse(line));
        // Closing the list hands the keyboard back, so shortcuts work at once.
        if (
          event === "picker" &&
          !value &&
          !win.isDestroyed() &&
          win.isVisible()
        ) {
          app.focus({ steal: true });
          win.focus();
        }
        notify(event, value);
      } catch {
        /* not one of our events */
      }
    });
  };
  handle("airplay-pick", (raw) => {
    const rect = rectSchema.parse(raw);
    const bounds = win.getContentBounds();
    const zoom = win.webContents.getZoomFactor();
    start();
    send({
      cmd: "pick",
      x: bounds.x + rect.x * zoom,
      y: bounds.y + rect.y * zoom,
      width: rect.width * zoom,
      height: rect.height * zoom,
    });
  });
  handle("airplay-load", (raw) => {
    const url = z.string().nullable().parse(raw);
    start();
    send({ cmd: "load", path: url ? mediaPath(url) : undefined });
  });
  handle("airplay-sync", (raw) => {
    send({ cmd: "sync", ...airplaySyncSchema.parse(raw) });
  });
  // The helper also quits by itself when this pipe closes.
  win.once("closed", () => child?.kill());
  app.on("will-quit", () => child?.kill());
}
