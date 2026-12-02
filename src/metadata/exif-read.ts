// Full metadata dump for the inspector — richer than the app's curated Info
// panel. Reuses the shared TIFF parser and decodes every tag it kept, grouped
// by IFD, with a human name and formatted value. Read-only; the writers own
// mutation.

import { parseTiff, type IfdNode, type TiffTag } from "./tiff";

export interface DumpEntry {
  ifd: string;
  tag: number;
  name: string;
  value: string;
  /** The leading bytes of a binary value shown by size, for its tooltip. */
  detail?: string;
}

/** A maker whose RAW IFD0 gives its own meaning to tag ids. */
export type TagDialect = "panasonic";

/** One IFD as found in a file, with the byte order its values are stored in. */
export interface ExifSection {
  ifd: "IFD0" | "Exif" | "GPS" | "Interop" | "IFD1";
  node: IfdNode;
  little: boolean;
  dialect?: TagDialect;
}

/** The TIFF header inside a JPEG's "Exif\0\0" APP1, scanning markers from the
 *  SOI at `soi`; -1 when there is none. */
function jpegExifBase(buf: Uint8Array, soi: number): number {
  if (soi < 0 || soi + 4 > buf.length || buf[soi] !== 0xff || buf[soi + 1] !== 0xd8) return -1;
  let off = soi + 2;
  while (off + 4 <= buf.length) {
    if (buf[off] !== 0xff) break;
    const marker = buf[off + 1];
    if (marker === 0xda || marker === 0xd9) break; // SOS / EOI
    const len = (buf[off + 2] << 8) | buf[off + 3];
    if (marker === 0xe1 && off + 10 <= buf.length) {
      const sig = off + 4;
      if (
        buf[sig] === 0x45 && buf[sig + 1] === 0x78 && buf[sig + 2] === 0x69 &&
        buf[sig + 3] === 0x66 && buf[sig + 4] === 0 && buf[sig + 5] === 0
      ) {
        return sig + 6;
      }
    }
    off += 2 + len;
  }
  return -1;
}

function startsWithAscii(buf: Uint8Array, at: number, text: string): boolean {
  if (at + text.length > buf.length) return false;
  for (let i = 0; i < text.length; i++) if (buf[at + i] !== text.charCodeAt(i)) return false;
  return true;
}

const u32be = (buf: Uint8Array, at: number) =>
  ((buf[at] << 24) | (buf[at + 1] << 16) | (buf[at + 2] << 8) | buf[at + 3]) >>> 0;

/** A Fujifilm RAF keeps its EXIF in the preview JPEG whose offset sits,
 *  big-endian, at byte 84 of the header. */
function rafExifBase(buf: Uint8Array): number {
  if (!startsWithAscii(buf, 0, "FUJIFILMCCD-RAW") || buf.length < 92) return -1;
  return jpegExifBase(buf, u32be(buf, 84));
}

/** Locate the TIFF header a format's EXIF lives in: byte 0 for TIFF and
 *  TIFF-structured RAW, just past "Exif\0\0" in a JPEG APP1, or in a RAF's
 *  preview JPEG. Returns -1 when there's no EXIF (a CR3 keeps several TIFFs;
 *  see readExifSections). */
export function findExifBase(buf: Uint8Array): number {
  if (buf.length < 4) return -1;
  const head = (buf[0] << 8) | buf[1];
  if (head === 0x4949 || head === 0x4d4d) return 0;
  if (head === 0xffd8) return jpegExifBase(buf, 0);
  return rafExifBase(buf);
}

interface Box {
  type: string;
  /** Payload start and end, clamped to the bytes read. */
  start: number;
  end: number;
}

/** The ISO BMFF boxes between `from` and `to`. A box running past the bytes
 *  read is clamped, so a capped read still reaches the boxes it holds. */
function boxes(buf: Uint8Array, from: number, to: number): Box[] {
  const out: Box[] = [];
  let off = from;
  while (off + 8 <= to) {
    let size = u32be(buf, off);
    let header = 8;
    if (size === 1) {
      if (off + 16 > to) break;
      size = u32be(buf, off + 8) * 2 ** 32 + u32be(buf, off + 12);
      header = 16;
    } else if (size === 0) {
      size = to - off;
    }
    if (size < header) break;
    const type = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
    out.push({ type, start: off + header, end: Math.min(off + size, to) });
    off += size;
  }
  return out;
}

const CANON_UUID = [0x85, 0xc0, 0xb6, 0x87, 0x82, 0x0f, 0x11, 0xe0, 0x81, 0x11, 0xf4, 0xce, 0x46, 0x2b, 0x6a, 0x48];

/** A Canon CR3 (ISO BMFF, brand "crx ") stores IFD0, the Exif IFD and the GPS
 *  IFD as separate TIFFs in the CMT1, CMT2 and CMT4 boxes of moov's Canon uuid
 *  box. Null when `buf` isn't a CR3. */
function cr3Sections(buf: Uint8Array): ExifSection[] | null {
  if (!startsWithAscii(buf, 4, "ftyp") || !startsWithAscii(buf, 8, "crx ")) return null;
  const out: ExifSection[] = [];
  const moov = boxes(buf, 0, buf.length).find((b) => b.type === "moov");
  if (!moov) return out;
  const canon = boxes(buf, moov.start, moov.end).find(
    (b) => b.type === "uuid" && CANON_UUID.every((v, i) => buf[b.start + i] === v),
  );
  if (!canon) return out;
  const slots: Record<string, ExifSection["ifd"]> = { CMT1: "IFD0", CMT2: "Exif", CMT4: "GPS" };
  for (const b of boxes(buf, canon.start + CANON_UUID.length, canon.end)) {
    const ifd = slots[b.type];
    if (!ifd) continue;
    const tiff = parseTiff(buf.subarray(b.start, b.end), 0);
    if (!tiff) continue;
    out.push({ ifd, node: tiff.ifd0, little: tiff.little });
    if (ifd === "Exif" && tiff.ifd0.interop) out.push({ ifd: "Interop", node: tiff.ifd0.interop, little: tiff.little });
  }
  return out;
}

/** Every EXIF IFD in `buf`, for JPEG, TIFF, TIFF-structured RAW (NEF, ARW,
 *  DNG, RW2, ORF…), Fujifilm RAF and Canon CR3. Empty when there is none. */
export function readExifSections(buf: Uint8Array): ExifSection[] {
  const cr3 = cr3Sections(buf);
  if (cr3) return cr3;
  const base = findExifBase(buf);
  if (base < 0) return [];
  const tiff = parseTiff(buf, base, { rawMagic: true });
  if (!tiff) return [];
  const { ifd0, little } = tiff;
  const rw2 = little && buf[base + 2] === 0x55 && buf[base + 3] === 0x00;
  const out: ExifSection[] = [{ ifd: "IFD0", node: ifd0, little, ...(rw2 ? { dialect: "panasonic" as const } : {}) }];
  if (ifd0.exif) out.push({ ifd: "Exif", node: ifd0.exif, little });
  if (ifd0.gps) out.push({ ifd: "GPS", node: ifd0.gps, little });
  const interop = ifd0.interop ?? ifd0.exif?.interop;
  if (interop) out.push({ ifd: "Interop", node: interop, little });
  if (ifd0.next) out.push({ ifd: "IFD1", node: ifd0.next, little });
  return out;
}

const TYPE_NAME: Record<number, string> = {
  1: "BYTE", 2: "ASCII", 3: "SHORT", 4: "LONG", 5: "RATIONAL",
  6: "SBYTE", 7: "UNDEFINED", 8: "SSHORT", 9: "SLONG", 10: "SRATIONAL",
  11: "FLOAT", 12: "DOUBLE",
};

// TIFF/EP, DNG and EXIF tag names. Cameras put Exif-table tags in IFD0 too
// (a NEF's DateTimeOriginal), so each table falls back to the other. Unknown
// tags show as "Tag 0x…", which is still useful in an inspector.
const BASE_TAGS: Record<number, string> = {
  0x00fe: "NewSubfileType", 0x00ff: "SubfileType",
  0x0100: "ImageWidth", 0x0101: "ImageLength", 0x0102: "BitsPerSample",
  0x0103: "Compression", 0x0106: "PhotometricInterpretation", 0x0107: "Thresholding",
  0x010a: "FillOrder", 0x010d: "DocumentName",
  0x010e: "ImageDescription", 0x010f: "Make", 0x0110: "Model",
  0x0111: "StripOffsets", 0x0112: "Orientation", 0x0115: "SamplesPerPixel",
  0x0116: "RowsPerStrip", 0x0117: "StripByteCounts", 0x0118: "MinSampleValue",
  0x0119: "MaxSampleValue", 0x011a: "XResolution", 0x011b: "YResolution",
  0x011c: "PlanarConfiguration", 0x0128: "ResolutionUnit", 0x012d: "TransferFunction",
  0x0131: "Software", 0x0132: "DateTime", 0x013b: "Artist", 0x013c: "HostComputer",
  0x013d: "Predictor", 0x013e: "WhitePoint", 0x013f: "PrimaryChromaticities",
  0x0140: "ColorMap", 0x0142: "TileWidth", 0x0143: "TileLength",
  0x0144: "TileOffsets", 0x0145: "TileByteCounts", 0x014a: "SubIFDs",
  0x0152: "ExtraSamples", 0x0153: "SampleFormat",
  0x0201: "ThumbnailOffset", 0x0202: "ThumbnailLength", 0x0211: "YCbCrCoefficients",
  0x0212: "YCbCrSubSampling", 0x0213: "YCbCrPositioning", 0x0214: "ReferenceBlackWhite",
  0x02bc: "XMP", 0x4746: "Rating", 0x4749: "RatingPercent",
  0x828d: "CFARepeatPatternDim", 0x828e: "CFAPattern", 0x8298: "Copyright",
  0x83bb: "IPTC-NAA", 0x8649: "PhotoshopSettings", 0x8769: "ExifIFD", 0x8773: "ICCProfile",
  0x8825: "GPSIFD", 0x9216: "TIFF-EPStandardID", 0x9217: "SensingMethod",
  0xa005: "InteropIFD", 0xc4a5: "PrintIM",
  0xc612: "DNGVersion", 0xc613: "DNGBackwardVersion", 0xc614: "UniqueCameraModel",
  0xc615: "LocalizedCameraModel", 0xc616: "CFAPlaneColor", 0xc617: "CFALayout",
  0xc618: "LinearizationTable", 0xc619: "BlackLevelRepeatDim", 0xc61a: "BlackLevel",
  0xc61d: "WhiteLevel", 0xc61e: "DefaultScale", 0xc61f: "DefaultCropOrigin",
  0xc620: "DefaultCropSize", 0xc621: "ColorMatrix1", 0xc622: "ColorMatrix2",
  0xc623: "CameraCalibration1", 0xc624: "CameraCalibration2", 0xc627: "AnalogBalance",
  0xc628: "AsShotNeutral", 0xc62a: "BaselineExposure", 0xc62b: "BaselineNoise",
  0xc62c: "BaselineSharpness", 0xc62e: "LinearResponseLimit", 0xc62f: "CameraSerialNumber",
  0xc630: "DNGLensInfo", 0xc632: "AntiAliasStrength", 0xc634: "DNGPrivateData",
  0xc65a: "CalibrationIlluminant1", 0xc65b: "CalibrationIlluminant2",
  0xc68d: "ActiveArea", 0xc6f8: "ProfileName", 0xc6fd: "ProfileEmbedPolicy",
  0xc714: "ForwardMatrix1", 0xc715: "ForwardMatrix2",
};

const EXIF_TAGS: Record<number, string> = {
  0x829a: "ExposureTime", 0x829d: "FNumber", 0x8822: "ExposureProgram",
  0x8824: "SpectralSensitivity", 0x8827: "ISO", 0x8828: "OECF",
  0x8830: "SensitivityType", 0x8831: "StandardOutputSensitivity",
  0x8832: "RecommendedExposureIndex", 0x8833: "ISOSpeed",
  0x9000: "ExifVersion", 0x9003: "DateTimeOriginal", 0x9004: "DateTimeDigitized",
  0x9010: "OffsetTime", 0x9011: "OffsetTimeOriginal", 0x9012: "OffsetTimeDigitized",
  0x9101: "ComponentsConfiguration", 0x9102: "CompressedBitsPerPixel",
  0x9201: "ShutterSpeedValue", 0x9202: "ApertureValue", 0x9203: "BrightnessValue",
  0x9204: "ExposureBias", 0x9205: "MaxApertureValue", 0x9206: "SubjectDistance",
  0x9207: "MeteringMode", 0x9208: "LightSource", 0x9209: "Flash", 0x920a: "FocalLength",
  0x9214: "SubjectArea", 0x927c: "MakerNote", 0x9286: "UserComment",
  0x9290: "SubSecTime", 0x9291: "SubSecTimeOriginal", 0x9292: "SubSecTimeDigitized",
  0x9400: "AmbientTemperature", 0x9401: "Humidity", 0x9402: "Pressure",
  0x9403: "WaterDepth", 0x9404: "Acceleration", 0x9405: "CameraElevationAngle",
  0xa000: "FlashpixVersion", 0xa001: "ColorSpace", 0xa002: "PixelXDimension",
  0xa003: "PixelYDimension", 0xa004: "RelatedSoundFile", 0xa005: "InteropIFD",
  0xa20b: "FlashEnergy", 0xa20e: "FocalPlaneXResolution", 0xa20f: "FocalPlaneYResolution",
  0xa210: "FocalPlaneResolutionUnit", 0xa214: "SubjectLocation", 0xa215: "ExposureIndex",
  0xa217: "SensingMethod", 0xa300: "FileSource", 0xa301: "SceneType", 0xa302: "CFAPattern",
  0xa401: "CustomRendered", 0xa402: "ExposureMode", 0xa403: "WhiteBalance",
  0xa404: "DigitalZoomRatio", 0xa405: "FocalLengthIn35mm", 0xa406: "SceneCaptureType",
  0xa407: "GainControl", 0xa408: "Contrast", 0xa409: "Saturation", 0xa40a: "Sharpness",
  0xa40b: "DeviceSettingDescription", 0xa40c: "SubjectDistanceRange",
  0xa420: "ImageUniqueID", 0xa430: "CameraOwnerName", 0xa431: "BodySerialNumber",
  0xa432: "LensInfo", 0xa433: "LensMake", 0xa434: "LensModel", 0xa435: "LensSerialNumber",
  0xa460: "CompositeImage", 0xa461: "SourceImageCount", 0xa462: "SourceExposureTimes",
  0xa500: "Gamma",
};

const GPS_TAGS: Record<number, string> = {
  0x0000: "GPSVersionID", 0x0001: "GPSLatitudeRef", 0x0002: "GPSLatitude",
  0x0003: "GPSLongitudeRef", 0x0004: "GPSLongitude", 0x0005: "GPSAltitudeRef",
  0x0006: "GPSAltitude", 0x0007: "GPSTimeStamp", 0x0008: "GPSSatellites",
  0x0009: "GPSStatus", 0x000a: "GPSMeasureMode", 0x000b: "GPSDOP",
  0x000c: "GPSSpeedRef", 0x000d: "GPSSpeed", 0x000e: "GPSTrackRef", 0x000f: "GPSTrack",
  0x0010: "GPSImgDirectionRef", 0x0011: "GPSImgDirection", 0x0012: "GPSMapDatum",
  0x0013: "GPSDestLatitudeRef", 0x0014: "GPSDestLatitude", 0x0015: "GPSDestLongitudeRef",
  0x0016: "GPSDestLongitude", 0x0017: "GPSDestBearingRef", 0x0018: "GPSDestBearing",
  0x0019: "GPSDestDistanceRef", 0x001a: "GPSDestDistance", 0x001b: "GPSProcessingMethod",
  0x001c: "GPSAreaInformation", 0x001d: "GPSDateStamp", 0x001e: "GPSDifferential",
  0x001f: "GPSHPositioningError",
};

const INTEROP_TAGS: Record<number, string> = {
  0x0001: "InteroperabilityIndex", 0x0002: "InteroperabilityVersion",
  0x1000: "RelatedImageFileFormat", 0x1001: "RelatedImageWidth", 0x1002: "RelatedImageLength",
};

// A Panasonic RW2's IFD0 (exiftool's PanasonicRaw table). Its private ids
// below 0x00fe and from 0x0118 to 0x0127 mean something else in a TIFF, so
// unnamed ones there never fall back to the TIFF names. Ids the table leaves
// undocumented (0x0039 to 0x0048 on newer bodies, 0x011b, 0x0126) show by id.
const PANASONIC_TAGS: Record<number, string> = {
  0x0001: "PanasonicRawVersion", 0x0002: "SensorWidth", 0x0003: "SensorHeight",
  0x0004: "SensorTopBorder", 0x0005: "SensorLeftBorder", 0x0006: "SensorBottomBorder",
  0x0007: "SensorRightBorder", 0x0008: "SamplesPerPixel", 0x0009: "CFAPattern",
  0x000a: "BitsPerSample", 0x000b: "Compression", 0x000e: "LinearityLimitRed",
  0x000f: "LinearityLimitGreen", 0x0010: "LinearityLimitBlue", 0x0011: "RedBalance",
  0x0012: "BlueBalance", 0x0013: "WBInfo", 0x0017: "ISO",
  0x0018: "HighISOMultiplierRed", 0x0019: "HighISOMultiplierGreen", 0x001a: "HighISOMultiplierBlue",
  0x001b: "NoiseReductionParams", 0x001c: "BlackLevelRed", 0x001d: "BlackLevelGreen",
  0x001e: "BlackLevelBlue", 0x0024: "WBRedLevel", 0x0025: "WBGreenLevel",
  0x0026: "WBBlueLevel", 0x0027: "WBInfo2", 0x002d: "RawFormat", 0x002e: "JpgFromRaw",
  0x002f: "CropTop", 0x0030: "CropLeft", 0x0031: "CropBottom", 0x0032: "CropRight",
  0x0037: "ISO",
  0x0118: "RawDataOffset", 0x0119: "DistortionInfo", 0x011c: "Gamma",
  0x0120: "CameraIFD", 0x0121: "Multishot", 0x0127: "JpgFromRaw2",
};

const panasonicPrivate = (tag: number) => tag < 0x00fe || (tag >= 0x0118 && tag <= 0x0127);

/** The tag's name in the IFD it sits in, or "Tag 0x…". */
export function tagName(ifd: string, tag: number, dialect?: TagDialect): string {
  const name =
    dialect === "panasonic" && ifd === "IFD0" && panasonicPrivate(tag) ? PANASONIC_TAGS[tag]
    : ifd === "GPS" ? GPS_TAGS[tag]
    : ifd === "Interop" ? INTEROP_TAGS[tag]
    : ifd === "Exif" ? (EXIF_TAGS[tag] ?? BASE_TAGS[tag])
    : (BASE_TAGS[tag] ?? EXIF_TAGS[tag]);
  return name ?? `Tag 0x${tag.toString(16).padStart(4, "0")}`;
}

/** Embedded blobs shown by size rather than as a hex run. */
const BLOB_TAGS: Record<number, string> = {
  0x02bc: "XMP packet", 0x83bb: "IPTC-IIM", 0x8649: "Photoshop data", 0x8773: "ICC profile",
  0x927c: "maker note", 0xc4a5: "PrintIM",
};

const PANASONIC_BLOBS: Record<number, string> = { 0x002e: "JPEG preview", 0x0127: "JPEG preview" };

/** UNDEFINED tags whose bytes are a version in ASCII digits, such as "0231". */
const VERSION_TAGS = new Set(["ExifVersion", "FlashpixVersion", "InteroperabilityVersion", "PanasonicRawVersion"]);

const printable = (b: Uint8Array) => b.length > 0 && b.every((x) => x >= 0x20 && x <= 0x7e);

const TAG_USER_COMMENT = 0x9286;

/** Byte runs longer than this show by size, with their head in the tooltip. */
const INLINE_BYTES = 16;
const DETAIL_BYTES = 32;

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(" ");

function asciiText(b: Uint8Array): string {
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end--;
  return new TextDecoder("utf-8").decode(b.subarray(0, end)).trim();
}

/** UserComment's text after its 8-byte character-code prefix, or null when
 *  the prefix names a code this doesn't read (JIS). */
function userComment(b: Uint8Array, little: boolean): string | null {
  if (b.length < 8) return null;
  const code = String.fromCharCode(...b.subarray(0, 8));
  const body = b.subarray(8);
  if (code === "ASCII\0\0\0" || code === "\0".repeat(8)) return asciiText(body);
  if (code === "UNICODE\0") {
    const even = body.subarray(0, body.length - (body.length % 2));
    return new TextDecoder(little ? "utf-16le" : "utf-16be").decode(even).replace(/\0+$/, "").trim();
  }
  return null;
}

interface Formatted {
  value: string;
  detail?: string;
}

function formatValue(t: TiffTag, little: boolean, ifd: string, dialect?: TagDialect): Formatted {
  const b = t.bytes;
  if (!b) return { value: t.tag === 0x0111 || t.tag === 0x0201 ? "(image data)" : "" };
  const blob = (dialect === "panasonic" && ifd === "IFD0" && PANASONIC_BLOBS[t.tag]) || BLOB_TAGS[t.tag];
  if (blob) return { value: `(${blob}, ${t.count} bytes)` };
  if (t.tag === TAG_USER_COMMENT && t.type === 7) {
    const text = userComment(b, little);
    if (text !== null) return { value: text };
  }
  if (t.type === 7 && VERSION_TAGS.has(tagName(ifd, t.tag, dialect)) && printable(b.subarray(0, t.count))) {
    return { value: asciiText(b.subarray(0, t.count)) };
  }
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const cap = 16; // don't dump huge arrays into the inspector
  const list = (out: (number | string)[], n: number): Formatted => ({ value: out.join(", ") + (t.count > n ? " …" : "") });
  switch (t.type) {
    case 2:
      return { value: asciiText(b) };
    case 1:
    case 7:
      if (t.count <= INLINE_BYTES) return { value: hex(b.subarray(0, t.count)) };
      return { value: `(${t.count} bytes)`, detail: `${hex(b.subarray(0, DETAIL_BYTES))} …` };
    case 3:
    case 8: {
      const n = Math.min(t.count, cap);
      const out: number[] = [];
      for (let i = 0; i < n; i++) out.push(t.type === 8 ? dv.getInt16(i * 2, little) : dv.getUint16(i * 2, little));
      return list(out, n);
    }
    case 4:
    case 9: {
      const n = Math.min(t.count, cap);
      const out: number[] = [];
      for (let i = 0; i < n; i++) out.push(t.type === 9 ? dv.getInt32(i * 4, little) : dv.getUint32(i * 4, little));
      return list(out, n);
    }
    case 5:
    case 10: {
      const n = Math.min(t.count, cap);
      const out: string[] = [];
      for (let i = 0; i < n; i++) {
        const num = t.type === 10 ? dv.getInt32(i * 8, little) : dv.getUint32(i * 8, little);
        const den = t.type === 10 ? dv.getInt32(i * 8 + 4, little) : dv.getUint32(i * 8 + 4, little);
        out.push(den === 0 ? `${num}/0` : Number.isInteger(num / den) ? `${num / den}` : `${num}/${den}`);
      }
      return list(out, n);
    }
    default:
      return { value: `(${TYPE_NAME[t.type] ?? t.type} ×${t.count})` };
  }
}

/** Decode every kept tag from `buf` into a grouped, human-readable list. */
export function readAllTags(buf: Uint8Array): DumpEntry[] {
  const out: DumpEntry[] = [];
  for (const { ifd, node, little, dialect } of readExifSections(buf)) {
    const rows = node.tags
      .map((t): DumpEntry => ({ ifd, tag: t.tag, name: tagName(ifd, t.tag, dialect), ...formatValue(t, little, ifd, dialect) }))
      .sort((a, b) => a.tag - b.tag);
    out.push(...rows);
  }
  return out;
}
