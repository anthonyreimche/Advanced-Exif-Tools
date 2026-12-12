// The editable metadata model — the fields the editor exposes, plus the helpers
// that convert between the app's display forms and the EXIF/XMP wire forms.

import type { CatalogPhoto } from "../safelight";
import { expandTokens } from "../rename/engine";
import type { IptcValues } from "./iptc";
import { english, type Translate } from "../text";

/** Descriptive / rights / authorship fields. A present key means "write this";
 *  an empty string means "clear the tag". Absent keys are left untouched, so a
 *  batch edit only changes what the user actually filled in. */
export interface EditableMeta {
  artist?: string;
  copyright?: string;
  description?: string;
  keywords?: string[];
  /** Decimal degrees; write both or neither. */
  gpsLat?: number;
  gpsLon?: number;
  /** IPTC Core fields kept in the XMP sidecar (see iptc.ts). */
  iptc?: IptcValues;
}

/** `edits` for one photo of a batch: {tokens} in its text fields resolved for
 *  `photo` at position `index`, and the result trimmed. EXIF readers trim text
 *  tags, so an edge space would make the file, its read-back check and the
 *  catalogue disagree; a token resolving to nothing at either end leaves one.
 *  Keywords and copyright status stay literal. */
export function expandEdits(edits: EditableMeta, photo: CatalogPhoto, index: number): EditableMeta {
  const resolve = (s: string) => expandTokens(s, photo, index).trim();
  const expand = (s: string | undefined) => (s === undefined ? undefined : resolve(s));
  const out: EditableMeta = { ...edits };
  if (edits.artist !== undefined) out.artist = expand(edits.artist);
  if (edits.copyright !== undefined) out.copyright = expand(edits.copyright);
  if (edits.description !== undefined) out.description = expand(edits.description);
  if (edits.iptc) {
    const iptc: IptcValues = {};
    for (const [key, value] of Object.entries(edits.iptc) as [keyof IptcValues, string][]) {
      iptc[key] = key === "copyrightStatus" ? value : resolve(value);
    }
    out.iptc = iptc;
  }
  return out;
}

/** How to change the capture time. "set" writes one absolute time to all;
 *  "shift" moves each photo's own time by a signed number of seconds (fixing a
 *  camera clock / timezone across a batch). */
export type DateOp =
  | { kind: "none" }
  | { kind: "set"; value: string } // "YYYY:MM:DD HH:MM:SS"
  | { kind: "shift"; seconds: number };

const pad2 = (n: number) => (n < 10 ? "0" + n : String(n));

/** Format a Date as EXIF "YYYY:MM:DD HH:MM:SS" in local time. */
export function formatExifDate(d: Date): string {
  return (
    `${d.getFullYear()}:${pad2(d.getMonth() + 1)}:${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
  );
}

const DATE_INPUT = /^(\d{4})\D(\d{1,2})\D(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/;

/** Why a typed capture time can't be written, or null when it can (or is blank). */
export function dateInputError(s: string): string | null {
  if (s.trim() === "" || toExifDate(s) !== null) return null;
  return DATE_INPUT.test(s.trim())
    ? "That date or time doesn't exist. Check the month, day, hours, minutes and seconds."
    : "Use the form YYYY:MM:DD HH:MM:SS.";
}

/** A typed capture time in the EXIF, ISO or datetime-local form, as EXIF
 *  "YYYY:MM:DD HH:MM:SS"; null unless every part is a real calendar value.
 *  Checked in UTC, where no wall-clock time is skipped by a daylight-saving
 *  change: `new Date` alone rolls month 13 or 30 February into a later date. */
export function toExifDate(s: string): string | null {
  const m = s.trim().match(DATE_INPUT);
  if (!m) return null;
  const [y, mo, d, h, mi, se] = [+m[1], +m[2], +m[3], +m[4], +m[5], m[6] ? +m[6] : 0];
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, se));
  const exact =
    dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d &&
    dt.getUTCHours() === h && dt.getUTCMinutes() === mi && dt.getUTCSeconds() === se;
  return exact ? `${y}:${pad2(mo)}:${pad2(d)} ${pad2(h)}:${pad2(mi)}:${pad2(se)}` : null;
}

/** Parse EXIF "YYYY:MM:DD HH:MM:SS" to a Date, or null. */
export function parseExifDate(s: string | undefined): Date | null {
  if (!s) return null;
  const m = s.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const [, y, mo, d, h, mi, se] = m;
  const dt = new Date(+y, +mo - 1, +d, +h, +mi, +se);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

/** Resolve the DateOp to a concrete "YYYY:MM:DD HH:MM:SS" for one photo, or
 *  null when there's nothing to write (no-op, or a shift with no base time). */
export function resolveDate(op: DateOp, photo: CatalogPhoto): string | null {
  if (op.kind === "none") return null;
  if (op.kind === "set") return op.value || null;
  const base = parseExifDate(photo.exif.dateTimeOriginal);
  if (!base) return null;
  return formatExifDate(new Date(base.getTime() + op.seconds * 1000));
}

/** A number field's allowed range. Core's NumberInput passes a typed value
 *  on whatever its min and max say, so the panel checks it against this. */
export interface NumberRange {
  label: string;
  min: number;
  max: number;
}

export const LATITUDE: NumberRange = { label: "Latitude", min: 0, max: 90 };
export const LONGITUDE: NumberRange = { label: "Longitude", min: 0, max: 180 };
export const SHIFT_HOURS: NumberRange = { label: "Hours", min: 0, max: 72 };
export const SHIFT_MINUTES: NumberRange = { label: "Minutes", min: 0, max: 59 };

/** A message for each value outside its range. */
export function rangeErrors(fields: [NumberRange, number][], t: Translate = english): string[] {
  return fields
    .filter(([r, v]) => !(v >= r.min && v <= r.max))
    .map(([r]) => t("{label} must be between {min} and {max}.", { label: t(r.label), min: r.min, max: r.max }));
}

/** Why `edits` can't be written as coordinates, or null when they can. */
export function coordinateError(edits: EditableMeta): string | null {
  if (edits.gpsLat === undefined && edits.gpsLon === undefined) return null;
  const signed = (r: NumberRange): NumberRange => ({ ...r, min: -r.max });
  return rangeErrors([[signed(LATITUDE), edits.gpsLat ?? NaN], [signed(LONGITUDE), edits.gpsLon ?? NaN]])[0] ?? null;
}

/** Decimal degrees → [deg, min, sec] rationals + hemisphere ref char. */
export function decimalToDms(
  value: number,
  positive: string,
  negative: string,
): { pairs: [number, number][]; ref: string } {
  const ref = value < 0 ? negative : positive;
  // Rounded once, in whole 1/1000" (plenty for photo geotags), so a carry lands
  // in the minutes and degrees instead of leaving 60 seconds.
  const milli = Math.round(Math.abs(value) * 3_600_000);
  return {
    ref,
    pairs: [
      [Math.floor(milli / 3_600_000), 1],
      [Math.floor((milli % 3_600_000) / 60_000), 1],
      [milli % 60_000, 1000],
    ],
  };
}

/** Current editable values for a photo, for prefill in the single-photo case. */
export function currentMeta(photo: CatalogPhoto): EditableMeta {
  const e = photo.exif;
  const meta: EditableMeta = {
    artist: e.artist ?? "",
    copyright: e.copyright ?? "",
    description: e.imageDescription ?? "",
    keywords: photo.keywords ?? [],
  };
  if (e.gpsLatitude != null) meta.gpsLat = e.gpsLatitude;
  if (e.gpsLongitude != null) meta.gpsLon = e.gpsLongitude;
  return meta;
}
