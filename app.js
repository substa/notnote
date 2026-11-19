/**
 * Application bootstrap.
 * Imports make feature dependencies explicit; this entry point restores appearance and content,
 * connects available graph storage, installs UI event adapters, and registers the PWA.
 */

import {
  loadGraphSettings,
  saveSettings,
  setAccent,
  setTheme,
  syncAssetCacheSize,
} from "./app/appearance.js";
import { composeApplication } from "./app/composition.js";
import {
  STORAGE_KEY,
  WELCOME_VERSION,
  bootAppearance,
  initialSettingsTab,
  localSettings,
  settingsRouteUrl,
  starter,
} from "./app/core.js";
import { getStoredDocs, loadMarkdown, requestAction } from "./app/document.js";
import { app, saveState } from "./app/dom.js";
import { graphRoute, graphStatusLabel, openGraphLanding } from "./app/graph-session.js";
import { syncOfflineGraph, watchRemoteGraph } from "./app/lifecycle.js";
import { showSettings } from "./app/settings.js";
import { Graph, session, state } from "./app/state.js";
import { setVimEnabled } from "./app/vim.js";



composeApplication();

let settings = { ...localSettings(), ...bootAppearance() };
const savedTheme = ["light", "dark", "system"].includes(settings.theme)
  ? settings.theme
  : "system";
setTheme(savedTheme, false);
setAccent(settings.accentColor || "#3f7fba", false);
setVimEnabled(Boolean(settings.vimEnabled), false, false);
let docs = getStoredDocs();
if (settings.welcomeVersion !== WELCOME_VERSION) {
  const welcome = docs.find(
    (doc) => doc.name === "Welcome" || doc.name === "Benvenuto",
  );
  if (welcome) {
    welcome.name = "Welcome";
    welcome.markdown = starter;
    welcome.updated = Date.now();
  } else if (docs.length)
    docs = [
      ...docs.slice(0, 9),
      {
        id: "notnote-welcome",
        name: "Welcome",
        markdown: starter,
        updated: Date.now(),
      },
    ];
  if (docs.length)
    localStorage.setItem(STORAGE_KEY, JSON.stringify(docs.slice(0, 10)));
  saveSettings({ welcomeVersion: WELCOME_VERSION });
}
function loadInitialDocument(options = {}) {
  const storedDocs = getStoredDocs();
  if (storedDocs.length)
    loadMarkdown(storedDocs[0].markdown, storedDocs[0].name, {
      id: storedDocs[0].id,
      ...options,
    });
  else loadMarkdown(starter, "Welcome", options);
}

app.classList.add("initial-loading");
saveState.textContent = "Loading…";
(async () => {
  try {
    // Show the saved replica immediately, even when the network is reachable
    // but slow. Reconcile with the server only after revealing the workspace.
    const remote = await Graph.RemoteGraphStore.connect("/api/graph", {
      preferCache: true,
    });
    session.graphStore = remote;
    session.graphSettings = null;
    await loadGraphSettings();
    const pages = await session.graphStore.scan();
    session.graphIndex = new Graph.GraphIndex(pages);
    if (state.dirty) return;
    session.journalDocuments.clear();
    session.graphHistory = [];
    session.graphHistoryIndex = -1;
    await openGraphLanding({ replaceRoute: true });
    // Subscribe only after the current page exists: the stream's open callback
    // performs a final scan that closes the startup manifest/event race.
    watchRemoteGraph();
    saveState.textContent = graphStatusLabel();
    return;
  } catch {}
  try {
    const restored = await Graph.GraphStore.restore();
    if (restored && (await restored.ensurePermission(false))) {
      session.graphStore = restored;
      session.graphSettings = null;
      await loadGraphSettings();
      const pages = await session.graphStore.scan();
      session.graphIndex = new Graph.GraphIndex(pages);
      if (state.dirty) return;
      session.journalDocuments.clear();
      session.graphHistory = [];
      session.graphHistoryIndex = -1;
      await openGraphLanding({ replaceRoute: true });
      return;
    }
  } catch {}
  if (!state.dirty)
    loadInitialDocument({ preserveGraphRoute: Boolean(graphRoute()) });
})().finally(() => {
  if (initialSettingsTab) {
    const tab =
      initialSettingsTab === "git" && !session.graphStore?.isRemote
        ? "general"
        : initialSettingsTab;
    history.replaceState({ notnoteSettings: tab }, "", settingsRouteUrl(tab));
    // Settings panels may fetch remote details; never keep startup hidden for them.
    showSettings(tab, { routeNavigation: true }).catch(() => {});
  }
  app.classList.remove("initial-loading");
  if (
    session.graphStore?.isRemote &&
    (session.graphStore.offline || session.graphStore.pendingCount)
  )
    void syncOfflineGraph();
});

if ("launchQueue" in window) {
  window.launchQueue.setConsumer(async (launchParams) => {
    const handle = launchParams.files?.[0];
    if (!handle) return;
    const file = await handle.getFile();
    requestAction(async () =>
      loadMarkdown(await file.text(), file.name, { handle }),
    );
  });
}
if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker
    .register("sw.js", { updateViaCache: "none" })
    .then((registration) => {
      syncAssetCacheSize();
      setTimeout(() => registration.update().catch(() => {}), 1000);
    })
    .catch(() => {});
  let workerReloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    syncAssetCacheSize();
    // The old worker may have served an obsolete cached shell for this launch.
    // Adopt updates without a manual refresh, but do not reload on the first
    // installation (no stale controller) or discard an edit already in progress.
    if (
      !hadController ||
      workerReloading ||
      state.dirty ||
      session.activeGraphBlock?.field?.isConnected ||
      session.activeSourceBlock?.isConnected
    )
      return;
    workerReloading = true;
    location.reload();
  });
}
