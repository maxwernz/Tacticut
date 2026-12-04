import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
} from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
const req = createRequire(resolve("package.json"));
test("AirPlay: the device list opens at the button and the TV follows the controls", async () => {
  test.skip(process.platform !== "darwin", "AirPlay is macOS only");
  test.setTimeout(120000);
  const dir = await mkdtemp(join(tmpdir(), "tacticut-airplay-"));
  let app: ElectronApplication | undefined;
  try {
    const footage = process.env.TACTICUT_TEST_VIDEO || join(dir, "match.mp4");
    if (!process.env.TACTICUT_TEST_VIDEO)
      expect(
        spawnSync(req("ffmpeg-static"), [
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=s=640x360:r=30",
          "-t",
          "20",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          footage,
        ]).status,
      ).toBe(0);
    // Stands in for the native helper: records commands, "connects" on pick.
    const helper = join(dir, "helper.sh");
    const log = join(dir, "log");
    await writeFile(
      helper,
      `#!/bin/sh
while IFS= read -r line; do
  printf '%s\\n' "$line" >> "${log}"
  case "$line" in *'"pick"'*) echo '{"event":"active","value":true}';; esac
  if [ -f "${dir}/drop" ]; then rm "${dir}/drop"; echo '{"event":"active","value":false}'; fi
done
`,
      { mode: 0o755 },
    );
    app = await electron.launch({
      args: [resolve(".")],
      env: { ...process.env, TACTICUT_USER_DATA: join(dir, "profile"), TACTICUT_AIRPLAY_HELPER: helper },
    });
    const page = await app.firstWindow();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await expect(
      page.getByRole("button", { name: "Add Source video", exact: true }),
    ).toBeEnabled();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [path],
      });
    }, footage);
    await page
      .getByRole("button", { name: "Add Source video", exact: true })
      .click();
    const main = page.locator(".player-panel video");
    await expect
      .poll(() => main.evaluate((v: HTMLVideoElement) => v.readyState))
      .toBeGreaterThanOrEqual(2);
    const commands = async () =>
      (await readFile(log, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    const last = async () =>
      (await commands()).filter((c) => c.cmd === "sync").at(-1);
    const button = page.getByTitle("AirPlay", { exact: true });
    const muted = () => main.evaluate((v: HTMLVideoElement) => v.muted);
    expect(await commands()).toEqual([]);
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await expect.poll(muted).toBe(true);
    const sent = await commands();
    expect(sent[0]).toEqual({ cmd: "load", path: footage });
    const pick = sent.find((c) => c.cmd === "pick");
    const box = (await button.boundingBox())!;
    const bounds = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].getContentBounds(),
    );
    expect(pick.x).toBeCloseTo(bounds.x + box.x, 0);
    expect(pick.y).toBeCloseTo(bounds.y + box.y, 0);
    await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
    await page.keyboard.press("ControlOrMeta+ArrowRight");
    await expect.poll(async () => (await last())?.time).toBeCloseTo(5, 1);
    expect((await last()).rate).toBe(0);
    await page.keyboard.press("Space");
    await expect.poll(async () => (await last())?.rate).toBe(1);
    await page.keyboard.press("ArrowUp");
    await expect.poll(async () => (await last())?.rate).toBeGreaterThan(1);
    await page.keyboard.press("Space");
    await expect.poll(async () => (await last())?.rate).toBe(0);
    // Back to this computer: its sound returns.
    await writeFile(join(dir, "drop"), "");
    await expect(button).toHaveAttribute("aria-pressed", "false");
    await expect.poll(muted).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    if (app) await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 200,
    });
  }
});
