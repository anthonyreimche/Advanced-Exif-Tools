// The Rename tab: build a filename template from tokens + numbering, preview the
// result across the selection, and apply it through core's atomic rename.

import { React, api, ui } from "../rt";
import {
  planRename, templateUsesSubsec, subsecOf, seqStepOf, DEFAULT_OPTIONS,
  type RenameOptions, type CaseMode,
} from "./engine";
import { harvestSubsec, missingSubsec, subsecMap } from "./subsec";
import { applyRename } from "./apply";
import { PREVIEW_LAYOUT_KEY, DEFAULT_PREVIEW_LAYOUT, type PreviewLayout } from "../settings";

interface Preset {
  name: string;
  opts: RenameOptions;
}

const BUILTIN_PRESETS: Preset[] = [
  { name: "Original name", opts: { ...DEFAULT_OPTIONS, template: "{name}" } },
  { name: "Name + number", opts: { ...DEFAULT_OPTIONS, template: "{name}_{seq}" } },
  { name: "Date + number", opts: { ...DEFAULT_OPTIONS, template: "{date}_{seq}" } },
  { name: "Timestamp + subseconds", opts: { ...DEFAULT_OPTIONS, template: "{yyyy}{mon}{day}_{hour}{min}{sec}.{subsec}" } },
  { name: "Year-month + number", opts: { ...DEFAULT_OPTIONS, template: "{yyyy}-{mon}_{seq}" } },
  { name: "Camera + number", opts: { ...DEFAULT_OPTIONS, template: "{model}_{seq}" } },
];

const OPTS_KEY = "rename.options";
const PRESETS_KEY = "rename.presets";
const PREVIEW_LIMIT = 8;

export function RenameTab(): React.ReactElement {
  const { Button, TextInput, NumberInput, SegmentedControl, Select, Section, Field, Row, Stack, LoadingDots, Text, Callout } = ui;
  const targets = api.catalog.useTargetPhotos();
  const t = api.i18n.useT();

  const [opts, setOpts] = React.useState<RenameOptions>(() =>
    api.settings.get<RenameOptions>(OPTS_KEY, DEFAULT_OPTIONS),
  );
  const [layout, setLayout] = React.useState<PreviewLayout>(() =>
    api.settings.get<PreviewLayout>(PREVIEW_LAYOUT_KEY, DEFAULT_PREVIEW_LAYOUT),
  );
  React.useEffect(
    () => api.settings.onChange((key, value) => {
      if (key === PREVIEW_LAYOUT_KEY) setLayout(value === "stacked" ? "stacked" : "fit");
    }),
    [],
  );
  const [userPresets, setUserPresets] = React.useState<Preset[]>(() =>
    api.settings.get<Preset[]>(PRESETS_KEY, []),
  );
  const [applying, setApplying] = React.useState(false);
  const [presetName, setPresetName] = React.useState("");

  const set = (patch: Partial<RenameOptions>) => {
    setOpts((prev) => {
      const next = { ...prev, ...patch };
      api.settings.set(OPTS_KEY, next);
      return next;
    });
  };

  // {subsec} needs the files' own EXIF, read once per photo on demand. Until the
  // harvest lands the plan is provisional: Apply stays off and the duplicate
  // warning is held back so it can't flash on incomplete names.
  const wantsSubsec = templateUsesSubsec(opts.template);
  const [subsecTick, setSubsecTick] = React.useState(0);
  const readingSubsec = wantsSubsec && missingSubsec(targets).length > 0;
  const showReadingSubsec = ui.useDelayedFlag(readingSubsec);
  React.useEffect(() => {
    if (!wantsSubsec) return;
    const missing = missingSubsec(targets);
    if (!missing.length) return;
    let live = true;
    void harvestSubsec(missing).then(() => {
      if (live) setSubsecTick((tick) => tick + 1);
    });
    return () => { live = false; };
  }, [wantsSubsec, targets]);

  const plan = React.useMemo(
    () => planRename(targets, opts, subsecMap()),
    [targets, opts, subsecTick],
  );
  const active = plan.items.filter((it) => !it.skip && !it.unchanged);
  const skipped = plan.items.filter((it) => it.skip);
  const subsecCandidates = targets.filter((p) => !p.copyOf);
  const lackingSubsec = wantsSubsec && !readingSubsec
    ? subsecCandidates.filter((p) => !subsecOf(p, subsecMap())).length
    : 0;
  const canApply =
    targets.length > 0 && active.length > 0 && plan.duplicates.length === 0 &&
    !applying && !readingSubsec;

  const insertToken = (token: string) => set({ template: opts.template + token });

  // Electron blocks window.prompt(), so the name comes from an inline field.
  const savePreset = () => {
    const name = presetName.trim();
    if (!name) return;
    const next = [...userPresets.filter((p) => p.name !== name), { name, opts }];
    setUserPresets(next);
    api.settings.set(PRESETS_KEY, next);
  };

  const deletePreset = () => {
    const name = presetName.trim();
    const next = userPresets.filter((p) => p.name !== name);
    setUserPresets(next);
    api.settings.set(PRESETS_KEY, next);
    setPresetName("");
  };

  const applyPreset = (name: string) => {
    const builtIn = BUILTIN_PRESETS.find((x) => x.name === name);
    const p = builtIn ?? userPresets.find((x) => x.name === name);
    if (p) {
      set({ ...p.opts });
      setPresetName(builtIn ? t(name) : name); // so it can be re-saved / deleted
    }
  };

  const savedMatch = userPresets.some((p) => p.name === presetName.trim());

  const run = async () => {
    setApplying(true);
    const notice = ui.notify({ message: t("Renaming"), progress: 0 });
    try {
      const outcome = await applyRename(plan, (p) => notice.update({ progress: p.total ? p.done / p.total : 0 }));
      const counts = {
        renamed: outcome.renamed,
        skipped: outcome.skipped.length,
        failed: outcome.failed.length,
        reasons: outcome.failed.slice(0, 2).map((f) => f.reason).join("; "),
      };
      const renamed = outcome.failed.length
        ? outcome.skipped.length
          ? t("Renamed {renamed}, skipped {skipped}, failed {failed}: {reasons}", counts)
          : t("Renamed {renamed}, failed {failed}: {reasons}", counts)
        : outcome.skipped.length
          ? t("Renamed {renamed}, skipped {skipped}.", counts)
          : t("Renamed {renamed}.", counts);
      const stranded = outcome.sidecars.length
        ? t("{count} .xmp sidecars kept the old name: {reasons}.", {
            count: outcome.sidecars.length,
            reasons: outcome.sidecars.slice(0, 2).map((f) => f.reason).join("; "),
          })
        : null;
      notice.update({
        progress: null,
        tone: outcome.failed.length || outcome.sidecars.length ? "warning" : "success",
        message: stranded ? `${renamed} ${stranded}` : renamed,
      });
    } catch (e) {
      notice.update({ progress: null, tone: "error", message: e instanceof Error ? e.message : String(e) });
    } finally {
      setApplying(false);
    }
  };

  return (
    <Stack gap={12}>
      <Section title={t("Template")}>
        <Stack gap={8}>
          <TextInput
            value={opts.template}
            onChange={(v) => set({ template: v })}
            title={t("Click a token below to add it. Anything else is kept as typed.")}
            placeholder="{name}_{seq}"
          />
          {api.naming.tokens.map((g) => (
            <Field key={g.group} label={g.group}>
              <Row gap={4} wrap>
                {g.tokens.map((token) => (
                  <Button
                    key={token.insert}
                    size="sm"
                    variant="secondary"
                    onClick={() => insertToken(token.insert)}
                    title={t("{label} — e.g. {sample}", { label: token.label, sample: token.sample })}
                  >
                    {token.insert}
                  </Button>
                ))}
              </Row>
            </Field>
          ))}
        </Stack>
      </Section>

      <Section title={t("Numbering")}>
        <Row gap={10} wrap>
          <Field label={t("Start")}>
            <NumberInput value={opts.seqStart} onChange={(v) => set({ seqStart: Math.max(0, Math.trunc(v)) })} min={0} step={1} width="64px" />
          </Field>
          <Field label={t("Step")}>
            <NumberInput value={opts.seqStep} onChange={(v) => set({ seqStep: seqStepOf(v) })} min={1} step={1} width="64px" />
          </Field>
          <Field label={t("Digits")}>
            <NumberInput value={opts.seqPad} onChange={(v) => set({ seqPad: Math.min(8, Math.max(1, Math.trunc(v))) })} min={1} max={8} step={1} width="64px" />
          </Field>
          <Field label={t("Case")}>
            <SegmentedControl
              value={opts.caseMode}
              onChange={(v) => set({ caseMode: v as CaseMode })}
              options={[
                { value: "asis", label: "Aa", title: t("Keep case") },
                { value: "lower", label: "aa", title: t("Lowercase") },
                { value: "upper", label: "AA", title: t("Uppercase") },
              ]}
            />
          </Field>
        </Row>
      </Section>

      <Section title={t("Presets")}>
        <Stack gap={6}>
          <Select
            value=""
            onChange={applyPreset}
            placeholder={t("Load a preset…")}
            groups={[
              { title: t("Built-in"), items: BUILTIN_PRESETS.map((p) => ({ value: p.name, label: t(p.name) })) },
              ...(userPresets.length ? [{ title: t("Saved"), items: userPresets.map((p) => ({ value: p.name, label: p.name })) }] : []),
            ]}
          />
          <Row gap={6}>
            <div style={{ flex: 1 }}>
              <TextInput value={presetName} onChange={setPresetName} placeholder={t("Save current as…")} />
            </div>
            <Button size="sm" onClick={savePreset} disabled={!presetName.trim()}>
              {savedMatch ? t("Update") : t("Save")}
            </Button>
            {savedMatch && (
              <Button size="sm" variant="danger" onClick={deletePreset}>{t("Delete")}</Button>
            )}
          </Row>
        </Stack>
      </Section>

      <Section title={t("Preview ({count} to rename)", { count: active.length })}>
        <Stack gap={8}>
          {targets.length === 0 && <Text tone="muted">{t("Select one or more photos in the grid.")}</Text>}

          {plan.unknownTokens.length > 0 && (
            <Callout tone="warning">
              {t("Unknown tokens: {tokens} — resolved to nothing.", {
                count: plan.unknownTokens.length,
                tokens: plan.unknownTokens.map((token) => `{${token}}`).join(", "),
              })}
            </Callout>
          )}
          {showReadingSubsec && <Text tone="muted"><LoadingDots label={t("Reading subsecond timestamps")} /></Text>}
          {lackingSubsec > 0 && (
            <Text tone="muted">
              {lackingSubsec === subsecCandidates.length
                ? t("None of the selected files have a subsecond capture time — {subsec} resolves to nothing.")
                : t("{count} of {total} selected files have no subsecond capture time — {subsec} resolves to nothing for those files.", {
                    count: lackingSubsec,
                    total: subsecCandidates.length,
                  })}
            </Text>
          )}
          {plan.duplicates.length > 0 && !readingSubsec && (
            <Callout tone="error">
              {t("Template produces duplicate names (add {seq} or {letter}): {names}", {
                names: plan.duplicates.slice(0, 3).join(", ") + (plan.duplicates.length > 3 ? "…" : ""),
              })}
            </Callout>
          )}
          {plan.needsTempPass && active.length > 0 && (
            <Callout tone="info">{t("Names overlap the current set — a safe two-pass rename will be used.")}</Callout>
          )}

          {/* The new name is what needs checking, so it is never squeezed
              beside the old one: the old name asks only for 3em and takes what
              the new name leaves. A new name too wide for that (or every new
              name, when stacked) moves under the old one, and the arrow stays
              with the old name so the new one has the row's whole width. It
              wraps there at its spaces where it has them. Each text is a flex
              or grid item, so its lines take its own size rather than the
              panel's base size. */}
          {active.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", rowGap: 4 }}>
              {active.slice(0, PREVIEW_LIMIT).map((it) => (
                <div key={it.id} style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", columnGap: 6 }}>
                  <div style={{ display: "flex", flex: "1 0 calc(4em + 6px)", minWidth: 0, maxWidth: "max-content", alignItems: "baseline", columnGap: 6 }}>
                    <div style={{ display: "flex", flex: "0 1 auto", minWidth: 0, overflow: "hidden" }}>
                      <Text tone="muted" truncate title={it.oldName}>{it.oldName}</Text>
                    </div>
                    <div style={{ display: "flex", flex: "none" }}>
                      <Text tone="muted">→</Text>
                    </div>
                  </div>
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "minmax(0, 1fr)",
                      flex: "0 1 auto",
                      ...(layout === "stacked" ? { flexBasis: "100%" } : {}),
                      minWidth: 0,
                      overflowWrap: "break-word",
                    }}
                  >
                    <Text>{it.newName}</Text>
                  </div>
                </div>
              ))}
              {active.length > PREVIEW_LIMIT && <Text tone="muted">{t("…and {count} more", { count: active.length - PREVIEW_LIMIT })}</Text>}
            </div>
          )}

          {skipped.length > 0 && (
            <Text tone="muted">
              {t("{count} skipped: {files}", {
                count: skipped.length,
                files: skipped.slice(0, 3).map((s) => `${s.oldName} (${s.skip})`).join("; ") + (skipped.length > 3 ? "…" : ""),
              })}
            </Text>
          )}
        </Stack>
      </Section>

      <Button variant="primary" full disabled={!canApply} onClick={run}>
        {applying ? t("Renaming…") : active.length === 0 ? t("Rename files") : t("Rename {count} files", { count: active.length })}
      </Button>
    </Stack>
  );
}
