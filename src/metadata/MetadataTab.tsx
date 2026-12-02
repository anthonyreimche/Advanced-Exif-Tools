// The Metadata tab: a batch-capable editor for the high-value writable fields
// (creator, copyright, caption, keywords, capture time, GPS) and the IPTC Core
// fields, with metadata templates, over a full-tag EXIF inspector for the
// active photo.

import { React, api, ui } from "../rt";
import {
  type EditableMeta, type DateOp, toExifDate, dateInputError, currentMeta, rangeErrors,
  LATITUDE, LONGITUDE, SHIFT_HOURS, SHIFT_MINUTES,
} from "./model";
import { applyMetadata, readIptc } from "./apply";
import { readAllTags, type DumpEntry } from "./exif-read";
import { IPTC_FIELDS, IPTC_GROUPS, COPYRIGHT_STATUS_OPTIONS, type IptcGroup, type IptcFieldDef } from "./iptc";
import {
  type FormKey, type FormValues, type FormTouched, type MetadataTemplate,
  emptyForm, formToEdits, templateFromForm, applyTemplate, upsertTemplate, removeTemplate,
} from "./form";

type DateMode = "none" | "set" | "shift";
type ShiftDirection = "earlier" | "later";
type LatHemisphere = "N" | "S";
type LonHemisphere = "E" | "W";

const TEMPLATES_KEY = "metadata.templates";

/** Whether a measured segmented control sits on one row: nothing overflows it
 *  and it is no taller than a one-option control. */
export function segmentsFit(
  control: Pick<Element, "scrollWidth" | "clientWidth" | "clientHeight">,
  oneRow: Pick<Element, "clientHeight">,
): boolean {
  return control.scrollWidth <= control.clientWidth + 1 && control.clientHeight <= oneRow.clientHeight + 1;
}

const ignoreChange = () => undefined;

const READ_LIMIT = 1 << 20; // EXIF/IFD0 sit near the file start

const TOKENS_TIP = "Text fields take the rename tokens, filled in for each photo: {date}, {yyyy}, {mon}, {day}, {name}, {seq}, {folder}, {make}, {model}, {lens}…";

export function MetadataTab(): React.ReactElement {
  const { Button, TextInput, TextArea, NumberInput, SegmentedControl, Select, Section, Field, Row, Stack, LoadingDots, Toggle, Text, Callout } = ui;
  const targets = api.catalog.useTargetPhotos();
  const single = targets.length === 1;
  const firstId = targets[0]?.id;

  // ── editor state ──
  const [values, setValues] = React.useState<FormValues>(emptyForm);
  const [touched, setTouched] = React.useState<FormTouched>({});
  const touchedRef = React.useRef(touched);
  touchedRef.current = touched;
  const [group, setGroup] = React.useState<IptcGroup>("content");
  const [iptcErr, setIptcErr] = React.useState<string | null>(null);
  const [dateMode, setDateMode] = React.useState<DateMode>("none");
  const [dateSet, setDateSet] = React.useState("");
  // The kit's NumberInput drops a lone "-", so a sign can't be typed: amounts
  // and coordinates are magnitudes, and the direction or hemisphere is picked.
  const [shiftDir, setShiftDir] = React.useState<ShiftDirection>("later");
  const [shiftH, setShiftH] = React.useState(0);
  const [shiftM, setShiftM] = React.useState(0);
  const [gpsOn, setGpsOn] = React.useState(false);
  const [lat, setLat] = React.useState(0);
  const [latHemi, setLatHemi] = React.useState<LatHemisphere>("N");
  const [lon, setLon] = React.useState(0);
  const [lonHemi, setLonHemi] = React.useState<LonHemisphere>("E");
  const setCoordinates = (la: number, lo: number) => {
    setLat(Math.abs(la));
    setLatHemi(la < 0 ? "S" : "N");
    setLon(Math.abs(lo));
    setLonHemi(lo < 0 ? "W" : "E");
  };

  const [templates, setTemplates] = React.useState<MetadataTemplate[]>(() =>
    api.settings.get<MetadataTemplate[]>(TEMPLATES_KEY, []),
  );
  const [templateName, setTemplateName] = React.useState("");

  const [applying, setApplying] = React.useState(false);

  const setField = (k: FormKey, v: string) => {
    setValues((prev) => ({ ...prev, [k]: v }));
    setTouched((t) => (t[k] ? t : { ...t, [k]: true }));
  };

  // Prefill from the single active photo; clear for a multi-selection so a batch
  // edit only writes fields the user deliberately fills in. IPTC fields arrive
  // from the sidecar a moment later and never overwrite what was typed since.
  React.useEffect(() => {
    let cancelled = false;
    setTouched({});
    setIptcErr(null);
    setDateMode("none");
    setShiftDir("later");
    setShiftH(0);
    setShiftM(0);
    setGpsOn(false);
    const p = targets[0];
    if (single && p) {
      const m = currentMeta(p);
      setValues({
        ...emptyForm(),
        artist: m.artist ?? "",
        copyright: m.copyright ?? "",
        description: m.description ?? "",
        keywords: (m.keywords ?? []).join(", "),
      });
      setDateSet(p.exif.dateTimeOriginal ?? "");
      setCoordinates(m.gpsLat ?? 0, m.gpsLon ?? 0);
      readIptc(p).then(
        (iptc) => {
          if (cancelled) return;
          setValues((prev) => {
            const next = { ...prev };
            for (const f of IPTC_FIELDS) {
              if (!touchedRef.current[f.key]) next[f.key] = iptc[f.key] ?? "";
            }
            return next;
          });
        },
        (e: unknown) => {
          if (!cancelled) setIptcErr(e instanceof Error ? e.message : String(e));
        },
      );
    } else {
      setValues(emptyForm());
      setDateSet("");
      setCoordinates(0, 0);
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstId, targets.length]);

  // ── inspector state ──
  const [dump, setDump] = React.useState<DumpEntry[] | null>(null);
  const [dumpErr, setDumpErr] = React.useState<string | null>(null);
  // Bumped after Apply, which can rewrite the inspected file in place.
  const [dumpRev, setDumpRev] = React.useState(0);
  React.useEffect(() => {
    let cancelled = false;
    setDump(null);
    setDumpErr(null);
    const p = targets[0];
    if (!p?.fileHandle) return;
    (async () => {
      try {
        const file = await p.fileHandle!.getFile();
        const buf = new Uint8Array(await file.slice(0, READ_LIMIT).arrayBuffer());
        const rows = readAllTags(buf);
        if (!cancelled) setDump(rows);
      } catch (e) {
        if (!cancelled) setDumpErr(e instanceof Error ? e.message : "Could not read metadata");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [firstId, dumpRev]);
  const reading = targets.length > 0 && !dumpErr && dump === null;
  const showReading = ui.useDelayedFlag(reading);

  // ── templates ──
  const storeTemplates = (next: MetadataTemplate[]) => {
    setTemplates(next);
    api.settings.set(TEMPLATES_KEY, next);
  };
  const savedTemplate = templates.find((t) => t.name.toLowerCase() === templateName.trim().toLowerCase());
  const saveTemplate = () => {
    const tpl = templateFromForm(templateName, values, touched);
    if (tpl.name) storeTemplates(upsertTemplate(templates, tpl));
  };
  const deleteTemplate = () => {
    storeTemplates(removeTemplate(templates, templateName.trim()));
    setTemplateName("");
  };
  const loadTemplate = (name: string) => {
    const tpl = templates.find((t) => t.name === name);
    if (!tpl) return;
    const next = applyTemplate(values, touched, tpl);
    setValues(next.values);
    setTouched(next.touched);
    setTemplateName(name);
  };

  const buildEdits = (): EditableMeta => {
    const edits = formToEdits(values, touched);
    if (gpsOn) {
      edits.gpsLat = latHemi === "S" ? -Math.abs(lat) : Math.abs(lat);
      edits.gpsLon = lonHemi === "W" ? -Math.abs(lon) : Math.abs(lon);
    }
    return edits;
  };

  const buildDateOp = (): DateOp => {
    if (dateMode === "set") {
      const v = toExifDate(dateSet);
      return v ? { kind: "set", value: v } : { kind: "none" };
    }
    if (dateMode === "shift") {
      const seconds = (Math.abs(shiftH) * 60 + Math.abs(shiftM)) * 60;
      if (!seconds) return { kind: "none" };
      return { kind: "shift", seconds: shiftDir === "earlier" ? -seconds : seconds };
    }
    return { kind: "none" };
  };

  const edits = buildEdits();
  const dateOp = buildDateOp();
  const nothing = Object.keys(edits).length === 0 && dateOp.kind === "none";
  const dateError = dateMode === "set" ? dateInputError(dateSet) : null;
  const shiftErrors = dateMode === "shift" ? rangeErrors([[SHIFT_HOURS, shiftH], [SHIFT_MINUTES, shiftM]]) : [];
  const gpsErrors = gpsOn ? rangeErrors([[LATITUDE, lat], [LONGITUDE, lon]]) : [];
  const canApply = targets.length > 0 && !nothing && !dateError && !shiftErrors.length && !gpsErrors.length && !applying;

  const run = async () => {
    setApplying(true);
    const notice = ui.notify({ message: "Writing metadata", progress: 0 });
    try {
      const results = await applyMetadata(targets, buildEdits(), buildDateOp(), (p) =>
        notice.update({ progress: p.total ? p.done / p.total : 0 }),
      );
      const inPlace = results.filter((r) => r.ok && r.mode === "in-place").length;
      const sidecar = results.filter((r) => r.ok && r.mode === "sidecar").length;
      const unchanged = results.filter((r) => r.ok && r.mode === "unchanged");
      const failed = results.filter((r) => !r.ok);
      const fellBack = results.some((r) => r.mode === "sidecar" && r.reason?.startsWith("In-place"));
      const written = [inPlace ? `${inPlace} in place` : "", sidecar ? `${sidecar} to sidecar` : ""].filter(Boolean);
      notice.update({
        progress: null,
        tone: failed.length || !written.length ? "warning" : "success",
        message:
          (written.length ? `Wrote ${written.join(", ")}` : "Wrote nothing") +
          (failed.length ? `, ${failed.length} failed: ${failed.slice(0, 2).map((f) => f.reason).join("; ")}` : ".") +
          (unchanged.length ? ` ${unchanged.length} unchanged: ${[...new Set(unchanged.map((u) => u.reason))].join("; ")}.` : "") +
          (fellBack ? " Some files couldn't be edited in place and got an .xmp sidecar." : ""),
      });
    } catch (e) {
      notice.update({ progress: null, tone: "error", message: e instanceof Error ? e.message : String(e) });
    } finally {
      setApplying(false);
      setDumpRev((r) => r + 1);
    }
  };

  const keep = single ? "" : "(leave unchanged)";

  const iptcTip = `Kept in the .xmp sidecar for every format; the original file is never changed for these. ${TOKENS_TIP}`;
  const iptcInput = (f: IptcFieldDef) => {
    if (f.form === "marked") {
      const options = keep && !touched[f.key]
        ? COPYRIGHT_STATUS_OPTIONS.map((o) => (o.value ? o : { ...o, label: keep }))
        : COPYRIGHT_STATUS_OPTIONS;
      return <Select value={values[f.key]} onChange={(v) => setField(f.key, v)} options={options} title={iptcTip} />;
    }
    return f.multiline ? (
      <TextArea value={values[f.key]} onChange={(v) => setField(f.key, v)} rows={2} placeholder={keep} title={iptcTip} />
    ) : (
      <TextInput value={values[f.key]} onChange={(v) => setField(f.key, v)} placeholder={keep} title={iptcTip} />
    );
  };
  const groupTouched = (g: IptcGroup) => IPTC_FIELDS.some((f) => f.group === g && touched[f.key]);

  // Four groups don't fit a narrow rail, so a hidden copy of the segmented
  // control is measured at the rail's width and a Select stands in when the
  // copy overflows or wraps. The edited marker hangs outside the label so it
  // never changes the fit.
  const groupMeasure = React.useRef<HTMLDivElement>(null);
  const groupOneRow = React.useRef<HTMLDivElement>(null);
  const [groupFits, setGroupFits] = React.useState(true);
  React.useLayoutEffect(() => {
    const measure = () => {
      const control = groupMeasure.current?.firstElementChild;
      const oneRow = groupOneRow.current?.firstElementChild;
      if (control && oneRow) setGroupFits(segmentsFit(control, oneRow));
    };
    measure();
    const box = groupMeasure.current?.parentElement;
    const control = groupMeasure.current?.firstElementChild;
    if (!box || !control) return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    observer.observe(control);
    return () => observer.disconnect();
  }, []);
  const groupOptions = IPTC_GROUPS.map((g) => ({
    value: g.value,
    title: groupTouched(g.value) ? `${g.label} has edited fields` : undefined,
    label: groupTouched(g.value) ? (
      <span style={{ position: "relative" }}>
        {g.label}
        <span aria-hidden={true} style={{ position: "absolute", left: "100%", whiteSpace: "nowrap" }}>{"\u2009•"}</span>
      </span>
    ) : g.label,
  }));

  return (
    <Stack gap={12}>
      <Section title={targets.length > 1 ? `Edit metadata (${targets.length} photos)` : "Edit metadata"}>
        <Stack gap={8}>
          {targets.length === 0 && <Text tone="muted">Select one or more photos in the grid.</Text>}

          <Field label="Creator">
            <TextInput value={values.artist} onChange={(v) => setField("artist", v)} placeholder={keep} title={TOKENS_TIP} />
          </Field>
          <Field label="Copyright">
            <TextInput value={values.copyright} onChange={(v) => setField("copyright", v)} placeholder={keep} title={TOKENS_TIP} />
          </Field>
          <Field label="Caption / description">
            <TextArea value={values.description} onChange={(v) => setField("description", v)} rows={2} placeholder={keep} title={TOKENS_TIP} />
          </Field>
          <Field label="Keywords">
            <TextArea
              value={values.keywords}
              onChange={(v) => setField("keywords", v)}
              rows={2}
              placeholder={single ? "sunset, coast" : keep}
              title="Comma-separated. Kept in the catalogue and .xmp sidecars, not written into JPEG or TIFF files."
            />
          </Field>

          <Field label="IPTC">
            <Stack gap={8}>
              <div style={{ position: "relative" }}>
                {groupFits ? (
                  <SegmentedControl value={group} onChange={(v) => setGroup(v as IptcGroup)} options={groupOptions} />
                ) : (
                  <Select
                    value={group}
                    onChange={(v) => setGroup(v as IptcGroup)}
                    options={IPTC_GROUPS.map((g) => ({ value: g.value, label: groupTouched(g.value) ? `${g.label} •` : g.label }))}
                  />
                )}
                <div aria-hidden={true} style={{ position: "absolute", inset: 0, overflow: "hidden", visibility: "hidden", pointerEvents: "none" }}>
                  <div ref={groupMeasure}>
                    <SegmentedControl value={group} onChange={ignoreChange} options={IPTC_GROUPS.map((g) => ({ value: g.value, label: g.label }))} />
                  </div>
                  <div ref={groupOneRow}>
                    <SegmentedControl value={group} onChange={ignoreChange} options={[{ value: group, label: IPTC_GROUPS[0].label }]} />
                  </div>
                </div>
              </div>
              {IPTC_FIELDS.filter((f) => f.group === group).map((f) => (
                <Field key={f.key} label={f.label}>{iptcInput(f)}</Field>
              ))}
              {iptcErr && <Callout tone="warning">{iptcErr}</Callout>}
            </Stack>
          </Field>

          <Field label="Capture time">
            <Stack gap={6}>
              <SegmentedControl
                value={dateMode}
                onChange={(v) => setDateMode(v as DateMode)}
                options={[
                  { value: "none", label: "Leave" },
                  { value: "set", label: "Set" },
                  { value: "shift", label: "Shift" },
                ]}
              />
              {dateMode === "set" && (
                <TextInput value={dateSet} onChange={setDateSet} placeholder="YYYY:MM:DD HH:MM:SS" />
              )}
              {dateError && <Callout tone="error">{dateError}</Callout>}
              {dateMode === "shift" && (
                <SegmentedControl
                  value={shiftDir}
                  onChange={(v) => setShiftDir(v as ShiftDirection)}
                  options={[
                    { value: "earlier", label: "Earlier", title: "Move each photo's time back, for a camera clock that runs fast" },
                    { value: "later", label: "Later", title: "Move each photo's time forward, for a camera clock that runs slow" },
                  ]}
                />
              )}
              {dateMode === "shift" && (
                <Row gap={10} wrap>
                  <Field label={SHIFT_HOURS.label}><NumberInput value={shiftH} onChange={setShiftH} min={SHIFT_HOURS.min} max={SHIFT_HOURS.max} step={1} width="64px" /></Field>
                  <Field label={SHIFT_MINUTES.label}><NumberInput value={shiftM} onChange={setShiftM} min={SHIFT_MINUTES.min} max={SHIFT_MINUTES.max} step={1} width="64px" /></Field>
                </Row>
              )}
              {shiftErrors.map((e) => <Callout key={e} tone="error">{e}</Callout>)}
            </Stack>
          </Field>

          <Field label="GPS">
            <Stack gap={6}>
              <Toggle checked={gpsOn} onChange={setGpsOn} label="Set coordinates" />
              {gpsOn && (
                <Row gap={10} wrap>
                  <Field label={LATITUDE.label}>
                    <Row gap={6}>
                      <NumberInput value={lat} onChange={setLat} min={LATITUDE.min} max={LATITUDE.max} step={0.0001} width="100px" />
                      <SegmentedControl
                        size="sm"
                        value={latHemi}
                        onChange={(v) => setLatHemi(v as LatHemisphere)}
                        options={[{ value: "N", label: "N", title: "North" }, { value: "S", label: "S", title: "South" }]}
                      />
                    </Row>
                  </Field>
                  <Field label={LONGITUDE.label}>
                    <Row gap={6}>
                      <NumberInput value={lon} onChange={setLon} min={LONGITUDE.min} max={LONGITUDE.max} step={0.0001} width="100px" />
                      <SegmentedControl
                        size="sm"
                        value={lonHemi}
                        onChange={(v) => setLonHemi(v as LonHemisphere)}
                        options={[{ value: "E", label: "E", title: "East" }, { value: "W", label: "W", title: "West" }]}
                      />
                    </Row>
                  </Field>
                </Row>
              )}
              {gpsErrors.map((e) => <Callout key={e} tone="error">{e}</Callout>)}
            </Stack>
          </Field>

          <Button variant="primary" full disabled={!canApply} onClick={run} title={targets.length > 1 ? "Only the fields you change are written. Empty a field to clear it." : undefined}>
            {applying ? "Writing…" : `Apply to ${targets.length || ""} photo${targets.length === 1 ? "" : "s"}`}
          </Button>
        </Stack>
      </Section>

      <Section title="Templates">
        <Stack gap={6}>
          <Select
            value=""
            onChange={loadTemplate}
            placeholder={templates.length ? "Fill in from a template…" : "No templates yet"}
            disabled={templates.length === 0}
            options={templates.map((t) => ({ value: t.name, label: t.name }))}
            title="A template fills in its fields; Apply writes them. Tokens such as {date} stay tokens until then."
          />
          <Row gap={6}>
            <div style={{ flex: 1 }}>
              <TextInput
                value={templateName}
                onChange={setTemplateName}
                placeholder="Template name"
                title="Save keeps the fields you filled in or changed under this name."
              />
            </div>
            <Button size="sm" onClick={saveTemplate} disabled={!templateName.trim()}>
              {savedTemplate ? "Update" : "Save"}
            </Button>
            {savedTemplate && (
              <Button size="sm" variant="danger" onClick={deleteTemplate}>Delete</Button>
            )}
          </Row>
        </Stack>
      </Section>

      <Section title={single ? "Inspector" : "Inspector (first selected)"}>
        {targets.length === 0 && <Text tone="muted">Nothing selected.</Text>}
        {targets.length > 0 && dumpErr && <Callout tone="warning">{dumpErr}</Callout>}
        {showReading && <Text tone="muted"><LoadingDots label="Reading" /></Text>}
        {dump !== null && dump.length === 0 && <Text tone="muted">No EXIF metadata found in this file.</Text>}
        {dump !== null && dump.length > 0 && <TagDump rows={dump} />}
      </Section>
    </Stack>
  );
}

/** A tag name's words, split where its capitals start one, so a long name can
 *  wrap between words: an acronym and trailing digits stay with their word. */
export function nameWords(name: string): string[] {
  return name.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/);
}

function tagTip(e: DumpEntry): string {
  const id = `0x${e.tag.toString(16).padStart(4, "0")}`;
  return e.name.endsWith(id) ? e.name : `${e.name} (${id})`;
}

export function TagDump({ rows }: { rows: DumpEntry[] }): React.ReactElement {
  const { tokens, Text } = ui;
  const groups = React.useMemo(() => {
    const byIfd = new Map<string, DumpEntry[]>();
    for (const r of rows) {
      const arr = byIfd.get(r.ifd) ?? [];
      arr.push(r);
      byIfd.set(r.ifd, arr);
    }
    return [...byIfd.entries()];
  }, [rows]);

  return (
    <div style={{ maxHeight: 260, overflow: "auto", border: `1px solid ${tokens.borderSubtle}`, borderRadius: 6 }}>
      {groups.map(([ifd, entries]) => (
        <div key={ifd}>
          {/* Opaque even where the theme's surfaces are translucent (Glass), so
              rows scrolled under the header don't show through it. The
              tracking sits on the text so 0.1em resolves at the heading's size. */}
          <div style={{ position: "sticky", top: 0, display: "flex", background: `rgb(from ${tokens.surface2} r g b / 1)`, padding: "3px 8px", borderBottom: `1px solid ${tokens.borderSubtle}` }}>
            <Text size="xs" tone="secondary">
              <span style={{ textTransform: tokens.headingCase, letterSpacing: tokens.headingTracking }}>{ifd}</span>
            </Text>
          </div>
          {/* A row per tag, as in the Info panel: the value sits at the row's
              end and drops under its name when both don't fit, so a long name
              only ever affects its own row. A name wider than the rail wraps
              between its words. Each text is a flex item, so its line box is
              its own size rather than the panel's base size. */}
          {entries.map((e) => (
            <div
              key={`${ifd}-${e.tag}`}
              style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", columnGap: 8, padding: "2px 8px", borderBottom: `1px solid ${tokens.borderSubtle}`, overflowWrap: "anywhere" }}
            >
              <Text tone="muted" title={tagTip(e)}>
                {nameWords(e.name).flatMap((w, i) => (i ? [<wbr key={i} />, w] : [w]))}
              </Text>
              <div style={{ display: "flex", justifyContent: "flex-end", minWidth: 0, marginLeft: "auto", textAlign: "right", overflowWrap: "anywhere" }}>
                <Text tone="secondary" title={e.detail}>{e.value}</Text>
              </div>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
