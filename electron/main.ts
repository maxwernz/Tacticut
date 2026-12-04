import { app, BrowserWindow, dialog, ipcMain, Menu, protocol } from "electron";
import { tFor, type Language, type TranslationParams } from "../src/i18n";
import {
  createReadStream,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
} from "node:fs";
import { readFile, stat, unlink } from "node:fs/promises";
import { join, extname } from "node:path";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  categorySchema,
  categoryKey,
  defaults,
  sourceSchema,
  type SourceVideo,
} from "../src/domain";
import {
  atomicWrite,
  load,
  recoveryPayload,
  resolveSource,
  saveDocument,
} from "./files";
import { children, playbackProxy, probe, sourceFromPath } from "./media";
import { exportSchema, renderExport } from "./export";
import { renderPlayerExports } from "./playerExports";
import { saveReport } from "./reports";
import { ProjectLibraryStore } from "./library";
import type { Loaded } from "../src/api";
import { installAirplay } from "./airplay";
import { startUpdater } from "./updates/updater";

protocol.registerSchemesAsPrivileged([
  {
    scheme: "media",
    privileges: {
      standard: true,
      secure: true,
      stream: true,
      supportFetchAPI: true,
    },
  },
]);
// Move the pre-rename "Video Analyse TS" folder once, so recent projects,
// templates, settings and recovery snapshots survive the Tacticut rename.
function tacticutUserData(): string {
  const appData = app.getPath("appData");
  const current = join(appData, "Tacticut");
  const legacy = join(appData, "Video Analyse TS");
  try {
    if (existsSync(legacy)) {
      if (existsSync(current) && readdirSync(current).length === 0)
        rmdirSync(current);
      if (!existsSync(current)) renameSync(legacy, current);
    }
  } catch (error) {
    console.error("Could not move the old settings folder", error);
    if (existsSync(legacy) && !existsSync(current)) return legacy;
  }
  return current;
}
app.setPath(
  "userData",
  process.env.TACTICUT_USER_DATA || tacticutUserData(),
);
let win: BrowserWindow;
let language: Language = "en";
let rebuildMenu = () => {};
const t = (source: string, params?: TranslationParams) =>
  tFor(language, source, params);
const languagePath = () => join(app.getPath("userData"), "language.json");
function languageMenus(
  items: Electron.MenuItemConstructorOptions[],
): Electron.MenuItemConstructorOptions[] {
  const roles: Record<string, string> = {
    about: "About Tacticut",
    services: "Services",
    hide: "Hide Tacticut",
    hideOthers: "Hide Others",
    unhide: "Show All",
    quit: "Quit Tacticut",
    close: "Close window",
    cut: "Cut",
    copy: "Copy",
    paste: "Paste",
    selectAll: "Select All",
    togglefullscreen: "Toggle Fullscreen",
    toggleDevTools: "Developer Tools",
  };
  return items.map((item) => ({
    ...item,
    ...(item.label
      ? { label: t(item.label) }
      : typeof item.role === "string" && roles[item.role]
        ? { label: t(roles[item.role]) }
        : {}),
    ...(Array.isArray(item.submenu)
      ? { submenu: languageMenus(item.submenu) }
      : {}),
  }));
}
let checkForUpdates: () => Promise<"available" | "current" | null> = async () =>
  null;
if (!app.requestSingleInstanceLock()) app.exit(0);
/**
 * An Analysis opened from Finder or Explorer. The window fetches it with
 * "open-pending", so it can ask about unsaved changes first and can never name
 * a path itself.
 */
let pendingFile: string | null = null;
// Automated tests run the app without a window or Dock icon, so it never takes focus.
const hidden = process.env.TACTICUT_HIDDEN === "1";
if (hidden) app.dock?.hide();
const PROJECT_FILE = /\.(tcut|analysis)$/i;
let rendererReady = false;
const analysisArg = (argv: string[]) =>
  argv.find((arg) => PROJECT_FILE.test(arg) && existsSync(arg)) ?? null;
function openFromSystem(path: string | null) {
  if (!path) return;
  pendingFile = path;
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    if (!hidden) win.focus();
    if (rendererReady) win.webContents.send("command", "open-file");
  }
}
// macOS: also fires before "ready" when a double-click launches the app.
app.on("open-file", (event, path) => {
  event.preventDefault();
  openFromSystem(path);
});
// Windows and Linux pass the file as an argument, to the first or a second instance.
if (process.platform !== "darwin")
  pendingFile = analysisArg(process.argv.slice(1));
app.on("second-instance", (_event, argv) => {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    if (!hidden) win.focus();
  }
  if (process.platform !== "darwin") openFromSystem(analysisArg(argv.slice(1)));
});
let dirty = false,
  approved = false;
let exporter: AbortController | null = null;
let recoveryQueue: Promise<unknown> = Promise.resolve();
const mediaPaths = new Map<string, string>();
const mediaTokens = new Map<string, string>();
const videoFilters = [
  {
    name: "Video",
    extensions: [
      "mp4",
      "mov",
      "m4v",
      "mkv",
      "avi",
      "webm",
      "mts",
      "m2ts",
      "wmv",
    ],
  },
];
// New projects are saved as .tcut; .analysis files from before the rename still open.
const analysisFilters = [{ name: "Analysis", extensions: ["tcut", "analysis"] }];
const recoveryPath = () => join(app.getPath("userData"), "recovery.json");
function queueRecovery(data: unknown) {
  const job = recoveryQueue
    .catch(() => {})
    .then(() =>
      data == null
        ? unlink(recoveryPath()).catch((e: NodeJS.ErrnoException) => {
            if (e.code !== "ENOENT") throw e;
          })
        : atomicWrite(recoveryPath(), JSON.stringify(recoveryPayload(data))),
    );
  recoveryQueue = job;
  return job;
}
function mediaURL(path: string) {
  let token = mediaTokens.get(path);
  if (!token) {
    token = randomUUID();
    mediaTokens.set(path, token);
    mediaPaths.set(token, path);
  }
  return `media://video/${token}`;
}
function registerIPC() {
  const library = new ProjectLibraryStore(
    join(app.getPath("userData"), "projects.json"),
  );
  const remember = async (data: Loaded) => {
    // Index failures must not turn a successful project save into an apparent failure.
    await library
      .remember(data)
      .catch((error) => console.warn("Project index:", error));
    return data;
  };
  ipcMain.on("window-control", (event, action) => {
    if (
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame
    )
      return;
    if (action === "minimize") win.minimize();
    else if (action === "maximize")
      win.isMaximized() ? win.unmaximize() : win.maximize();
    else if (action === "close") win.close();
  });
  const handle = (name: string, fn: (...args: any[]) => unknown) =>
    ipcMain.handle(name, (event, ...args) => {
      if (
        event.sender !== win.webContents ||
        event.senderFrame !== win.webContents.mainFrame
      )
        throw new Error("Untrusted request");
      return fn(...args);
    });
  installAirplay(win, handle, (url) =>
    mediaPaths.get(new URL(url).pathname.slice(1)),
  );
  handle("set-language", async (raw) => {
    const next = z.enum(["en", "de"]).parse(raw);
    await atomicWrite(languagePath(), JSON.stringify({ language: next }));
    language = next;
    rebuildMenu();
  });
  handle("open", async () => {
    const result = await dialog.showOpenDialog(win, {
      filters: analysisFilters.map((f) => ({ ...f, name: t(f.name) })),
      properties: ["openFile"],
    });
    return result.canceled ? null : remember(await load(result.filePaths[0]));
  });
  handle("open-pending", async () => {
    rendererReady = true;
    const path = pendingFile;
    pendingFile = null;
    return path ? remember(await load(path)) : null;
  });
  handle("save", async (raw, as) => {
    const data = recoveryPayload(raw);
    let path = data.path;
    if (as || !path || data.legacyPath) {
      const result = await dialog.showSaveDialog(win, {
        filters: analysisFilters.map((f) => ({ ...f, name: t(f.name) })),
        defaultPath:
          (data.legacyPath
            ? `${data.analysis.title.replace(/[/\\:*?"<>|]/g, "_")} (converted).tcut`
            : path?.replace(PROJECT_FILE, ".tcut")) ||
          `${data.analysis.title.replace(/[/\\:*?"<>|]/g, "_") || t("Untitled")}.tcut`,
      });
      if (result.canceled || !result.filePath) return null;
      path = PROJECT_FILE.test(result.filePath)
        ? result.filePath
        : `${result.filePath}.tcut`;
    }
    return remember(await saveDocument(data, path));
  });
  handle("projects", () => library.list());
  handle("browse-projects", async () => {
    const result = await dialog.showOpenDialog(win, {
      title: t("Add projects to library"),
      filters: analysisFilters.map((f) => ({ ...f, name: t(f.name) })),
      properties: ["openFile", "multiSelections"],
    });
    if (!result.canceled) {
      if (result.filePaths.length > 100)
        throw new Error("Add up to 100 projects at a time.");
      const documents = await Promise.all(
        result.filePaths.map((path) => load(path)),
      );
      for (const document of documents) await library.remember(document);
    }
    return library.list();
  });
  handle("open-project", (path) => library.open(z.string().min(1).parse(path)));
  handle("forget-project", (path) =>
    library.forget(z.string().min(1).parse(path)),
  );
  handle("create-collection", (paths, title) =>
    library.collection(
      z.array(z.string().min(1)).min(2).max(30).parse(paths),
      z.string().trim().min(1).max(120).parse(title),
    ),
  );
  handle("add-videos", async () => {
    const result = await dialog.showOpenDialog(win, {
      filters: videoFilters.map((f) => ({ ...f, name: t(f.name) })),
      properties: ["openFile", "multiSelections"],
    });
    const sources: SourceVideo[] = [];
    for (const path of result.filePaths)
      sources.push(await sourceFromPath(path));
    return sources;
  });
  handle("import-paths", async (raw) => {
    const paths = z.array(z.string().min(1)).max(100).parse(raw);
    const sources: SourceVideo[] = [];
    for (const path of paths) sources.push(await sourceFromPath(path));
    return sources;
  });
  handle("media", async (raw, documentPath, proxy) => {
    const source = sourceSchema.parse(raw);
    const original = await resolveSource(
      source,
      z.string().nullable().parse(documentPath),
    );
    const path = proxy
      ? await playbackProxy(
          original,
          join(app.getPath("userData"), "playback-cache"),
        )
      : original;
    return { ...(await probe(path)), path, url: mediaURL(path) };
  });
  handle("relink", async (raw) => {
    const source = sourceSchema.parse(raw);
    const result = await dialog.showOpenDialog(win, {
      title: t("Relink {name}", { name: source.display_name }),
      filters: videoFilters.map((f) => ({ ...f, name: t(f.name) })),
      properties: ["openFile"],
    });
    if (result.canceled) return null;
    const replacement = await sourceFromPath(result.filePaths[0]);
    if (
      !source.fingerprint ||
      source.fingerprint !== replacement.fingerprint ||
      source.byte_size !== replacement.byte_size ||
      source.duration_ms !== replacement.duration_ms
    ) {
      const answer = await dialog.showMessageBox(win, {
        type: "warning",
        message: source.fingerprint
          ? t("This is different footage.")
          : t("The original recording has no identity information."),
        detail: t(
          "Existing Clips will keep their timestamps. Replace this Source video anyway?",
        ),
        buttons: [t("Cancel"), t("Replace Source video")],
        defaultId: 0,
        cancelId: 0,
      });
      if (answer.response !== 1) return null;
    }
    return { ...replacement, id: source.id, display_name: source.display_name };
  });
  handle("recovery", queueRecovery);
  handle("restore", async () => {
    try {
      return recoveryPayload(
        JSON.parse(await readFile(recoveryPath(), "utf8")),
      );
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error(
        "The recovery snapshot could not be read. It has been preserved on disk.",
      );
    }
  });
  handle("template", async (raw) => {
    const path = join(app.getPath("userData"), "category-template.json");
    if (raw !== undefined) {
      const categories = z.array(categorySchema).parse(raw);
      if (new Set(categories.map(categoryKey)).size !== categories.length)
        throw new Error("Category names must be unique");
      await atomicWrite(path, JSON.stringify(categories));
      return categories;
    }
    try {
      return z
        .array(categorySchema)
        .parse(JSON.parse(await readFile(path, "utf8")));
    } catch {
      return defaults.map((c) => ({ ...c, id: randomUUID() }));
    }
  });
  handle("export", async (raw, rawOptions) => {
    if (exporter) throw new Error("An export is already running");
    const data = recoveryPayload(raw),
      options = exportSchema.parse({ ...rawOptions, language });
    const result = await dialog.showSaveDialog(win, {
      title: t("Combined export"),
      defaultPath: `${data.analysis.title.replace(/[/\\:*?"<>|]/g, "_") || "Analysis"}.mp4`,
      filters: [{ name: "MP4 video", extensions: ["mp4"] }],
    });
    if (result.canceled || !result.filePath) return null;
    exporter = new AbortController();
    const output = result.filePath.endsWith(".mp4")
      ? result.filePath
      : `${result.filePath}.mp4`;
    try {
      await renderExport(
        data,
        options,
        output,
        join(
          app.getAppPath(),
          app.isPackaged
            ? "dist/fonts/NotoSans.ttf"
            : "public/fonts/NotoSans.ttf",
        ),
        exporter.signal,
        (progress) => {
          if (!win.isDestroyed()) win.webContents.send("progress", progress);
        },
      );
      return output;
    } finally {
      exporter = null;
    }
  });
  handle("player-exports", async (raw, rawOptions) => {
    if (exporter) throw new Error("An export is already running");
    const data = recoveryPayload(raw),
      options = exportSchema.parse({ ...rawOptions, language });
    const target = await dialog.showOpenDialog(win, {
      title: t("Choose a folder for player review videos"),
      properties: ["openDirectory", "createDirectory"],
    });
    if (target.canceled || !target.filePaths[0]) return null;
    exporter = new AbortController();
    try {
      return await renderPlayerExports(
        data,
        options,
        target.filePaths[0],
        join(
          app.getAppPath(),
          app.isPackaged
            ? "dist/fonts/NotoSans.ttf"
            : "public/fonts/NotoSans.ttf",
        ),
        exporter.signal,
        (progress) => {
          if (!win.isDestroyed()) win.webContents.send("progress", progress);
        },
      );
    } finally {
      exporter = null;
    }
  });
  handle("cancel-export", () => exporter?.abort());
  handle("report", async (raw, rawIds, rawFormat) => {
    const data = recoveryPayload(raw);
    const ids = z.array(z.string().uuid()).min(1).max(100000).parse(rawIds);
    const format = z.enum(["pdf", "csv"]).parse(rawFormat);
    return saveReport(win, data.analysis, ids, format, data.path, language);
  });
  checkForUpdates = startUpdater({
    repo: "maxwernz/Tacticut",
    feed: process.env.TACTICUT_UPDATE_FEED,
    handle,
    quit: () => {
      approved = true;
      app.quit();
    },
  }).checkNow;
  ipcMain.on("dirty", (event, value) => {
    if (event.sender === win.webContents) {
      dirty = Boolean(value);
      win.setDocumentEdited(dirty);
    }
  });
  ipcMain.on("close-approved", (event) => {
    if (event.sender === win.webContents) {
      approved = true;
      win.close();
    }
  });
}
/** The menu item: an available update shows in the window; otherwise say why there is none. */
async function checkForUpdatesNow() {
  const found = await checkForUpdates();
  if (found === "available" || win.isDestroyed()) return;
  await dialog.showMessageBox(win, {
    type: found === "current" ? "info" : "warning",
    message:
      found === "current"
        ? t("Tacticut {version} is the latest version.", {
            version: app.getVersion(),
          })
        : t("Could not check for updates."),
    detail:
      found === "current"
        ? undefined
        : t("Check your internet connection and try again later."),
  });
}
app.whenReady().then(async () => {
  try {
    language = z
      .enum(["en", "de"])
      .parse(JSON.parse(readFileSync(languagePath(), "utf8")).language);
  } catch {
    language = app.getLocale().toLowerCase().startsWith("de") ? "de" : "en";
  }
  const icon = join(
    app.getAppPath(),
    app.isPackaged ? "dist" : "public",
    "app-icon.png",
  );
  if (process.platform === "darwin" && !app.isPackaged && !hidden)
    app.dock?.setIcon(icon);
  protocol.handle("media", async (request) => {
    const path = mediaPaths.get(new URL(request.url).pathname.slice(1));
    if (!path) return new Response("Not found", { status: 404 });
    try {
      const { size } = await stat(path);
      const range = request.headers.get("range");
      let start = 0,
        end = size - 1;
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!match || (!match[1] && !match[2]))
          return new Response(null, {
            status: 416,
            headers: { "Content-Range": `bytes */${size}` },
          });
        start = match[1]
          ? Number(match[1])
          : Math.max(0, size - Number(match[2]));
        end =
          match[1] && match[2]
            ? Math.min(Number(match[2]), size - 1)
            : size - 1;
        if (start > end || start >= size)
          return new Response(null, {
            status: 416,
            headers: { "Content-Range": `bytes */${size}` },
          });
      }
      const types: Record<string, string> = {
        ".mp4": "video/mp4",
        ".mov": "video/quicktime",
        ".m4v": "video/mp4",
        ".webm": "video/webm",
        ".mkv": "video/x-matroska",
      };
      const headers: Record<string, string> = {
        "Content-Type":
          types[extname(path).toLowerCase()] || "application/octet-stream",
        "Accept-Ranges": "bytes",
        "Content-Length": String(end - start + 1),
      };
      if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
      return new Response(
        request.method === "HEAD"
          ? null
          : (Readable.toWeb(
              createReadStream(path, { start, end }),
            ) as ReadableStream),
        { status: range ? 206 : 200, headers },
      );
    } catch {
      return new Response("Media unavailable", { status: 404 });
    }
  });
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1000,
    minHeight: 680,
    backgroundColor: "#141619",
    title: "Tacticut",
    icon,
    show: !hidden,
    titleBarStyle: "hidden",
    trafficLightPosition: { x: 16, y: 17 },
    ...(process.platform !== "darwin" ? { frame: false } : {}),
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      additionalArguments: [`--tacticut-language=${language}`],
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // A hidden test window must keep timers and video running at full speed.
      backgroundThrottling: !hidden,
    },
  });
  registerIPC();
  if (process.platform !== "darwin") win.setMenuBarVisibility(false);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  const command = (name: string) => () => win.webContents.send("command", name);
  rebuildMenu = () => {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(
        languageMenus([
          ...(process.platform === "darwin"
            ? [
                {
                  label: app.name,
                  submenu: [
                    { role: "about" as const },
                    {
                      label: "Settings…",
                      accelerator: "CmdOrCtrl+,",
                      click: command("settings"),
                    },
                    {
                      label: "Check for Updates…",
                      click: () => void checkForUpdatesNow(),
                    },
                    { type: "separator" as const },
                    { role: "services" as const },
                    { type: "separator" as const },
                    { role: "hide" as const },
                    { role: "hideOthers" as const },
                    { role: "unhide" as const },
                    { type: "separator" as const },
                    { role: "quit" as const },
                  ],
                },
              ]
            : []),
          {
            label: "File",
            submenu: [
              {
                label: "Projects and collections…",
                click: command("projects"),
              },
              {
                label: "New Analysis",
                accelerator: "CmdOrCtrl+N",
                click: command("new"),
              },
              {
                label: "Open Analysis…",
                accelerator: "CmdOrCtrl+O",
                click: command("open"),
              },
              {
                label: "Add Source videos…",
                accelerator: "CmdOrCtrl+Shift+V",
                click: command("add"),
              },
              { type: "separator" },
              {
                label: "Save",
                accelerator: "CmdOrCtrl+S",
                click: command("save"),
              },
              {
                label: "Save As…",
                accelerator: "CmdOrCtrl+Shift+S",
                click: command("save-as"),
              },
              {
                label: "Combined export…",
                accelerator: "CmdOrCtrl+E",
                click: command("export"),
              },
              { type: "separator" },
              { role: "close" },
            ],
          },
          {
            label: "Edit",
            submenu: [
              {
                label: "Undo",
                accelerator: "CmdOrCtrl+Z",
                click: command("undo"),
              },
              {
                label: "Redo",
                accelerator: "CmdOrCtrl+Shift+Z",
                click: command("redo"),
              },
              { type: "separator" },
              { role: "cut" },
              { role: "copy" },
              { role: "paste" },
              { role: "selectAll" },
            ],
          },
          {
            label: "Analysis",
            submenu: [
              {
                label: "Project setup · roster & templates",
                click: command("setup"),
              },
              { label: "Manage Categories", click: command("categories") },
              { label: "Category template", click: command("template") },
            ],
          },
          {
            label: "View",
            submenu: [
              ...(process.platform === "darwin"
                ? []
                : [
                    {
                      label: "Settings…",
                      accelerator: "CmdOrCtrl+,",
                      click: command("settings"),
                    },
                  ]),
              {
                label: "Appearance",
                submenu: [
                  { label: "Light", click: command("theme-light") },
                  { label: "Dark", click: command("theme-dark") },
                  { label: "Follow system", click: command("theme-system") },
                ],
              },
              { role: "togglefullscreen" },
              ...(app.isPackaged ? [] : [{ role: "toggleDevTools" as const }]),
            ],
          },
          {
            label: "Help",
            submenu: [
              { label: "Welcome tour", click: command("tour") },
              ...(process.platform !== "darwin"
                ? [
                    {
                      label: "Check for Updates…",
                      click: () => void checkForUpdatesNow(),
                    },
                  ]
                : []),
            ],
          },
        ]),
      ),
    );
  };
  rebuildMenu();
  win.on("close", (event) => {
    if (!approved) {
      event.preventDefault();
      win.webContents.send("command", "close");
    }
  });
  if (process.env.VITE_DEV_SERVER_URL)
    await win.loadURL(process.env.VITE_DEV_SERVER_URL);
  else await win.loadFile(join(__dirname, "../dist/index.html"));
});
app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => {
  for (const child of children) child.kill();
});
