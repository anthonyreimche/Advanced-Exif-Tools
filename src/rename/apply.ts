// Execute a rename plan through core's atomic api.catalog.renamePhoto. When the
// plan involves a target↔target name swap (e.g. shifting a numbering range by
// one), core's collision guard would reject the direct rename, so we route the
// whole batch through unique temporary names first, then to their finals.
// Core carries only its own .safelight.json sidecar, so each rename also
// carries this extension's .xmp sidecar.

import { api } from "../rt";
import { carrySidecar } from "../metadata/apply";
import type { RenamePlan, PlanItem } from "./engine";
import type { CatalogPhoto } from "../safelight";

export interface ApplyProgress {
  done: number;
  total: number;
  current: string;
}

export interface ApplyOutcome {
  renamed: number;
  skipped: { name: string; reason: string }[];
  failed: { name: string; reason: string }[];
  /** Renamed photos whose .xmp sidecar stayed under the old name. */
  sidecars: { name: string; reason: string }[];
}

async function rename(
  id: string,
  base: string,
  label: string,
  sidecars: ApplyOutcome["sidecars"],
): Promise<{ ok: boolean; filename?: string; reason?: string }> {
  const photos: CatalogPhoto[] = api.stores.useCatalogStore.getState().photos;
  const before = photos.find((p) => p.id === id);
  const r = await api.catalog.renamePhoto(id, base);
  if (!r.ok) return { ok: false, reason: r.reason };
  if (before?.directoryHandle && r.filename !== before.filename) {
    const siblings = photos
      .filter((p) => p.id !== id && !p.copyOf && p.folder === before.folder)
      .map((p) => p.filename);
    try {
      await carrySidecar(before.directoryHandle, before.filename, r.filename, siblings);
    } catch (e) {
      sidecars.push({ name: label, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return { ok: true, filename: r.filename };
}

export async function applyRename(
  plan: RenamePlan,
  onProgress?: (p: ApplyProgress) => void,
): Promise<ApplyOutcome> {
  const active: PlanItem[] = plan.items.filter((it) => !it.skip && !it.unchanged);
  const outcome: ApplyOutcome = {
    renamed: 0,
    skipped: plan.items
      .filter((it) => it.skip)
      .map((it) => ({ name: it.oldName, reason: it.skip! })),
    failed: [],
    sidecars: [],
  };

  const total = active.length;
  let done = 0;
  const report = (current: string) => onProgress?.({ done, total, current });

  // A short nonce keeps phase-1 temp names unique and unlikely to collide with
  // anything already on disk. This runs in the app (not a workflow), so
  // Date.now() is available.
  const nonce = Date.now().toString(36);

  if (plan.needsTempPass) {
    const staged = new Map<string, string>();
    for (let i = 0; i < active.length; i++) {
      const it = active[i];
      const tempBase = `__aet_${nonce}_${i}`;
      const r = await rename(it.id, tempBase, it.oldName, outcome.sidecars);
      if (r.ok) staged.set(it.id, r.filename ?? tempBase);
      else outcome.failed.push({ name: it.oldName, reason: r.reason ?? "Rename failed." });
    }
    for (const it of active) {
      const tempName = staged.get(it.id);
      if (tempName === undefined) continue;
      report(it.newName);
      const r = await rename(it.id, it.newBase, it.oldName, outcome.sidecars);
      if (r.ok) {
        outcome.renamed++;
      } else {
        // Final leg failed (e.g. the target name collides with an unselected
        // file). Restore the original name so nothing is left stranded at its
        // temporary name.
        const origBase = it.oldName.replace(/\.[^.]+$/, "");
        const restored = await rename(it.id, origBase, it.oldName, outcome.sidecars);
        const reason = r.reason ?? api.i18n.t("Rename failed.");
        outcome.failed.push({
          name: it.oldName,
          reason: restored.ok
            ? reason
            : api.i18n.t("{reason} Restoring the name failed too, so it was left as {name}.", { reason, name: tempName }),
        });
      }
      done++;
    }
  } else {
    for (const it of active) {
      report(it.newName);
      const r = await rename(it.id, it.newBase, it.oldName, outcome.sidecars);
      if (r.ok) outcome.renamed++;
      else outcome.failed.push({ name: it.oldName, reason: r.reason ?? api.i18n.t("Rename failed.") });
      done++;
    }
  }

  report("");
  return outcome;
}
