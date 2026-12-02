// XMP sidecar read/write for formats we won't edit in place (RAW, PNG, …). The
// writer upserts only the properties we manage into an existing packet, leaving
// any foreign properties (e.g. a Lightroom sidecar's develop settings) intact;
// with no existing packet it emits a fresh one. The reader pulls our fields back
// so the app shows sidecar edits after a rescan (via the onPhotoImport hook).

import type { EditableMeta } from "./model";
import { IPTC_FIELDS, type IptcValues, type XmpForm } from "./iptc";

const NS: Record<string, string> = {
  dc: "http://purl.org/dc/elements/1.1/",
  exif: "http://ns.adobe.com/exif/1.0/",
  xmp: "http://ns.adobe.com/xap/1.0/",
  photoshop: "http://ns.adobe.com/photoshop/1.0/",
  Iptc4xmpCore: "http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/",
  xmpRights: "http://ns.adobe.com/xap/1.0/rights/",
};

/** Namespaces every fresh packet declares, used or not. */
const BASE_PREFIXES = ["dc", "exif", "xmp"];

const XMPTK = "Advanced EXIF Tools";

// ── sidecar naming ───────────────────────────────────────────────────────────

// Must match the XMP Tools extension's list so both resolve the same file.
const RAW_EXT = /^(nef|cr2|cr3|crw|dng|arw|orf|raf|rw2|pef|srw|3fr|dcr|erf|kdc|mos|raw|nrw)$/i;

/** Adobe/Lightroom sidecar convention, shared with the XMP Tools extension:
 *  DSC.ARW → DSC.xmp; IMG.JPG → IMG_jpg.xmp; extension-less → name.xmp. */
export function sidecarName(imageFilename: string): string {
  const dot = imageFilename.lastIndexOf(".");
  if (dot === -1) return `${imageFilename}.xmp`;
  const base = imageFilename.slice(0, dot);
  const ext = imageFilename.slice(dot + 1).toLowerCase();
  return RAW_EXT.test(ext) ? `${base}.xmp` : `${base}_${ext}.xmp`;
}

/** The pre-1.2 name (full filename + ".xmp"), still read for migration. */
export function legacySidecarName(imageFilename: string): string {
  return `${imageFilename}.xmp`;
}

/** True only for packets this extension created from scratch. darktable uses
 *  the same legacy naming for its sidecars, so migration may delete a legacy
 *  file only when this marker proves it is ours. */
export function isOwnPacket(text: string): boolean {
  return text.includes(`x:xmptk="${XMPTK}"`);
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function unesc(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** EXIF "YYYY:MM:DD HH:MM:SS" → XMP ISO "YYYY-MM-DDTHH:MM:SS". */
function exifDateToIso(s: string): string {
  const m = s.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}:\d{2}:\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}` : s;
}

/** Decimal degrees → XMP "DDD,MM.mmmmH" form. */
function decimalToXmp(value: number, positive: string, negative: string): string {
  const ref = value < 0 ? negative : positive;
  // Rounded once, in 1/10000 minute, so a carry lands in the degrees instead of
  // printing 60 minutes.
  const tenThousandths = Math.round(Math.abs(value) * 600_000);
  const deg = Math.floor(tenThousandths / 600_000);
  const min = (tenThousandths % 600_000) / 10_000;
  return `${deg},${min.toFixed(4)}${ref}`;
}

// ── which fields carry into the packet ───────────────────────────────────────

interface PacketFields {
  meta: EditableMeta;
  /** EXIF-form capture date to mirror into exif:DateTimeOriginal, if any. */
  date?: string;
}

/** Element serializations for each managed property that has a value. A key set
 *  to null means "explicitly clear" (remove the property, write nothing). */
function managedElements(fields: PacketFields): { tag: string; xml: string | null }[] {
  const { meta, date } = fields;
  const out: { tag: string; xml: string | null }[] = [];

  if (meta.artist !== undefined) {
    out.push({
      tag: "dc:creator",
      xml: meta.artist
        ? `<dc:creator><rdf:Seq><rdf:li>${esc(meta.artist)}</rdf:li></rdf:Seq></dc:creator>`
        : null,
    });
  }
  if (meta.copyright !== undefined) {
    out.push({
      tag: "dc:rights",
      xml: meta.copyright
        ? `<dc:rights><rdf:Alt><rdf:li xml:lang="x-default">${esc(meta.copyright)}</rdf:li></rdf:Alt></dc:rights>`
        : null,
    });
  }
  if (meta.description !== undefined) {
    out.push({
      tag: "dc:description",
      xml: meta.description
        ? `<dc:description><rdf:Alt><rdf:li xml:lang="x-default">${esc(meta.description)}</rdf:li></rdf:Alt></dc:description>`
        : null,
    });
  }
  if (meta.keywords !== undefined) {
    out.push({
      tag: "dc:subject",
      xml: meta.keywords.length
        ? `<dc:subject><rdf:Bag>${meta.keywords.map((k) => `<rdf:li>${esc(k)}</rdf:li>`).join("")}</rdf:Bag></dc:subject>`
        : null,
    });
  }
  if (date) {
    out.push({ tag: "exif:DateTimeOriginal", xml: `<exif:DateTimeOriginal>${esc(exifDateToIso(date))}</exif:DateTimeOriginal>` });
  }
  if (meta.gpsLat !== undefined && meta.gpsLon !== undefined) {
    out.push({ tag: "exif:GPSLatitude", xml: `<exif:GPSLatitude>${decimalToXmp(meta.gpsLat, "N", "S")}</exif:GPSLatitude>` });
    out.push({ tag: "exif:GPSLongitude", xml: `<exif:GPSLongitude>${decimalToXmp(meta.gpsLon, "E", "W")}</exif:GPSLongitude>` });
  }
  for (const f of IPTC_FIELDS) {
    const value = meta.iptc?.[f.key];
    if (value === undefined) continue;
    out.push({ tag: f.xmp, xml: value ? iptcElement(f.xmp, f.form, value) : null });
  }
  return out;
}

function iptcElement(tag: string, form: XmpForm, value: string): string {
  if (form === "alt") {
    return `<${tag}><rdf:Alt><rdf:li xml:lang="x-default">${esc(value)}</rdf:li></rdf:Alt></${tag}>`;
  }
  if (form === "marked") return `<${tag}>${value === "public" ? "False" : "True"}</${tag}>`;
  return `<${tag}>${esc(value)}</${tag}>`;
}

/** The known namespace prefixes the serialized elements use. */
function prefixesIn(elements: string[]): string[] {
  const used = new Set<string>();
  for (const el of elements) {
    for (const m of el.matchAll(/<([A-Za-z][\w-]*):/g)) if (NS[m[1]]) used.add(m[1]);
  }
  return [...used];
}

function freshPacket(inner: string, used: string[]): string {
  const prefixes = [...BASE_PREFIXES, ...used.filter((p) => !BASE_PREFIXES.includes(p))];
  return (
    `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>\n` +
    `<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="${XMPTK}">\n` +
    ` <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">\n` +
    `  <rdf:Description rdf:about=""\n` +
    `${prefixes.map((p) => `    xmlns:${p}="${NS[p]}"`).join("\n")}>\n` +
    `   ${inner}\n` +
    `  </rdf:Description>\n` +
    ` </rdf:RDF>\n` +
    `</x:xmpmeta>\n` +
    `<?xpacket end="w"?>`
  );
}

/** Produce updated XMP text carrying `fields`, preserving foreign properties in
 *  an existing packet. */
export function upsertXmp(existing: string | null, fields: PacketFields): string {
  const managed = managedElements(fields);
  const additions = managed.filter((m) => m.xml).map((m) => m.xml!) as string[];

  if (!existing || !/<rdf:Description[\s>]/.test(existing)) {
    return freshPacket(additions.join("\n   "), prefixesIn(additions));
  }

  let text = existing;
  // darktable/exiv2 write attribute-only Descriptions self-closed; expand so
  // the element insertion below has a closing tag to land in.
  text = text.replace(/<rdf:Description\b([^>]*?)\/\s*>/, "<rdf:Description$1></rdf:Description>");
  // Remove any prior copies of the properties we manage (element form; these
  // fields aren't used in attribute form by mainstream writers).
  // The lookaheads keep e.g. photoshop:City from matching photoshop:CityCode.
  // Lightroom writes simple properties as attributes on the Description, so
  // the attribute form goes too.
  for (const m of managed) {
    text = text.replace(new RegExp(`\\s*<${m.tag}(?=[\\s>])[\\s\\S]*?<\\/${m.tag}>`, "g"), "");
    text = text.replace(new RegExp(`\\s*<${m.tag}(?=[\\s/])[^>]*/>`, "g"), "");
    text = text.replace(new RegExp(`\\s+${m.tag}="[^"]*"`, "g"), "");
  }

  // Make sure the namespaces we use are declared on the first Description tag.
  const used = prefixesIn(additions);
  text = text.replace(/<rdf:Description\b([^>]*)>/, (_full, attrs: string) => {
    let a = attrs;
    if (!/xmlns:dc=/.test(a)) a += ` xmlns:dc="${NS.dc}"`;
    for (const p of used) {
      if (!a.includes(`xmlns:${p}=`)) a += ` xmlns:${p}="${NS[p]}"`;
    }
    return `<rdf:Description${a}>`;
  });

  // Insert our fresh elements just before the closing Description tag. The
  // function form keeps "$&"-style user text out of $-pattern expansion.
  const insertion = additions.length ? `   ${additions.join("\n   ")}\n  ` : "";
  return text.replace(/<\/rdf:Description>/, () => `${insertion}</rdf:Description>`);
}

// ── reading ──────────────────────────────────────────────────────────────────

/** A property's value: the first rdf:li of an Alt/Seq/Bag, the element's own
 *  text, or the attribute form. Undefined when absent or empty. */
function readProp(xmp: string, tag: string): string | undefined {
  const block = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xmp);
  if (block) {
    const li = /<rdf:li(?:\s[^>]*)?>([\s\S]*?)<\/rdf:li>/.exec(block[1]);
    const inner = li ? li[1] : block[1].includes("<") ? "" : block[1];
    const v = unesc(inner.trim());
    if (v) return v;
  }
  const attr = new RegExp(`\\s${tag}="([^"]*)"`).exec(xmp);
  return (attr && unesc(attr[1].trim())) || undefined;
}

function readIptcProps(xmp: string): IptcValues {
  const out: IptcValues = {};
  for (const f of IPTC_FIELDS) {
    const v = readProp(xmp, f.xmp);
    if (!v) continue;
    if (f.form !== "marked") out[f.key] = v;
    else if (/^true$/i.test(v)) out[f.key] = "copyrighted";
    else if (/^false$/i.test(v)) out[f.key] = "public";
  }
  return out;
}

function bagItems(xmp: string, tag: string): string[] {
  const block = new RegExp(`<${tag}[\\s\\S]*?>([\\s\\S]*?)</${tag}>`).exec(xmp);
  if (!block) return [];
  const items: string[] = [];
  const re = /<rdf:li(?:\s[^>]*)?>([\s\S]*?)<\/rdf:li>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block[1]))) {
    const v = unesc(m[1].trim());
    if (v) items.push(v);
  }
  return items;
}

export interface SidecarData {
  meta: EditableMeta;
  /** EXIF-form capture date, if the sidecar carried exif:DateTimeOriginal. */
  date?: string;
}

/** XMP "DDD,MM.mmmmH" or "DDD,MM,SSH" GPS coordinate → signed decimal degrees. */
function xmpGpsToDecimal(value: string): number | undefined {
  const m = value.trim().match(/^(\d+),(\d+(?:\.\d+)?)(?:,(\d+(?:\.\d+)?))?\s*([NSEW])$/i);
  if (!m) return undefined;
  const deg = Number(m[1]) + Number(m[2]) / 60 + (m[3] ? Number(m[3]) / 3600 : 0);
  return /^[SW]$/i.test(m[4]) ? -deg : deg;
}

/** Parse the fields we manage out of an XMP sidecar's text. */
export function readXmp(text: string): SidecarData {
  const meta: EditableMeta = {};
  const creator = readProp(text, "dc:creator");
  if (creator) meta.artist = creator;
  const rights = readProp(text, "dc:rights");
  if (rights) meta.copyright = rights;
  const desc = readProp(text, "dc:description");
  if (desc) meta.description = desc;
  const iptc = readIptcProps(text);
  if (Object.keys(iptc).length) meta.iptc = iptc;
  const kws = bagItems(text, "dc:subject");
  if (kws.length) meta.keywords = kws;

  const coord = (tag: string): number | undefined => {
    const el =
      new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text) ??
      new RegExp(`\\s${tag}="([^"]*)"`).exec(text);
    return el ? xmpGpsToDecimal(unesc(el[1])) : undefined;
  };
  const lat = coord("exif:GPSLatitude");
  const lon = coord("exif:GPSLongitude");
  if (lat !== undefined && lon !== undefined) {
    meta.gpsLat = lat;
    meta.gpsLon = lon;
  }

  const out: SidecarData = { meta };
  const iso = /<exif:DateTimeOriginal>([\s\S]*?)<\/exif:DateTimeOriginal>/.exec(text)
    ?? new RegExp(`\\sexif:DateTimeOriginal="([^"]*)"`).exec(text);
  if (iso) {
    const v = unesc(iso[1].trim());
    const m = v.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2}:\d{2})/);
    out.date = m ? `${m[1]}:${m[2]}:${m[3]} ${m[4]}` : v;
  }
  return out;
}
