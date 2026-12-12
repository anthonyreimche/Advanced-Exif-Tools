// Advanced EXIF Tools — entry point. Wires the panel, the Library grid-menu
// shortcuts, and the XMP-sidecar import hook onto the scoped Safelight API.

import { initRuntime } from "./rt";
import type { SafelightAPI } from "./safelight";
import { ToolsPanel, requestTab, type PanelTab } from "./Panel";
import { readSidecarForImport } from "./metadata/apply";
import { EXPORT_SETTINGS, embedForExport } from "./metadata/export";
import { settingsContribution } from "./settings";

const ID = "anthonyreimche.advanced-exif-tools";
const PANEL_ID = `${ID}.panel`;

export function activate(api: SafelightAPI): void {
  initRuntime(api);

  api.registerPanel({
    id: PANEL_ID,
    title: "EXIF Tools",
    component: ToolsPanel,
    defaultDock: { module: "library", direction: "right", order: 20, width: 300 },
  });

  // Core's grid menu has already selected the right-clicked photos (or kept the
  // selection they belong to); surface the panel on the matching tab. The dock
  // only offers a toggle, so an open panel is left alone rather than closed.
  const open = (tab: PanelTab) => {
    requestTab(tab);
    if (!api.dock.isPanelOpen(PANEL_ID)) api.dock.togglePanel(PANEL_ID);
  };

  api.registerGridMenuItem({
    id: `${ID}.rename`,
    // A label worked out per menu isn't one Safelight can look up, so it is
    // translated here.
    label: (ids) => (ids.length > 1 ? api.i18n.t("Batch rename… ({count})", { count: ids.length }) : api.i18n.t("Rename with template…")),
    order: 10,
    onClick: () => open("rename"),
  });

  api.registerGridMenuItem({
    id: `${ID}.metadata`,
    label: (ids) => (ids.length > 1 ? api.i18n.t("Edit metadata… ({count})", { count: ids.length }) : api.i18n.t("Edit metadata…")),
    order: 11,
    onClick: () => open("metadata"),
  });

  // Fold any XMP sidecar we wrote (for RAW/other) back onto the record on scan.
  api.registerCatalogHooks({
    id: `${ID}.sidecar`,
    onPhotoImport: (ctx) => readSidecarForImport(ctx),
  });

  api.registerExportProcessor({
    id: `${ID}.iptc`,
    label: "IPTC metadata",
    settings: EXPORT_SETTINGS,
    process: (blob, photo, settings) => embedForExport(blob, photo, settings),
  });

  api.registerSettings(settingsContribution);
}
