// The extension's section in Preferences ▸ Extensions.

import type { SettingsContribution } from "./safelight";

export const PREVIEW_LAYOUT_KEY = "rename.previewLayout";

/** "fit": a new name sits beside its old one when the row has room for both.
 *  "stacked": every new name takes a line of its own. */
export type PreviewLayout = "fit" | "stacked";

export const DEFAULT_PREVIEW_LAYOUT: PreviewLayout = "fit";

export const settingsContribution: SettingsContribution = {
  title: "Advanced EXIF Tools",
  keywords: ["rename", "preview"],
  fields: [
    {
      key: PREVIEW_LAYOUT_KEY,
      label: "Rename preview",
      type: "select",
      default: DEFAULT_PREVIEW_LAYOUT,
      options: [
        { value: "fit", label: "Side by side when it fits" },
        { value: "stacked", label: "New name on its own line" },
      ],
    },
  ],
};
