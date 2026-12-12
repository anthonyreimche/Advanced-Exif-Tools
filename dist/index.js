//#region src/rt.ts
let React;
let api;
let ui;
function initRuntime(a) {
	api = a;
	React = a.react;
	ui = a.ui;
}

//#endregion
//#region src/rename/engine.ts
const DEFAULT_OPTIONS = {
	template: "{name}",
	seqStart: 1,
	seqStep: 1,
	seqPad: 3,
	caseMode: "asis"
};
const TOKEN_RE = /\{([A-Za-z]+)(?::([^}]*))?\}/g;
function splitExt(filename) {
	const i = filename.lastIndexOf(".");
	return i > 0 ? {
		base: filename.slice(0, i),
		ext: filename.slice(i + 1)
	} : {
		base: filename,
		ext: ""
	};
}
/** The subsecond digits {subsec} renders for `photo`: those harvested from its
*  file (see rename/subsec.ts), else the catalogue's. Empty when the catalogue
*  has no capture time, since the date tokens then fall back to the import
*  time and a real subsecond would sit on a made-up second. */
function subsecOf(photo, subsecById) {
	if (!photo.exif.dateTimeOriginal) return "";
	return subsecById?.get(photo.id) || photo.exif.subSecTimeOriginal || "";
}
/** What core's naming reads from a photo. */
function subjectOf(photo, subsecById) {
	const subsec = subsecOf(photo, subsecById);
	return {
		filename: photo.filename,
		exif: {
			...photo.exif,
			subSecTimeOriginal: subsec || void 0
		},
		dateCreated: photo.dateCreated,
		folderName: photo.directoryHandle?.name || (photo.folder ? photo.folder.split("/").pop() ?? "" : "")
	};
}
/** A whole step of at least 1, so {seq} never counts down or repeats. Options
*  saved before the Step field kept to its range can still hold 0 or less. */
function seqStepOf(v) {
	return Math.max(1, Math.trunc(v) || 1);
}
function nameOptions(index, opts) {
	return {
		index,
		seqStart: opts.seqStart,
		seqStep: seqStepOf(opts.seqStep),
		seqPad: opts.seqPad,
		caseMode: opts.caseMode
	};
}
/** Render a template for one photo into a sanitized base name (no extension). */
function renderTemplate(photo, index, opts, subsecById) {
	return api.naming.render(opts.template, subjectOf(photo, subsecById), nameOptions(index, opts));
}
/** Resolve the rename tokens in free text (a caption, a headline) for one photo
*  of a batch. Values are not made filename-safe and an unknown {token} is kept
*  as typed, so ordinary braces survive. */
function expandTokens(text, photo, index) {
	return api.naming.expand(text, subjectOf(photo), { index });
}
/** Whether the template resolves {subsec} — the tab only harvests EXIF
*  subseconds from files when it does. */
function templateUsesSubsec(template) {
	for (const m of template.matchAll(TOKEN_RE)) if (m[1].toLowerCase() === "subsec") return true;
	return false;
}
/** Build a rename plan for `targets` (already in the intended order). Detects
*  in-batch duplicate names and whether a temp pass is required to dodge
*  target↔target name swaps. Virtual copies are marked skipped — they share the
*  master's file, so core refuses to rename them. */
function planRename(targets, opts, subsecById) {
	const items = targets.map((photo, i) => {
		const ext = splitExt(photo.filename).ext;
		const newBase = renderTemplate(photo, i, opts, subsecById);
		const newName = ext ? `${newBase}.${ext}` : newBase;
		const item = {
			id: photo.id,
			oldName: photo.filename,
			newName,
			newBase,
			unchanged: newName === photo.filename
		};
		if (photo.copyOf) item.skip = api.i18n.t("Virtual copy (rename the original)");
		else if (!newBase) item.skip = api.i18n.t("Template produced an empty name");
		return item;
	});
	const folderById = new Map(targets.map((p) => [p.id, p.folder]));
	const nameCount = /* @__PURE__ */ new Map();
	for (const it of items) {
		if (it.skip || it.unchanged) continue;
		const key = `${folderById.get(it.id) ?? ""}/${it.newName.toLowerCase()}`;
		nameCount.set(key, (nameCount.get(key) ?? 0) + 1);
	}
	const duplicates = items.filter((it) => !it.skip && !it.unchanged && (nameCount.get(`${folderById.get(it.id) ?? ""}/${it.newName.toLowerCase()}`) ?? 0) > 1).map((it) => it.newName);
	const currentByFolder = /* @__PURE__ */ new Map();
	for (const p of targets) {
		const set = currentByFolder.get(p.folder) ?? /* @__PURE__ */ new Set();
		set.add(p.filename.toLowerCase());
		currentByFolder.set(p.folder, set);
	}
	const needsTempPass = items.some((it) => {
		if (it.skip || it.unchanged) return false;
		const folder = folderById.get(it.id) ?? "";
		const current = currentByFolder.get(folder);
		return !!current && current.has(it.newName.toLowerCase()) && it.newName.toLowerCase() !== it.oldName.toLowerCase();
	});
	return {
		items,
		duplicates: [...new Set(duplicates)],
		needsTempPass,
		unknownTokens: api.naming.unknownTokens(opts.template)
	};
}

//#endregion
//#region src/metadata/tiff.ts
const TYPE_SIZE = {
	1: 1,
	2: 1,
	3: 2,
	4: 4,
	5: 8,
	6: 1,
	7: 1,
	8: 2,
	9: 4,
	10: 8,
	11: 4,
	12: 8
};
const TAG_EXIF_IFD = 34665;
const TAG_GPS_IFD = 34853;
const TAG_INTEROP_IFD = 40965;
const TAG_STRIP_OFFSETS = 273;
const TAG_STRIP_BYTECOUNTS = 279;
const TAG_TILE_OFFSETS = 324;
const TAG_TILE_BYTECOUNTS = 325;
const TAG_JPEG_THUMB_OFFSET = 513;
const TAG_JPEG_THUMB_LENGTH = 514;
const TAG_SUB_IFDS = 330;
var Reader = class {
	view;
	base;
	little;
	constructor(view, base, little) {
		this.view = view;
		this.base = base;
		this.little = little;
	}
	u16(off) {
		return this.view.getUint16(this.base + off, this.little);
	}
	u32(off) {
		return this.view.getUint32(this.base + off, this.little);
	}
};
const TIFF_MAGIC = 42;
/** Header magics of TIFF-structured RAW formats that aren't TIFF on paper:
*  Panasonic RW2 ("IIU"), Olympus ORF ("IIRO", "IIRS"). Read-only: the writers
*  never take these for a TIFF they could rewrite. */
const RAW_TIFF_MAGIC = [
	85,
	20306,
	21330
];
/** Parse a TIFF starting at `base` inside `buf`. Returns null if not a TIFF,
*  or, with `rawMagic`, a TIFF-structured RAW. */
function parseTiff(buf, base = 0, { rawMagic = false } = {}) {
	const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	if (base + 8 > buf.byteLength) return null;
	const bomBE = view.getUint16(base, false);
	const little = bomBE === 18761;
	if (!little && bomBE !== 19789) return null;
	const r = new Reader(view, base, little);
	const magic = r.u16(2);
	if (magic !== TIFF_MAGIC && !(rawMagic && RAW_TIFF_MAGIC.includes(magic))) return null;
	const state = { complex: false };
	const ifd0 = readIfd(buf, r, r.u32(4), 0, state);
	if (!ifd0) return null;
	return {
		little,
		ifd0,
		complex: state.complex
	};
}
function readIfd(buf, r, ifdOffset, depth, state) {
	if (ifdOffset <= 0 || r.base + ifdOffset + 2 > buf.byteLength) return null;
	if (depth > 6) {
		state.complex = true;
		return null;
	}
	const count = r.u16(ifdOffset);
	const node = { tags: [] };
	let offsetTag;
	let byteCountsTag;
	for (let i = 0; i < count; i++) {
		const entryOff = ifdOffset + 2 + i * 12;
		if (r.base + entryOff + 12 > buf.byteLength) {
			state.complex = true;
			break;
		}
		const tag = r.u16(entryOff);
		const type = r.u16(entryOff + 2);
		const cnt = r.u32(entryOff + 4);
		const size = (TYPE_SIZE[type] ?? 1) * cnt;
		const valueFieldOff = entryOff + 8;
		const dataOff = size <= 4 ? valueFieldOff : r.u32(valueFieldOff);
		const absData = r.base + dataOff;
		if (tag === TAG_EXIF_IFD || tag === TAG_GPS_IFD || tag === TAG_INTEROP_IFD) {
			const pointer = r.u32(valueFieldOff);
			const sub = readIfd(buf, r, pointer, depth + 1, state);
			if (!sub && pointer !== 0) state.complex = true;
			if (sub) {
				const slot = tag === TAG_EXIF_IFD ? "exif" : tag === TAG_GPS_IFD ? "gps" : "interop";
				if (node[slot]) state.complex = true;
				node[slot] = sub;
			}
			continue;
		}
		if (size > 4 && (absData < 0 || absData + size > buf.byteLength)) {
			state.complex = true;
			continue;
		}
		const t = {
			tag,
			type,
			count: cnt,
			bytes: buf.subarray(absData, absData + size),
			at: size > 4 ? dataOff : void 0
		};
		node.tags.push(t);
		if (tag === TAG_SUB_IFDS) state.complex = true;
		if (tag === TAG_STRIP_OFFSETS || tag === TAG_TILE_OFFSETS || tag === TAG_JPEG_THUMB_OFFSET) {
			if (offsetTag !== void 0) state.complex = true;
			offsetTag = tag;
		} else if (tag === TAG_STRIP_BYTECOUNTS || tag === TAG_TILE_BYTECOUNTS || tag === TAG_JPEG_THUMB_LENGTH) byteCountsTag = tag;
	}
	if (offsetTag !== void 0) {
		const offs = readIntTag(r, node, offsetTag);
		const counts = offsetTag === TAG_JPEG_THUMB_OFFSET ? readIntTag(r, node, TAG_JPEG_THUMB_LENGTH) : readIntTag(r, node, byteCountsTag ?? -1);
		if (!offs || !counts || offs.length !== counts.length) state.complex = true;
		else {
			const blocks = [];
			for (let i = 0; i < offs.length; i++) {
				const start = r.base + offs[i];
				const end = start + counts[i];
				if (start < 0 || end > buf.byteLength) {
					state.complex = true;
					break;
				}
				blocks.push(buf.subarray(start, end));
			}
			if (blocks.length === offs.length) {
				node.blocks = blocks;
				node.offsetTag = offsetTag;
				const ot = node.tags.find((x) => x.tag === offsetTag);
				if (ot) ot.bytes = void 0;
			}
		}
	}
	const nextField = ifdOffset + 2 + count * 12;
	if (r.base + nextField + 4 > buf.byteLength) {
		state.complex = true;
		return node;
	}
	const nextOffset = r.u32(nextField);
	node.next = readIfd(buf, r, nextOffset, depth + 1, state) ?? void 0;
	if (!node.next && nextOffset !== 0) state.complex = true;
	return node;
}
/** Decode an integer tag (BYTE/SHORT/LONG) already captured in `node.tags`. */
function readIntTag(r, node, tag) {
	const t = node.tags.find((x) => x.tag === tag);
	if (!t || !t.bytes) return null;
	const dv = new DataView(t.bytes.buffer, t.bytes.byteOffset, t.bytes.byteLength);
	const out = [];
	for (let i = 0; i < t.count; i++) if (t.type === 3) out.push(dv.getUint16(i * 2, r.little));
	else if (t.type === 4) out.push(dv.getUint32(i * 4, r.little));
	else if (t.type === 1) out.push(dv.getUint8(i));
	else return null;
	return out;
}
const enc = new TextEncoder();
const dec = new TextDecoder("utf-8");
/** Read an ASCII/UTF-8 tag as a trimmed string, or undefined. */
function getAscii(node, tag) {
	const t = node?.tags.find((x) => x.tag === tag);
	if (!t || !t.bytes || t.type !== 2) return void 0;
	let end = t.bytes.length;
	while (end > 0 && t.bytes[end - 1] === 0) end--;
	return dec.decode(t.bytes.subarray(0, end)).trim() || void 0;
}
/** Set (or, with undefined/empty, remove) an ASCII tag. Written as UTF-8 + NUL;
*  mainstream readers (exiftool, Lightroom, Explorer) accept UTF-8 here. */
function setAscii(node, tag, value) {
	const idx = node.tags.findIndex((x) => x.tag === tag);
	if (!value) {
		if (idx >= 0) node.tags.splice(idx, 1);
		return;
	}
	const body = enc.encode(value);
	const bytes = new Uint8Array(body.length + 1);
	bytes.set(body, 0);
	const t = {
		tag,
		type: 2,
		count: bytes.length,
		bytes
	};
	if (idx >= 0) node.tags[idx] = t;
	else node.tags.push(t);
}
/** Ensure an Exif sub-IFD exists (for DateTimeOriginal etc.). */
function ensureExif(tiff) {
	if (!tiff.ifd0.exif) tiff.ifd0.exif = { tags: [] };
	return tiff.ifd0.exif;
}
/** Ensure a GPS sub-IFD exists. */
function ensureGps(tiff) {
	if (!tiff.ifd0.gps) tiff.ifd0.gps = { tags: [] };
	return tiff.ifd0.gps;
}
/** Set a RATIONAL/ SRATIONAL array (each value a [num, den] pair). */
function setRationals(node, tag, pairs, little, signed = false) {
	const bytes = new Uint8Array(pairs.length * 8);
	const dv = new DataView(bytes.buffer);
	pairs.forEach(([n, d], i) => {
		if (signed) {
			dv.setInt32(i * 8, n, little);
			dv.setInt32(i * 8 + 4, d, little);
		} else {
			dv.setUint32(i * 8, n, little);
			dv.setUint32(i * 8 + 4, d, little);
		}
	});
	const t = {
		tag,
		type: signed ? 10 : 5,
		count: pairs.length,
		bytes
	};
	const idx = node.tags.findIndex((x) => x.tag === tag);
	if (idx >= 0) node.tags[idx] = t;
	else node.tags.push(t);
}
const align2 = (n) => n & 1 ? n + 1 : n;
function plannedEntriesFor(node, little, keep) {
	const entries = [];
	for (const t of node.tags) if (t.tag === node.offsetTag) entries.push({
		tag: t.tag,
		type: t.type,
		count: t.count,
		offsetKind: true
	});
	else if (t.bytes) {
		const fixedAt = t === keep ? t.at : void 0;
		entries.push({
			tag: t.tag,
			type: t.type,
			count: t.count,
			bytes: t.bytes,
			fixedAt
		});
	}
	if (node.exif) entries.push({
		tag: TAG_EXIF_IFD,
		type: 4,
		count: 1,
		pointer: "exif"
	});
	if (node.gps) entries.push({
		tag: TAG_GPS_IFD,
		type: 4,
		count: 1,
		pointer: "gps"
	});
	if (node.interop) entries.push({
		tag: TAG_INTEROP_IFD,
		type: 4,
		count: 1,
		pointer: "interop"
	});
	entries.sort((a, b) => a.tag - b.tag);
	return entries;
}
/** Re-serialize `tiff` to a standalone TIFF byte buffer. `keep`, a parsed
*  out-of-line tag, has its value written back at its original offset with
*  everything else laid out around it: maker notes often address their own data
*  by offsets from the TIFF header, which only stay valid if the note stays put. */
function serializeTiff(tiff, keep) {
	const little = tiff.little;
	const reserved = keep?.at !== void 0 && keep.bytes ? {
		start: keep.at,
		end: keep.at + keep.bytes.length
	} : null;
	if (reserved && reserved.start < 8) throw new Error("Kept value overlaps the TIFF header.");
	let cursor = 8;
	const alloc = (len) => {
		if (reserved && len > 0 && cursor < reserved.end && cursor + len > reserved.start) cursor = align2(reserved.end);
		const at = cursor;
		cursor = align2(at + len);
		return at;
	};
	const order = [];
	const walk = (n) => {
		order.push(n);
		if (n.exif) walk(n.exif);
		if (n.gps) walk(n.gps);
		if (n.interop) walk(n.interop);
		if (n.next) walk(n.next);
	};
	walk(tiff.ifd0);
	const planned = [];
	for (const node of order) {
		const entries = plannedEntriesFor(node, little, keep);
		const ifdOffset = alloc(2 + entries.length * 12 + 4);
		let dataSize = 0;
		for (const e of entries) {
			if (e.fixedAt !== void 0) continue;
			const len = e.offsetKind ? e.count * 4 : e.bytes ? e.bytes.length : 0;
			if (len > 4) dataSize += align2(len);
		}
		const dataOffset = alloc(dataSize);
		planned.push({
			node,
			entries,
			ifdOffset,
			dataOffset,
			dataSize
		});
	}
	const blockOffsets = /* @__PURE__ */ new Map();
	for (const node of order) {
		if (!node.blocks) continue;
		blockOffsets.set(node, node.blocks.map((b) => alloc(b.length)));
	}
	const total = Math.max(cursor, reserved?.end ?? 0);
	const out = new Uint8Array(total);
	const dv = new DataView(out.buffer);
	const nodeToPlan = new Map(planned.map((p) => [p.node, p]));
	dv.setUint16(0, little ? 18761 : 19789, false);
	dv.setUint16(2, 42, little);
	dv.setUint32(4, tiff.ifd0 ? nodeToPlan.get(tiff.ifd0).ifdOffset : 0, little);
	for (let pi = 0; pi < planned.length; pi++) {
		const p = planned[pi];
		let dataPtr = p.dataOffset;
		dv.setUint16(p.ifdOffset, p.entries.length, little);
		p.entries.forEach((e, i) => {
			const entryOff = p.ifdOffset + 2 + i * 12;
			dv.setUint16(entryOff, e.tag, little);
			let type = e.type;
			let count = e.count;
			let valueBytes;
			if (e.pointer) {
				const child = e.pointer === "exif" ? p.node.exif : e.pointer === "gps" ? p.node.gps : p.node.interop;
				valueBytes = u32Bytes(child ? nodeToPlan.get(child).ifdOffset : 0, little);
				type = 4;
				count = 1;
			} else if (e.offsetKind) {
				const offs = blockOffsets.get(p.node) ?? [];
				type = 4;
				count = offs.length;
				const b = new Uint8Array(offs.length * 4);
				const bd = new DataView(b.buffer);
				offs.forEach((o, k) => bd.setUint32(k * 4, o, little));
				valueBytes = b;
			} else valueBytes = e.bytes ?? /* @__PURE__ */ new Uint8Array(0);
			dv.setUint16(entryOff + 2, type, little);
			dv.setUint32(entryOff + 4, count, little);
			if (valueBytes.length <= 4) out.set(valueBytes, entryOff + 8);
			else if (e.fixedAt !== void 0) {
				dv.setUint32(entryOff + 8, e.fixedAt, little);
				out.set(valueBytes, e.fixedAt);
			} else {
				dv.setUint32(entryOff + 8, dataPtr, little);
				out.set(valueBytes, dataPtr);
				dataPtr = align2(dataPtr + valueBytes.length);
			}
		});
		const nextOff = p.ifdOffset + 2 + p.entries.length * 12;
		const nextNode = p.node.next;
		dv.setUint32(nextOff, nextNode ? nodeToPlan.get(nextNode).ifdOffset : 0, little);
	}
	for (const node of order) {
		if (!node.blocks) continue;
		const offs = blockOffsets.get(node);
		node.blocks.forEach((b, i) => out.set(b, offs[i]));
	}
	return out;
}
function u32Bytes(n, little) {
	const b = /* @__PURE__ */ new Uint8Array(4);
	new DataView(b.buffer).setUint32(0, n >>> 0, little);
	return b;
}

//#endregion
//#region src/metadata/exif-read.ts
/** The TIFF header inside a JPEG's "Exif\0\0" APP1, scanning markers from the
*  SOI at `soi`; -1 when there is none. */
function jpegExifBase(buf, soi) {
	if (soi < 0 || soi + 4 > buf.length || buf[soi] !== 255 || buf[soi + 1] !== 216) return -1;
	let off = soi + 2;
	while (off + 4 <= buf.length) {
		if (buf[off] !== 255) break;
		const marker = buf[off + 1];
		if (marker === 218 || marker === 217) break;
		const len = buf[off + 2] << 8 | buf[off + 3];
		if (marker === 225 && off + 10 <= buf.length) {
			const sig = off + 4;
			if (buf[sig] === 69 && buf[sig + 1] === 120 && buf[sig + 2] === 105 && buf[sig + 3] === 102 && buf[sig + 4] === 0 && buf[sig + 5] === 0) return sig + 6;
		}
		off += 2 + len;
	}
	return -1;
}
function startsWithAscii(buf, at, text) {
	if (at + text.length > buf.length) return false;
	for (let i = 0; i < text.length; i++) if (buf[at + i] !== text.charCodeAt(i)) return false;
	return true;
}
const u32be = (buf, at) => (buf[at] << 24 | buf[at + 1] << 16 | buf[at + 2] << 8 | buf[at + 3]) >>> 0;
/** A Fujifilm RAF keeps its EXIF in the preview JPEG whose offset sits,
*  big-endian, at byte 84 of the header. */
function rafExifBase(buf) {
	if (!startsWithAscii(buf, 0, "FUJIFILMCCD-RAW") || buf.length < 92) return -1;
	return jpegExifBase(buf, u32be(buf, 84));
}
/** Locate the TIFF header a format's EXIF lives in: byte 0 for TIFF and
*  TIFF-structured RAW, just past "Exif\0\0" in a JPEG APP1, or in a RAF's
*  preview JPEG. Returns -1 when there's no EXIF (a CR3 keeps several TIFFs;
*  see readExifSections). */
function findExifBase(buf) {
	if (buf.length < 4) return -1;
	const head = buf[0] << 8 | buf[1];
	if (head === 18761 || head === 19789) return 0;
	if (head === 65496) return jpegExifBase(buf, 0);
	return rafExifBase(buf);
}
/** The ISO BMFF boxes between `from` and `to`. A box running past the bytes
*  read is clamped, so a capped read still reaches the boxes it holds. */
function boxes(buf, from, to) {
	const out = [];
	let off = from;
	while (off + 8 <= to) {
		let size = u32be(buf, off);
		let header = 8;
		if (size === 1) {
			if (off + 16 > to) break;
			size = u32be(buf, off + 8) * 2 ** 32 + u32be(buf, off + 12);
			header = 16;
		} else if (size === 0) size = to - off;
		if (size < header) break;
		const type = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
		out.push({
			type,
			start: off + header,
			end: Math.min(off + size, to)
		});
		off += size;
	}
	return out;
}
const CANON_UUID = [
	133,
	192,
	182,
	135,
	130,
	15,
	17,
	224,
	129,
	17,
	244,
	206,
	70,
	43,
	106,
	72
];
/** A Canon CR3 (ISO BMFF, brand "crx ") stores IFD0, the Exif IFD and the GPS
*  IFD as separate TIFFs in the CMT1, CMT2 and CMT4 boxes of moov's Canon uuid
*  box. Null when `buf` isn't a CR3. */
function cr3Sections(buf) {
	if (!startsWithAscii(buf, 4, "ftyp") || !startsWithAscii(buf, 8, "crx ")) return null;
	const out = [];
	const moov = boxes(buf, 0, buf.length).find((b) => b.type === "moov");
	if (!moov) return out;
	const canon = boxes(buf, moov.start, moov.end).find((b) => b.type === "uuid" && CANON_UUID.every((v, i) => buf[b.start + i] === v));
	if (!canon) return out;
	const slots = {
		CMT1: "IFD0",
		CMT2: "Exif",
		CMT4: "GPS"
	};
	for (const b of boxes(buf, canon.start + CANON_UUID.length, canon.end)) {
		const ifd = slots[b.type];
		if (!ifd) continue;
		const tiff = parseTiff(buf.subarray(b.start, b.end), 0);
		if (!tiff) continue;
		out.push({
			ifd,
			node: tiff.ifd0,
			little: tiff.little
		});
		if (ifd === "Exif" && tiff.ifd0.interop) out.push({
			ifd: "Interop",
			node: tiff.ifd0.interop,
			little: tiff.little
		});
	}
	return out;
}
/** Every EXIF IFD in `buf`, for JPEG, TIFF, TIFF-structured RAW (NEF, ARW,
*  DNG, RW2, ORF…), Fujifilm RAF and Canon CR3. Empty when there is none. */
function readExifSections(buf) {
	const cr3 = cr3Sections(buf);
	if (cr3) return cr3;
	const base = findExifBase(buf);
	if (base < 0) return [];
	const tiff = parseTiff(buf, base, { rawMagic: true });
	if (!tiff) return [];
	const { ifd0, little } = tiff;
	const out = [{
		ifd: "IFD0",
		node: ifd0,
		little,
		...little && buf[base + 2] === 85 && buf[base + 3] === 0 ? { dialect: "panasonic" } : {}
	}];
	if (ifd0.exif) out.push({
		ifd: "Exif",
		node: ifd0.exif,
		little
	});
	if (ifd0.gps) out.push({
		ifd: "GPS",
		node: ifd0.gps,
		little
	});
	const interop = ifd0.interop ?? ifd0.exif?.interop;
	if (interop) out.push({
		ifd: "Interop",
		node: interop,
		little
	});
	if (ifd0.next) out.push({
		ifd: "IFD1",
		node: ifd0.next,
		little
	});
	return out;
}
const TYPE_NAME = {
	1: "BYTE",
	2: "ASCII",
	3: "SHORT",
	4: "LONG",
	5: "RATIONAL",
	6: "SBYTE",
	7: "UNDEFINED",
	8: "SSHORT",
	9: "SLONG",
	10: "SRATIONAL",
	11: "FLOAT",
	12: "DOUBLE"
};
const BASE_TAGS = {
	254: "NewSubfileType",
	255: "SubfileType",
	256: "ImageWidth",
	257: "ImageLength",
	258: "BitsPerSample",
	259: "Compression",
	262: "PhotometricInterpretation",
	263: "Thresholding",
	266: "FillOrder",
	269: "DocumentName",
	270: "ImageDescription",
	271: "Make",
	272: "Model",
	273: "StripOffsets",
	274: "Orientation",
	277: "SamplesPerPixel",
	278: "RowsPerStrip",
	279: "StripByteCounts",
	280: "MinSampleValue",
	281: "MaxSampleValue",
	282: "XResolution",
	283: "YResolution",
	284: "PlanarConfiguration",
	296: "ResolutionUnit",
	301: "TransferFunction",
	305: "Software",
	306: "DateTime",
	315: "Artist",
	316: "HostComputer",
	317: "Predictor",
	318: "WhitePoint",
	319: "PrimaryChromaticities",
	320: "ColorMap",
	322: "TileWidth",
	323: "TileLength",
	324: "TileOffsets",
	325: "TileByteCounts",
	330: "SubIFDs",
	338: "ExtraSamples",
	339: "SampleFormat",
	513: "ThumbnailOffset",
	514: "ThumbnailLength",
	529: "YCbCrCoefficients",
	530: "YCbCrSubSampling",
	531: "YCbCrPositioning",
	532: "ReferenceBlackWhite",
	700: "XMP",
	18246: "Rating",
	18249: "RatingPercent",
	33421: "CFARepeatPatternDim",
	33422: "CFAPattern",
	33432: "Copyright",
	33723: "IPTC-NAA",
	34377: "PhotoshopSettings",
	34665: "ExifIFD",
	34675: "ICCProfile",
	34853: "GPSIFD",
	37398: "TIFF-EPStandardID",
	37399: "SensingMethod",
	40965: "InteropIFD",
	50341: "PrintIM",
	50706: "DNGVersion",
	50707: "DNGBackwardVersion",
	50708: "UniqueCameraModel",
	50709: "LocalizedCameraModel",
	50710: "CFAPlaneColor",
	50711: "CFALayout",
	50712: "LinearizationTable",
	50713: "BlackLevelRepeatDim",
	50714: "BlackLevel",
	50717: "WhiteLevel",
	50718: "DefaultScale",
	50719: "DefaultCropOrigin",
	50720: "DefaultCropSize",
	50721: "ColorMatrix1",
	50722: "ColorMatrix2",
	50723: "CameraCalibration1",
	50724: "CameraCalibration2",
	50727: "AnalogBalance",
	50728: "AsShotNeutral",
	50730: "BaselineExposure",
	50731: "BaselineNoise",
	50732: "BaselineSharpness",
	50734: "LinearResponseLimit",
	50735: "CameraSerialNumber",
	50736: "DNGLensInfo",
	50738: "AntiAliasStrength",
	50740: "DNGPrivateData",
	50778: "CalibrationIlluminant1",
	50779: "CalibrationIlluminant2",
	50829: "ActiveArea",
	50936: "ProfileName",
	50941: "ProfileEmbedPolicy",
	50964: "ForwardMatrix1",
	50965: "ForwardMatrix2"
};
const EXIF_TAGS = {
	33434: "ExposureTime",
	33437: "FNumber",
	34850: "ExposureProgram",
	34852: "SpectralSensitivity",
	34855: "ISO",
	34856: "OECF",
	34864: "SensitivityType",
	34865: "StandardOutputSensitivity",
	34866: "RecommendedExposureIndex",
	34867: "ISOSpeed",
	36864: "ExifVersion",
	36867: "DateTimeOriginal",
	36868: "DateTimeDigitized",
	36880: "OffsetTime",
	36881: "OffsetTimeOriginal",
	36882: "OffsetTimeDigitized",
	37121: "ComponentsConfiguration",
	37122: "CompressedBitsPerPixel",
	37377: "ShutterSpeedValue",
	37378: "ApertureValue",
	37379: "BrightnessValue",
	37380: "ExposureBias",
	37381: "MaxApertureValue",
	37382: "SubjectDistance",
	37383: "MeteringMode",
	37384: "LightSource",
	37385: "Flash",
	37386: "FocalLength",
	37396: "SubjectArea",
	37500: "MakerNote",
	37510: "UserComment",
	37520: "SubSecTime",
	37521: "SubSecTimeOriginal",
	37522: "SubSecTimeDigitized",
	37888: "AmbientTemperature",
	37889: "Humidity",
	37890: "Pressure",
	37891: "WaterDepth",
	37892: "Acceleration",
	37893: "CameraElevationAngle",
	40960: "FlashpixVersion",
	40961: "ColorSpace",
	40962: "PixelXDimension",
	40963: "PixelYDimension",
	40964: "RelatedSoundFile",
	40965: "InteropIFD",
	41483: "FlashEnergy",
	41486: "FocalPlaneXResolution",
	41487: "FocalPlaneYResolution",
	41488: "FocalPlaneResolutionUnit",
	41492: "SubjectLocation",
	41493: "ExposureIndex",
	41495: "SensingMethod",
	41728: "FileSource",
	41729: "SceneType",
	41730: "CFAPattern",
	41985: "CustomRendered",
	41986: "ExposureMode",
	41987: "WhiteBalance",
	41988: "DigitalZoomRatio",
	41989: "FocalLengthIn35mm",
	41990: "SceneCaptureType",
	41991: "GainControl",
	41992: "Contrast",
	41993: "Saturation",
	41994: "Sharpness",
	41995: "DeviceSettingDescription",
	41996: "SubjectDistanceRange",
	42016: "ImageUniqueID",
	42032: "CameraOwnerName",
	42033: "BodySerialNumber",
	42034: "LensInfo",
	42035: "LensMake",
	42036: "LensModel",
	42037: "LensSerialNumber",
	42080: "CompositeImage",
	42081: "SourceImageCount",
	42082: "SourceExposureTimes",
	42240: "Gamma"
};
const GPS_TAGS = {
	0: "GPSVersionID",
	1: "GPSLatitudeRef",
	2: "GPSLatitude",
	3: "GPSLongitudeRef",
	4: "GPSLongitude",
	5: "GPSAltitudeRef",
	6: "GPSAltitude",
	7: "GPSTimeStamp",
	8: "GPSSatellites",
	9: "GPSStatus",
	10: "GPSMeasureMode",
	11: "GPSDOP",
	12: "GPSSpeedRef",
	13: "GPSSpeed",
	14: "GPSTrackRef",
	15: "GPSTrack",
	16: "GPSImgDirectionRef",
	17: "GPSImgDirection",
	18: "GPSMapDatum",
	19: "GPSDestLatitudeRef",
	20: "GPSDestLatitude",
	21: "GPSDestLongitudeRef",
	22: "GPSDestLongitude",
	23: "GPSDestBearingRef",
	24: "GPSDestBearing",
	25: "GPSDestDistanceRef",
	26: "GPSDestDistance",
	27: "GPSProcessingMethod",
	28: "GPSAreaInformation",
	29: "GPSDateStamp",
	30: "GPSDifferential",
	31: "GPSHPositioningError"
};
const INTEROP_TAGS = {
	1: "InteroperabilityIndex",
	2: "InteroperabilityVersion",
	4096: "RelatedImageFileFormat",
	4097: "RelatedImageWidth",
	4098: "RelatedImageLength"
};
const PANASONIC_TAGS = {
	1: "PanasonicRawVersion",
	2: "SensorWidth",
	3: "SensorHeight",
	4: "SensorTopBorder",
	5: "SensorLeftBorder",
	6: "SensorBottomBorder",
	7: "SensorRightBorder",
	8: "SamplesPerPixel",
	9: "CFAPattern",
	10: "BitsPerSample",
	11: "Compression",
	14: "LinearityLimitRed",
	15: "LinearityLimitGreen",
	16: "LinearityLimitBlue",
	17: "RedBalance",
	18: "BlueBalance",
	19: "WBInfo",
	23: "ISO",
	24: "HighISOMultiplierRed",
	25: "HighISOMultiplierGreen",
	26: "HighISOMultiplierBlue",
	27: "NoiseReductionParams",
	28: "BlackLevelRed",
	29: "BlackLevelGreen",
	30: "BlackLevelBlue",
	36: "WBRedLevel",
	37: "WBGreenLevel",
	38: "WBBlueLevel",
	39: "WBInfo2",
	45: "RawFormat",
	46: "JpgFromRaw",
	47: "CropTop",
	48: "CropLeft",
	49: "CropBottom",
	50: "CropRight",
	55: "ISO",
	280: "RawDataOffset",
	281: "DistortionInfo",
	284: "Gamma",
	288: "CameraIFD",
	289: "Multishot",
	295: "JpgFromRaw2"
};
const panasonicPrivate = (tag) => tag < 254 || tag >= 280 && tag <= 295;
/** The tag's name in the IFD it sits in, or "Tag 0x…". */
function tagName(ifd, tag, dialect) {
	return (dialect === "panasonic" && ifd === "IFD0" && panasonicPrivate(tag) ? PANASONIC_TAGS[tag] : ifd === "GPS" ? GPS_TAGS[tag] : ifd === "Interop" ? INTEROP_TAGS[tag] : ifd === "Exif" ? EXIF_TAGS[tag] ?? BASE_TAGS[tag] : BASE_TAGS[tag] ?? EXIF_TAGS[tag]) ?? `Tag 0x${tag.toString(16).padStart(4, "0")}`;
}
/** Embedded blobs shown by size rather than as a hex run. */
const BLOB_TAGS = {
	700: "XMP packet",
	33723: "IPTC-IIM",
	34377: "Photoshop data",
	34675: "ICC profile",
	37500: "maker note",
	50341: "PrintIM"
};
const PANASONIC_BLOBS = {
	46: "JPEG preview",
	295: "JPEG preview"
};
/** UNDEFINED tags whose bytes are a version in ASCII digits, such as "0231". */
const VERSION_TAGS = /* @__PURE__ */ new Set([
	"ExifVersion",
	"FlashpixVersion",
	"InteroperabilityVersion",
	"PanasonicRawVersion"
]);
const printable = (b) => b.length > 0 && b.every((x) => x >= 32 && x <= 126);
const TAG_USER_COMMENT = 37510;
/** Byte runs longer than this show by size, with their head in the tooltip. */
const INLINE_BYTES = 16;
const DETAIL_BYTES = 32;
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(" ");
function asciiText(b) {
	let end = b.length;
	while (end > 0 && b[end - 1] === 0) end--;
	return new TextDecoder("utf-8").decode(b.subarray(0, end)).trim();
}
/** UserComment's text after its 8-byte character-code prefix, or null when
*  the prefix names a code this doesn't read (JIS). */
function userComment(b, little) {
	if (b.length < 8) return null;
	const code = String.fromCharCode(...b.subarray(0, 8));
	const body = b.subarray(8);
	if (code === "ASCII\0\0\0" || code === "\0".repeat(8)) return asciiText(body);
	if (code === "UNICODE\0") {
		const even = body.subarray(0, body.length - body.length % 2);
		return new TextDecoder(little ? "utf-16le" : "utf-16be").decode(even).replace(/\0+$/, "").trim();
	}
	return null;
}
function formatValue(t, little, ifd, dialect) {
	const b = t.bytes;
	if (!b) return { value: t.tag === 273 || t.tag === 513 ? "(image data)" : "" };
	const blob = dialect === "panasonic" && ifd === "IFD0" && PANASONIC_BLOBS[t.tag] || BLOB_TAGS[t.tag];
	if (blob) return { value: `(${blob}, ${t.count} bytes)` };
	if (t.tag === TAG_USER_COMMENT && t.type === 7) {
		const text = userComment(b, little);
		if (text !== null) return { value: text };
	}
	if (t.type === 7 && VERSION_TAGS.has(tagName(ifd, t.tag, dialect)) && printable(b.subarray(0, t.count))) return { value: asciiText(b.subarray(0, t.count)) };
	const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
	const cap = 16;
	const list = (out, n) => ({ value: out.join(", ") + (t.count > n ? " …" : "") });
	switch (t.type) {
		case 2: return { value: asciiText(b) };
		case 1:
		case 7:
			if (t.count <= INLINE_BYTES) return { value: hex(b.subarray(0, t.count)) };
			return {
				value: `(${t.count} bytes)`,
				detail: `${hex(b.subarray(0, DETAIL_BYTES))} …`
			};
		case 3:
		case 8: {
			const n = Math.min(t.count, cap);
			const out = [];
			for (let i = 0; i < n; i++) out.push(t.type === 8 ? dv.getInt16(i * 2, little) : dv.getUint16(i * 2, little));
			return list(out, n);
		}
		case 4:
		case 9: {
			const n = Math.min(t.count, cap);
			const out = [];
			for (let i = 0; i < n; i++) out.push(t.type === 9 ? dv.getInt32(i * 4, little) : dv.getUint32(i * 4, little));
			return list(out, n);
		}
		case 5:
		case 10: {
			const n = Math.min(t.count, cap);
			const out = [];
			for (let i = 0; i < n; i++) {
				const num = t.type === 10 ? dv.getInt32(i * 8, little) : dv.getUint32(i * 8, little);
				const den = t.type === 10 ? dv.getInt32(i * 8 + 4, little) : dv.getUint32(i * 8 + 4, little);
				out.push(den === 0 ? `${num}/0` : Number.isInteger(num / den) ? `${num / den}` : `${num}/${den}`);
			}
			return list(out, n);
		}
		default: return { value: `(${TYPE_NAME[t.type] ?? t.type} ×${t.count})` };
	}
}
/** Decode every kept tag from `buf` into a grouped, human-readable list. */
function readAllTags(buf) {
	const out = [];
	for (const { ifd, node, little, dialect } of readExifSections(buf)) {
		const rows = node.tags.map((t) => ({
			ifd,
			tag: t.tag,
			name: tagName(ifd, t.tag, dialect),
			...formatValue(t, little, ifd, dialect)
		})).sort((a, b) => a.tag - b.tag);
		out.push(...rows);
	}
	return out;
}

//#endregion
//#region src/rename/subsec.ts
const TAG_SUBSEC = 37520;
const TAG_SUBSEC_ORIGINAL = 37521;
const TAG_SUBSEC_DIGITIZED = 37522;
const SCAN_BYTES = 1 << 20;
/** The subsecond digit string for the capture moment, preferring the tag that
*  pairs with DateTimeOriginal (which the date tokens render). "" when the
*  buffer has none — including truncated or non-EXIF bytes. */
function extractSubsec(buf) {
	try {
		const exif = readExifSections(buf).find((s) => s.ifd === "Exif")?.node;
		if (!exif) return "";
		return getAscii(exif, TAG_SUBSEC_ORIGINAL) ?? getAscii(exif, TAG_SUBSEC_DIGITIZED) ?? getAscii(exif, TAG_SUBSEC) ?? "";
	} catch {
		return "";
	}
}
const cache = /* @__PURE__ */ new Map();
/** Read-only view of everything harvested so far, keyed by photo id — pass it
*  to planRename/renderTemplate. */
function subsecMap() {
	return cache;
}
/** The photos still needing a harvest before their {subsec} can resolve.
*  Virtual copies are excluded: the planner skips them anyway. */
function missingSubsec(photos) {
	return photos.filter((p) => !p.copyOf && !cache.has(p.id));
}
async function readSubsec(photo) {
	try {
		const handle = photo.fileHandle ?? await photo.directoryHandle?.getFileHandle(photo.filename);
		if (!handle) return "";
		const file = await handle.getFile();
		return extractSubsec(new Uint8Array(await file.slice(0, SCAN_BYTES).arrayBuffer()));
	} catch {
		return "";
	}
}
const HARVEST_CONCURRENCY = 8;
/** Fill the cache for `photos`. Files without subsecond EXIF cache "" so they
*  are only ever read once. */
async function harvestSubsec(photos) {
	const queue = [...photos];
	const worker = async () => {
		for (let p = queue.shift(); p; p = queue.shift()) cache.set(p.id, await readSubsec(p));
	};
	await Promise.all(Array.from({ length: HARVEST_CONCURRENCY }, worker));
}

//#endregion
//#region src/text.ts
/** The English text, its placeholders filled; one with no value stays as written. */
const english = (key, values) => key.replace(/\{(\w+)\}/g, (token, name) => values?.[name] === void 0 ? token : String(values[name]));

//#endregion
//#region src/metadata/model.ts
/** `edits` for one photo of a batch: {tokens} in its text fields resolved for
*  `photo` at position `index`, and the result trimmed. EXIF readers trim text
*  tags, so an edge space would make the file, its read-back check and the
*  catalogue disagree; a token resolving to nothing at either end leaves one.
*  Keywords and copyright status stay literal. */
function expandEdits(edits, photo, index) {
	const resolve = (s) => expandTokens(s, photo, index).trim();
	const expand = (s) => s === void 0 ? void 0 : resolve(s);
	const out = { ...edits };
	if (edits.artist !== void 0) out.artist = expand(edits.artist);
	if (edits.copyright !== void 0) out.copyright = expand(edits.copyright);
	if (edits.description !== void 0) out.description = expand(edits.description);
	if (edits.iptc) {
		const iptc = {};
		for (const [key, value] of Object.entries(edits.iptc)) iptc[key] = key === "copyrightStatus" ? value : resolve(value);
		out.iptc = iptc;
	}
	return out;
}
const pad2 = (n) => n < 10 ? "0" + n : String(n);
/** Format a Date as EXIF "YYYY:MM:DD HH:MM:SS" in local time. */
function formatExifDate(d) {
	return `${d.getFullYear()}:${pad2(d.getMonth() + 1)}:${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
const DATE_INPUT = /^(\d{4})\D(\d{1,2})\D(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/;
/** Why a typed capture time can't be written, or null when it can (or is blank). */
function dateInputError(s) {
	if (s.trim() === "" || toExifDate(s) !== null) return null;
	return DATE_INPUT.test(s.trim()) ? "That date or time doesn't exist. Check the month, day, hours, minutes and seconds." : "Use the form YYYY:MM:DD HH:MM:SS.";
}
/** A typed capture time in the EXIF, ISO or datetime-local form, as EXIF
*  "YYYY:MM:DD HH:MM:SS"; null unless every part is a real calendar value.
*  Checked in UTC, where no wall-clock time is skipped by a daylight-saving
*  change: `new Date` alone rolls month 13 or 30 February into a later date. */
function toExifDate(s) {
	const m = s.trim().match(DATE_INPUT);
	if (!m) return null;
	const [y, mo, d, h, mi, se] = [
		+m[1],
		+m[2],
		+m[3],
		+m[4],
		+m[5],
		m[6] ? +m[6] : 0
	];
	const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, se));
	return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d && dt.getUTCHours() === h && dt.getUTCMinutes() === mi && dt.getUTCSeconds() === se ? `${y}:${pad2(mo)}:${pad2(d)} ${pad2(h)}:${pad2(mi)}:${pad2(se)}` : null;
}
/** Parse EXIF "YYYY:MM:DD HH:MM:SS" to a Date, or null. */
function parseExifDate(s) {
	if (!s) return null;
	const m = s.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
	if (!m) return null;
	const [, y, mo, d, h, mi, se] = m;
	const dt = new Date(+y, +mo - 1, +d, +h, +mi, +se);
	return Number.isNaN(dt.getTime()) ? null : dt;
}
/** Resolve the DateOp to a concrete "YYYY:MM:DD HH:MM:SS" for one photo, or
*  null when there's nothing to write (no-op, or a shift with no base time). */
function resolveDate(op, photo) {
	if (op.kind === "none") return null;
	if (op.kind === "set") return op.value || null;
	const base = parseExifDate(photo.exif.dateTimeOriginal);
	if (!base) return null;
	return formatExifDate(new Date(base.getTime() + op.seconds * 1e3));
}
const LATITUDE = {
	label: "Latitude",
	min: 0,
	max: 90
};
const LONGITUDE = {
	label: "Longitude",
	min: 0,
	max: 180
};
const SHIFT_HOURS = {
	label: "Hours",
	min: 0,
	max: 72
};
const SHIFT_MINUTES = {
	label: "Minutes",
	min: 0,
	max: 59
};
/** A message for each value outside its range. */
function rangeErrors(fields, t = english) {
	return fields.filter(([r, v]) => !(v >= r.min && v <= r.max)).map(([r]) => t("{label} must be between {min} and {max}.", {
		label: t(r.label),
		min: r.min,
		max: r.max
	}));
}
/** Why `edits` can't be written as coordinates, or null when they can. */
function coordinateError(edits) {
	if (edits.gpsLat === void 0 && edits.gpsLon === void 0) return null;
	const signed = (r) => ({
		...r,
		min: -r.max
	});
	return rangeErrors([[signed(LATITUDE), edits.gpsLat ?? NaN], [signed(LONGITUDE), edits.gpsLon ?? NaN]])[0] ?? null;
}
/** Decimal degrees → [deg, min, sec] rationals + hemisphere ref char. */
function decimalToDms(value, positive, negative) {
	const ref = value < 0 ? negative : positive;
	const milli = Math.round(Math.abs(value) * 36e5);
	return {
		ref,
		pairs: [
			[Math.floor(milli / 36e5), 1],
			[Math.floor(milli % 36e5 / 6e4), 1],
			[milli % 6e4, 1e3]
		]
	};
}
/** Current editable values for a photo, for prefill in the single-photo case. */
function currentMeta(photo) {
	const e = photo.exif;
	const meta = {
		artist: e.artist ?? "",
		copyright: e.copyright ?? "",
		description: e.imageDescription ?? "",
		keywords: photo.keywords ?? []
	};
	if (e.gpsLatitude != null) meta.gpsLat = e.gpsLatitude;
	if (e.gpsLongitude != null) meta.gpsLon = e.gpsLongitude;
	return meta;
}

//#endregion
//#region src/metadata/jpeg.ts
const EXIF_SIG = [
	69,
	120,
	105,
	102,
	0,
	0
];
const XMP_SIG = ascii("http://ns.adobe.com/xap/1.0/\0");
const PHOTOSHOP_SIG = ascii("Photoshop 3.0\0");
const IRB_SIG = ascii("8BIM");
const IRB_IPTC = 1028;
function ascii(s) {
	return [...s].map((c) => c.charCodeAt(0));
}
function startsWith(buf, at, sig) {
	if (at + sig.length > buf.length) return false;
	return sig.every((b, i) => buf[at + i] === b);
}
/** The segments before the scan. With `lenient`, a segment running past the
*  end of `buf` (a head-of-file read) ends the walk instead of failing it. */
function parse(buf, lenient = false) {
	if (buf.length < 2 || buf[0] !== 255 || buf[1] !== 216) return null;
	const segments = [{
		marker: 216,
		raw: buf.subarray(0, 2),
		isExif: false,
		isXmp: false,
		isPhotoshop: false
	}];
	let off = 2;
	while (off + 4 <= buf.length) {
		if (buf[off] !== 255) return null;
		const marker = buf[off + 1];
		if (marker === 218 || marker === 217) break;
		const len = buf[off + 2] << 8 | buf[off + 3];
		const end = off + 2 + len;
		if (end > buf.length) {
			if (lenient) break;
			return null;
		}
		const payloadStart = off + 4;
		segments.push({
			marker,
			raw: buf.subarray(off, end),
			isExif: marker === 225 && startsWith(buf, payloadStart, EXIF_SIG),
			isXmp: marker === 225 && startsWith(buf, payloadStart, XMP_SIG),
			isPhotoshop: marker === 237 && startsWith(buf, payloadStart, PHOTOSHOP_SIG)
		});
		off = end;
	}
	return {
		segments,
		rest: buf.subarray(off)
	};
}
/** The embedded Exif TIFF bytes (past "Exif\0\0"), or null if there's none. */
function getExifTiff(buf) {
	const parts = parse(buf);
	if (!parts) return null;
	const seg = parts.segments.find((s) => s.isExif);
	if (!seg) return null;
	return seg.raw.subarray(4 + EXIF_SIG.length);
}
const MAX_APP1 = 65535;
/** Rebuild `buf` with its Exif APP1 replaced (or inserted) carrying `tiff`.
*  Throws if the TIFF is too large for a single APP1 segment (caller falls back
*  to a sidecar) or if the JPEG can't be parsed. */
function writeExifIntoJpeg(buf, tiff) {
	const parts = parse(buf);
	if (!parts) throw new Error("Not a parseable JPEG.");
	const segLen = EXIF_SIG.length + tiff.length + 2;
	if (segLen > MAX_APP1) throw new Error("EXIF block exceeds the 64 KB JPEG segment limit.");
	const app1 = new Uint8Array(2 + segLen);
	app1[0] = 255;
	app1[1] = 225;
	app1[2] = segLen >> 8 & 255;
	app1[3] = segLen & 255;
	app1.set(EXIF_SIG, 4);
	app1.set(tiff, 4 + EXIF_SIG.length);
	const kept = parts.segments.filter((s) => !s.isExif);
	const chunks = [
		kept[0].raw,
		app1,
		...kept.slice(1).map((s) => s.raw),
		parts.rest
	];
	const total = chunks.reduce((n, c) => n + c.length, 0);
	const out = new Uint8Array(total);
	let p = 0;
	for (const c of chunks) {
		out.set(c, p);
		p += c.length;
	}
	return out;
}
function segment(marker, payload) {
	const segLen = payload.length + 2;
	if (segLen > MAX_APP1) throw new Error("Metadata exceeds the 64 KB JPEG segment limit.");
	const out = new Uint8Array(2 + segLen);
	out[0] = 255;
	out[1] = marker;
	out[2] = segLen >> 8 & 255;
	out[3] = segLen & 255;
	out.set(payload, 4);
	return out;
}
function concat(chunks) {
	const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
	let p = 0;
	for (const c of chunks) {
		out.set(c, p);
		p += c.length;
	}
	return out;
}
/** A Photoshop image resource block holding `iim` as its IPTC resource: the
*  signature, the resource id, an empty Pascal name padded to even length, the
*  size, then the data padded to even length. */
function iptcResource(iim) {
	return concat([
		IRB_SIG,
		[
			4,
			4,
			0,
			0
		],
		[
			iim.length >>> 24 & 255,
			iim.length >>> 16 & 255,
			iim.length >>> 8 & 255,
			iim.length & 255
		],
		iim,
		iim.length & 1 ? [0] : []
	]);
}
/** `buf` with its XMP and Photoshop segments replaced by `xmp` and `iim`
*  (either may be empty, for none), placed after the JFIF/EXIF segments. Every
*  other segment and the scan are kept byte for byte. Throws when the JPEG
*  can't be parsed or a block is too big for one segment. */
function embedIptcInJpeg(buf, xmp, iim) {
	const parts = parse(buf);
	if (!parts) throw new Error("Not a parseable JPEG.");
	const added = [];
	if (xmp) added.push(segment(225, concat([XMP_SIG, new TextEncoder().encode(xmp)])));
	if (iim.length) added.push(segment(237, concat([PHOTOSHOP_SIG, iptcResource(iim)])));
	const kept = parts.segments.filter((s) => !s.isXmp && !s.isPhotoshop);
	let at = 1;
	while (at < kept.length && (kept[at].marker === 224 || kept[at].isExif)) at++;
	return concat([
		...kept.slice(0, at).map((s) => s.raw),
		...added,
		...kept.slice(at).map((s) => s.raw),
		parts.rest
	]);
}
/** The IPTC resource's bytes inside a Photoshop APP13 payload, or null. */
function iimFromPhotoshop(payload) {
	const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
	let off = PHOTOSHOP_SIG.length;
	while (off + 12 <= payload.length && startsWith(payload, off, IRB_SIG)) {
		const id = dv.getUint16(off + 4, false);
		const nameLen = payload[off + 6];
		const sizeAt = off + 6 + (nameLen + 2 & -2);
		if (sizeAt + 4 > payload.length) return null;
		const size = dv.getUint32(sizeAt, false);
		const dataAt = sizeAt + 4;
		if (dataAt + size > payload.length) return null;
		if (id === IRB_IPTC) return payload.subarray(dataAt, dataAt + size);
		off = dataAt + size + (size & 1);
	}
	return null;
}
/** The XMP packet and IPTC-IIM bytes embedded in a JPEG (or the head of one),
*  each null when absent. */
function readEmbeddedMeta(buf) {
	const parts = parse(buf, true);
	if (!parts) return {
		xmp: null,
		iim: null
	};
	const xmpSeg = parts.segments.find((s) => s.isXmp);
	const psSeg = parts.segments.find((s) => s.isPhotoshop);
	return {
		xmp: xmpSeg ? new TextDecoder().decode(xmpSeg.raw.subarray(4 + XMP_SIG.length)) : null,
		iim: psSeg ? iimFromPhotoshop(psSeg.raw.subarray(4)) : null
	};
}

//#endregion
//#region src/metadata/iptc.ts
const IPTC_FIELDS = [
	{
		key: "title",
		label: "Title",
		group: "content",
		xmp: "dc:title",
		form: "alt",
		iim: {
			dataset: 5,
			max: 64
		}
	},
	{
		key: "headline",
		label: "Headline",
		group: "content",
		xmp: "photoshop:Headline",
		form: "text",
		iim: {
			dataset: 105,
			max: 256
		}
	},
	{
		key: "captionWriter",
		label: "Caption writer",
		group: "content",
		xmp: "photoshop:CaptionWriter",
		form: "text",
		iim: {
			dataset: 122,
			max: 32
		}
	},
	{
		key: "copyrightStatus",
		label: "Copyright status",
		group: "rights",
		xmp: "xmpRights:Marked",
		form: "marked"
	},
	{
		key: "usageTerms",
		label: "Rights usage terms",
		group: "rights",
		xmp: "xmpRights:UsageTerms",
		form: "alt",
		multiline: true
	},
	{
		key: "webStatement",
		label: "Copyright info URL",
		group: "rights",
		xmp: "xmpRights:WebStatement",
		form: "text"
	},
	{
		key: "credit",
		label: "Credit line",
		group: "rights",
		xmp: "photoshop:Credit",
		form: "text",
		iim: {
			dataset: 110,
			max: 32
		}
	},
	{
		key: "source",
		label: "Source",
		group: "rights",
		xmp: "photoshop:Source",
		form: "text",
		iim: {
			dataset: 115,
			max: 32
		}
	},
	{
		key: "authorsPosition",
		label: "Creator's job title",
		group: "rights",
		xmp: "photoshop:AuthorsPosition",
		form: "text",
		iim: {
			dataset: 85,
			max: 32
		}
	},
	{
		key: "sublocation",
		label: "Sublocation",
		group: "location",
		xmp: "Iptc4xmpCore:Location",
		form: "text",
		iim: {
			dataset: 92,
			max: 32
		}
	},
	{
		key: "city",
		label: "City",
		group: "location",
		xmp: "photoshop:City",
		form: "text",
		iim: {
			dataset: 90,
			max: 32
		}
	},
	{
		key: "state",
		label: "Province / state",
		group: "location",
		xmp: "photoshop:State",
		form: "text",
		iim: {
			dataset: 95,
			max: 32
		}
	},
	{
		key: "country",
		label: "Country",
		group: "location",
		xmp: "photoshop:Country",
		form: "text",
		iim: {
			dataset: 101,
			max: 64
		}
	},
	{
		key: "countryCode",
		label: "Country code",
		group: "location",
		xmp: "Iptc4xmpCore:CountryCode",
		form: "text",
		iim: {
			dataset: 100,
			max: 3
		}
	},
	{
		key: "jobId",
		label: "Job ID",
		group: "workflow",
		xmp: "photoshop:TransmissionReference",
		form: "text",
		iim: {
			dataset: 103,
			max: 32
		}
	},
	{
		key: "instructions",
		label: "Instructions",
		group: "workflow",
		xmp: "photoshop:Instructions",
		form: "text",
		iim: {
			dataset: 40,
			max: 256
		},
		multiline: true
	}
];
const IPTC_GROUPS = [
	{
		value: "content",
		label: "Content"
	},
	{
		value: "rights",
		label: "Rights"
	},
	{
		value: "location",
		label: "Location"
	},
	{
		value: "workflow",
		label: "Workflow"
	}
];
const COPYRIGHT_STATUS_OPTIONS = [
	{
		value: "",
		label: "Unknown"
	},
	{
		value: "copyrighted",
		label: "Copyrighted"
	},
	{
		value: "public",
		label: "Public domain"
	}
];
const TAG_MARKER = 28;
const DS_BYLINE = 80;
const DS_COPYRIGHT = 116;
const DS_CAPTION = 120;
const DS_KEYWORDS = 25;
const DS_CHARSET = 90;
const DS_RECORD_VERSION = 0;
const UTF8_ESCAPE = [
	27,
	37,
	71
];
/** UTF-8 bytes of `s`, cut to at most `max` bytes without splitting a character. */
function utf8Limited(s, max) {
	const bytes = new TextEncoder().encode(s);
	if (bytes.length <= max) return bytes;
	let end = max;
	while (end > 0 && (bytes[end] & 192) === 128) end--;
	return bytes.subarray(0, end);
}
function dataset(record, ds, value) {
	return [
		TAG_MARKER,
		record,
		ds,
		value.length >> 8 & 255,
		value.length & 255,
		...value
	];
}
/** IIM datasets for `meta`, UTF-8 declared, values cut to the IIM byte limits
*  (the XMP packet keeps the full text). Empty when nothing has a value. */
function buildIim(meta) {
	const out = [];
	const add = (ds, value, max) => {
		if (value) out.push(...dataset(2, ds, utf8Limited(value, max)));
	};
	add(DS_BYLINE, meta.artist, 32);
	add(DS_COPYRIGHT, meta.copyright, 128);
	add(DS_CAPTION, meta.description, 2e3);
	for (const k of meta.keywords ?? []) add(DS_KEYWORDS, k, 64);
	for (const f of IPTC_FIELDS) if (f.iim) add(f.iim.dataset, meta.iptc?.[f.key], f.iim.max);
	if (out.length === 0) return /* @__PURE__ */ new Uint8Array(0);
	const header = [...dataset(1, DS_CHARSET, new Uint8Array(UTF8_ESCAPE)), ...dataset(2, DS_RECORD_VERSION, new Uint8Array([0, 4]))];
	return new Uint8Array([...header, ...out]);
}
/** The fields buildIim writes, read back from raw IIM datasets. Values are
*  UTF-8 when record 1 declares it, else Windows-1252 (legacy writers). */
function parseIim(bytes) {
	const raw = [];
	let off = 0;
	while (off + 5 <= bytes.length && bytes[off] === TAG_MARKER) {
		const len = bytes[off + 3] << 8 | bytes[off + 4];
		if (len & 32768) break;
		const start = off + 5;
		if (start + len > bytes.length) break;
		raw.push({
			record: bytes[off + 1],
			ds: bytes[off + 2],
			value: bytes.subarray(start, start + len)
		});
		off = start + len;
	}
	const charset = raw.find((d) => d.record === 1 && d.ds === DS_CHARSET)?.value;
	const utf8 = !!charset && UTF8_ESCAPE.every((b, i) => charset[i] === b);
	const decoder = new TextDecoder(utf8 ? "utf-8" : "windows-1252");
	const text = (ds) => {
		const d = raw.find((r) => r.record === 2 && r.ds === ds);
		return d ? decoder.decode(d.value).trim() || void 0 : void 0;
	};
	const meta = {};
	const artist = text(DS_BYLINE);
	if (artist) meta.artist = artist;
	const copyright = text(DS_COPYRIGHT);
	if (copyright) meta.copyright = copyright;
	const description = text(DS_CAPTION);
	if (description) meta.description = description;
	const keywords = raw.filter((r) => r.record === 2 && r.ds === DS_KEYWORDS).map((r) => decoder.decode(r.value).trim()).filter(Boolean);
	if (keywords.length) meta.keywords = keywords;
	const iptc = {};
	for (const f of IPTC_FIELDS) {
		const v = f.iim ? text(f.iim.dataset) : void 0;
		if (v) iptc[f.key] = v;
	}
	if (Object.keys(iptc).length) meta.iptc = iptc;
	return meta;
}

//#endregion
//#region src/metadata/xmp.ts
const NS = {
	dc: "http://purl.org/dc/elements/1.1/",
	exif: "http://ns.adobe.com/exif/1.0/",
	xmp: "http://ns.adobe.com/xap/1.0/",
	photoshop: "http://ns.adobe.com/photoshop/1.0/",
	Iptc4xmpCore: "http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/",
	xmpRights: "http://ns.adobe.com/xap/1.0/rights/"
};
/** Namespaces every fresh packet declares, used or not. */
const BASE_PREFIXES = [
	"dc",
	"exif",
	"xmp"
];
const XMPTK = "Advanced EXIF Tools";
const RAW_EXT = /^(nef|cr2|cr3|crw|dng|arw|orf|raf|rw2|pef|srw|3fr|dcr|erf|kdc|mos|raw|nrw)$/i;
/** Adobe/Lightroom sidecar convention, shared with the XMP Tools extension:
*  DSC.ARW → DSC.xmp; IMG.JPG → IMG_jpg.xmp; extension-less → name.xmp. */
function sidecarName(imageFilename) {
	const dot = imageFilename.lastIndexOf(".");
	if (dot === -1) return `${imageFilename}.xmp`;
	const base = imageFilename.slice(0, dot);
	const ext = imageFilename.slice(dot + 1).toLowerCase();
	return RAW_EXT.test(ext) ? `${base}.xmp` : `${base}_${ext}.xmp`;
}
/** The pre-1.2 name (full filename + ".xmp"), still read for migration. */
function legacySidecarName(imageFilename) {
	return `${imageFilename}.xmp`;
}
/** True only for packets this extension created from scratch. darktable uses
*  the same legacy naming for its sidecars, so migration may delete a legacy
*  file only when this marker proves it is ours. */
function isOwnPacket(text) {
	return text.includes(`x:xmptk="${XMPTK}"`);
}
function esc(s) {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function unesc(s) {
	return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}
/** EXIF "YYYY:MM:DD HH:MM:SS" → XMP ISO "YYYY-MM-DDTHH:MM:SS". */
function exifDateToIso(s) {
	const m = s.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}:\d{2}:\d{2})/);
	return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}` : s;
}
/** Decimal degrees → XMP "DDD,MM.mmmmH" form. */
function decimalToXmp(value, positive, negative) {
	const ref = value < 0 ? negative : positive;
	const tenThousandths = Math.round(Math.abs(value) * 6e5);
	return `${Math.floor(tenThousandths / 6e5)},${(tenThousandths % 6e5 / 1e4).toFixed(4)}${ref}`;
}
/** Element serializations for each managed property that has a value. A key set
*  to null means "explicitly clear" (remove the property, write nothing). */
function managedElements(fields) {
	const { meta, date } = fields;
	const out = [];
	if (meta.artist !== void 0) out.push({
		tag: "dc:creator",
		xml: meta.artist ? `<dc:creator><rdf:Seq><rdf:li>${esc(meta.artist)}</rdf:li></rdf:Seq></dc:creator>` : null
	});
	if (meta.copyright !== void 0) out.push({
		tag: "dc:rights",
		xml: meta.copyright ? `<dc:rights><rdf:Alt><rdf:li xml:lang="x-default">${esc(meta.copyright)}</rdf:li></rdf:Alt></dc:rights>` : null
	});
	if (meta.description !== void 0) out.push({
		tag: "dc:description",
		xml: meta.description ? `<dc:description><rdf:Alt><rdf:li xml:lang="x-default">${esc(meta.description)}</rdf:li></rdf:Alt></dc:description>` : null
	});
	if (meta.keywords !== void 0) out.push({
		tag: "dc:subject",
		xml: meta.keywords.length ? `<dc:subject><rdf:Bag>${meta.keywords.map((k) => `<rdf:li>${esc(k)}</rdf:li>`).join("")}</rdf:Bag></dc:subject>` : null
	});
	if (date) out.push({
		tag: "exif:DateTimeOriginal",
		xml: `<exif:DateTimeOriginal>${esc(exifDateToIso(date))}</exif:DateTimeOriginal>`
	});
	if (meta.gpsLat !== void 0 && meta.gpsLon !== void 0) {
		out.push({
			tag: "exif:GPSLatitude",
			xml: `<exif:GPSLatitude>${decimalToXmp(meta.gpsLat, "N", "S")}</exif:GPSLatitude>`
		});
		out.push({
			tag: "exif:GPSLongitude",
			xml: `<exif:GPSLongitude>${decimalToXmp(meta.gpsLon, "E", "W")}</exif:GPSLongitude>`
		});
	}
	for (const f of IPTC_FIELDS) {
		const value = meta.iptc?.[f.key];
		if (value === void 0) continue;
		out.push({
			tag: f.xmp,
			xml: value ? iptcElement(f.xmp, f.form, value) : null
		});
	}
	return out;
}
function iptcElement(tag, form, value) {
	if (form === "alt") return `<${tag}><rdf:Alt><rdf:li xml:lang="x-default">${esc(value)}</rdf:li></rdf:Alt></${tag}>`;
	if (form === "marked") return `<${tag}>${value === "public" ? "False" : "True"}</${tag}>`;
	return `<${tag}>${esc(value)}</${tag}>`;
}
/** The known namespace prefixes the serialized elements use. */
function prefixesIn(elements) {
	const used = /* @__PURE__ */ new Set();
	for (const el of elements) for (const m of el.matchAll(/<([A-Za-z][\w-]*):/g)) if (NS[m[1]]) used.add(m[1]);
	return [...used];
}
function freshPacket(inner, used) {
	return `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>\n<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="${XMPTK}">\n <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">\n  <rdf:Description rdf:about=""\n${[...BASE_PREFIXES, ...used.filter((p) => !BASE_PREFIXES.includes(p))].map((p) => `    xmlns:${p}="${NS[p]}"`).join("\n")}>\n   ${inner}\n  </rdf:Description>\n </rdf:RDF>\n</x:xmpmeta>\n<?xpacket end="w"?>`;
}
/** Produce updated XMP text carrying `fields`, preserving foreign properties in
*  an existing packet. */
function upsertXmp(existing, fields) {
	const managed = managedElements(fields);
	const additions = managed.filter((m) => m.xml).map((m) => m.xml);
	if (!existing || !/<rdf:Description[\s>]/.test(existing)) return freshPacket(additions.join("\n   "), prefixesIn(additions));
	let text = existing;
	text = text.replace(/<rdf:Description\b([^>]*?)\/\s*>/, "<rdf:Description$1></rdf:Description>");
	for (const m of managed) {
		text = text.replace(new RegExp(`\\s*<${m.tag}(?=[\\s>])[\\s\\S]*?<\\/${m.tag}>`, "g"), "");
		text = text.replace(new RegExp(`\\s*<${m.tag}(?=[\\s/])[^>]*/>`, "g"), "");
		text = text.replace(new RegExp(`\\s+${m.tag}="[^"]*"`, "g"), "");
	}
	const used = prefixesIn(additions);
	text = text.replace(/<rdf:Description\b([^>]*)>/, (_full, attrs) => {
		let a = attrs;
		if (!/xmlns:dc=/.test(a)) a += ` xmlns:dc="${NS.dc}"`;
		for (const p of used) if (!a.includes(`xmlns:${p}=`)) a += ` xmlns:${p}="${NS[p]}"`;
		return `<rdf:Description${a}>`;
	});
	const insertion = additions.length ? `   ${additions.join("\n   ")}\n  ` : "";
	return text.replace(/<\/rdf:Description>/, () => `${insertion}</rdf:Description>`);
}
/** A property's value: the first rdf:li of an Alt/Seq/Bag, the element's own
*  text, or the attribute form. Undefined when absent or empty. */
function readProp(xmp, tag) {
	const block = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xmp);
	if (block) {
		const li = /<rdf:li(?:\s[^>]*)?>([\s\S]*?)<\/rdf:li>/.exec(block[1]);
		const v = unesc((li ? li[1] : block[1].includes("<") ? "" : block[1]).trim());
		if (v) return v;
	}
	const attr = new RegExp(`\\s${tag}="([^"]*)"`).exec(xmp);
	return attr && unesc(attr[1].trim()) || void 0;
}
function readIptcProps(xmp) {
	const out = {};
	for (const f of IPTC_FIELDS) {
		const v = readProp(xmp, f.xmp);
		if (!v) continue;
		if (f.form !== "marked") out[f.key] = v;
		else if (/^true$/i.test(v)) out[f.key] = "copyrighted";
		else if (/^false$/i.test(v)) out[f.key] = "public";
	}
	return out;
}
function bagItems(xmp, tag) {
	const block = new RegExp(`<${tag}[\\s\\S]*?>([\\s\\S]*?)</${tag}>`).exec(xmp);
	if (!block) return [];
	const items = [];
	const re = /<rdf:li(?:\s[^>]*)?>([\s\S]*?)<\/rdf:li>/g;
	let m;
	while (m = re.exec(block[1])) {
		const v = unesc(m[1].trim());
		if (v) items.push(v);
	}
	return items;
}
/** XMP "DDD,MM.mmmmH" or "DDD,MM,SSH" GPS coordinate → signed decimal degrees. */
function xmpGpsToDecimal(value) {
	const m = value.trim().match(/^(\d+),(\d+(?:\.\d+)?)(?:,(\d+(?:\.\d+)?))?\s*([NSEW])$/i);
	if (!m) return void 0;
	const deg = Number(m[1]) + Number(m[2]) / 60 + (m[3] ? Number(m[3]) / 3600 : 0);
	return /^[SW]$/i.test(m[4]) ? -deg : deg;
}
/** Parse the fields we manage out of an XMP sidecar's text. */
function readXmp(text) {
	const meta = {};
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
	const coord = (tag) => {
		const el = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text) ?? new RegExp(`\\s${tag}="([^"]*)"`).exec(text);
		return el ? xmpGpsToDecimal(unesc(el[1])) : void 0;
	};
	const lat = coord("exif:GPSLatitude");
	const lon = coord("exif:GPSLongitude");
	if (lat !== void 0 && lon !== void 0) {
		meta.gpsLat = lat;
		meta.gpsLon = lon;
	}
	const out = { meta };
	const iso = /<exif:DateTimeOriginal>([\s\S]*?)<\/exif:DateTimeOriginal>/.exec(text) ?? new RegExp(`\\sexif:DateTimeOriginal="([^"]*)"`).exec(text);
	if (iso) {
		const v = unesc(iso[1].trim());
		const m = v.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2}:\d{2})/);
		out.date = m ? `${m[1]}:${m[2]}:${m[3]} ${m[4]}` : v;
	}
	return out;
}

//#endregion
//#region src/metadata/apply.ts
const IFD0_DESC = 270;
const IFD0_ARTIST = 315;
const IFD0_COPYRIGHT = 33432;
const IFD0_DATETIME = 306;
const EXIF_DTO = 36867;
const EXIF_DTD = 36868;
const GPS_LATREF = 1;
const GPS_LAT = 2;
const GPS_LONREF = 3;
const GPS_LON = 4;
const EXIF_MAKERNOTE = 37500;
/** Catalogue records stored per relocatePhotos call. */
const CATALOG_BATCH = 200;
function extOf(filename) {
	const i = filename.lastIndexOf(".");
	return i >= 0 ? filename.slice(i + 1).toLowerCase() : "";
}
function hasIptcEdit(edits) {
	return !!edits.iptc && Object.keys(edits.iptc).length > 0;
}
/** Whether anything outside the IPTC sidecar fields changes. */
function hasFileEdit(edits, dateStr) {
	return dateStr != null || edits.artist !== void 0 || edits.copyright !== void 0 || edits.description !== void 0 || edits.keywords !== void 0 || edits.gpsLat !== void 0 && edits.gpsLon !== void 0;
}
/** Mutate a parsed TIFF with the requested edits (excluding keywords, which
*  have no native EXIF tag and ride along in the catalogue / sidecar). */
function applyEditsToTiff(tiff, edits, dateStr) {
	if (edits.artist !== void 0) setAscii(tiff.ifd0, IFD0_ARTIST, edits.artist || void 0);
	if (edits.copyright !== void 0) setAscii(tiff.ifd0, IFD0_COPYRIGHT, edits.copyright || void 0);
	if (edits.description !== void 0) setAscii(tiff.ifd0, IFD0_DESC, edits.description || void 0);
	if (dateStr) {
		setAscii(tiff.ifd0, IFD0_DATETIME, dateStr);
		const exif = ensureExif(tiff);
		setAscii(exif, EXIF_DTO, dateStr);
		setAscii(exif, EXIF_DTD, dateStr);
	}
	if (edits.gpsLat !== void 0 && edits.gpsLon !== void 0) {
		const gps = ensureGps(tiff);
		const lat = decimalToDms(edits.gpsLat, "N", "S");
		const lon = decimalToDms(edits.gpsLon, "E", "W");
		setAscii(gps, GPS_LATREF, lat.ref);
		setRationals(gps, GPS_LAT, lat.pairs, tiff.little);
		setAscii(gps, GPS_LONREF, lon.ref);
		setRationals(gps, GPS_LON, lon.pairs, tiff.little);
	}
}
/** Confirm the edited string/date tags read back from freshly serialized bytes. */
function verifyTags(tiffBytes, edits, dateStr) {
	const t = parseTiff(tiffBytes, 0);
	if (!t) return false;
	const check = (node, tag, want) => !want || (getAscii(node, tag) ?? "") === want.trim();
	if (edits.artist && !check(t.ifd0, IFD0_ARTIST, edits.artist)) return false;
	if (edits.copyright && !check(t.ifd0, IFD0_COPYRIGHT, edits.copyright)) return false;
	if (edits.description && !check(t.ifd0, IFD0_DESC, edits.description)) return false;
	if (dateStr && getAscii(t.ifd0.exif, EXIF_DTO) !== dateStr) return false;
	return true;
}
function sameBytes(a, b) {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}
/** Deep-compare the external data blocks (strips/tiles/thumbnail) of two IFD
*  trees, in the same walk order the serializer used. */
function blocksIntact(a, b) {
	const collect = (n, out) => {
		if (n.blocks) out.push(...n.blocks);
		if (n.exif) collect(n.exif, out);
		if (n.gps) collect(n.gps, out);
		if (n.interop) collect(n.interop, out);
		if (n.next) collect(n.next, out);
	};
	const ba = [];
	const bb = [];
	collect(a, ba);
	collect(b, bb);
	return ba.length === bb.length && ba.every((block, i) => sameBytes(block, bb[i]));
}
/** Every tag id in an IFD tree, keyed by the IFD it sits in, as one string. */
function tagCensus(root) {
	const ids = [];
	const walk = (n, path) => {
		for (const t of n.tags) ids.push(`${path}:${t.tag}`);
		if (n.exif) walk(n.exif, `${path}.exif`);
		if (n.gps) walk(n.gps, `${path}.gps`);
		if (n.interop) walk(n.interop, `${path}.interop`);
		if (n.next) walk(n.next, `${path}.next`);
	};
	walk(root, "ifd0");
	return ids.sort().join(",");
}
/** Apply the edits to a parsed, non-complex TIFF and re-serialize it, throwing
*  (→ sidecar fallback) unless the rewrite re-parses, carries every tag across,
*  keeps any maker note at its offset and reads the edits back. */
function rewriteChecked(tiff, edits, dateStr) {
	const makerNote = tiff.ifd0.exif?.tags.find((t) => t.tag === EXIF_MAKERNOTE && t.at !== void 0);
	applyEditsToTiff(tiff, edits, dateStr);
	const out = serializeTiff(tiff, makerNote);
	const reparsed = parseTiff(out, 0);
	if (!reparsed || reparsed.complex) throw new Error("Rewritten EXIF failed to re-parse.");
	if (tagCensus(reparsed.ifd0) !== tagCensus(tiff.ifd0)) throw new Error("Rewritten EXIF lost tags.");
	if (makerNote) {
		const kept = reparsed.ifd0.exif?.tags.find((t) => t.tag === EXIF_MAKERNOTE);
		if (!(!!kept?.bytes && !!makerNote.bytes && kept.at === makerNote.at && sameBytes(kept.bytes, makerNote.bytes))) throw new Error("Maker note couldn't keep its position.");
	}
	if (!verifyTags(out, edits, dateStr)) throw new Error("EXIF verification failed.");
	return {
		out,
		reparsed
	};
}
/** In-place JPEG EXIF. Throws (→ sidecar fallback) if it can't be done safely,
*  including when an EXIF block is present but can't be read in full. */
function editJpeg(buf, edits, dateStr) {
	const existing = getExifTiff(buf);
	const parsed = existing ? parseTiff(existing, 0) : null;
	if (existing && !parsed) throw new Error("Existing EXIF couldn't be read.");
	if (parsed?.complex) throw new Error("EXIF layout too complex to rewrite in place.");
	return writeExifIntoJpeg(buf, rewriteChecked(parsed ?? {
		little: true,
		ifd0: { tags: [] },
		complex: false
	}, edits, dateStr).out);
}
/** In-place TIFF EXIF. Throws (→ sidecar fallback) for complex layouts or if the
*  round-trip validation (tags + untouched pixel blocks) doesn't hold. */
function editTiff(buf, edits, dateStr) {
	const tiff = parseTiff(buf, 0);
	if (!tiff) throw new Error("Not a parseable TIFF.");
	if (tiff.complex) throw new Error("TIFF layout too complex to rewrite in place.");
	const { out, reparsed } = rewriteChecked(tiff, edits, dateStr);
	if (!blocksIntact(tiff.ifd0, reparsed.ifd0)) throw new Error("Pixel data check failed.");
	return out;
}
async function writeBytes(handle, data) {
	const w = await handle.createWritable();
	await w.write(data);
	await w.close();
}
/** A missing file: the browser file API's NotFoundError, or ENOENT from the
*  desktop bridge, which keeps the errno only in the message. */
function isNotFound(e) {
	return e instanceof Error && (e.name === "NotFoundError" || /\bENOENT\b/.test(e.message));
}
/** The sidecar's text, or null when there is none. Any other read failure (a
*  locked file, a dropped share) throws: writing a fresh packet over a sidecar
*  we couldn't read would wipe another app's settings. On desktop a missing file
*  only fails in getFile(), so both steps sit in the one try. */
async function sidecarText(dir, name) {
	try {
		return await (await (await dir.getFileHandle(name)).getFile()).text();
	} catch (e) {
		if (isNotFound(e)) return null;
		const why = e instanceof Error ? e.message : String(e);
		throw new Error(`Couldn't read the existing ${name}, so it was left as it is (${why})`);
	}
}
/** Write the sidecar under the Adobe naming shared with the XMP Tools
*  extension (DSC.ARW → DSC.xmp), seeding from — and migrating away — the
*  pre-1.2 `<filename>.xmp` name. The legacy file is deleted only when its
*  packet is provably ours: darktable uses the same legacy naming, and its
*  sidecars are not ours to remove. Exported for the node test harness. */
async function writeSidecar(photo, edits, dateStr) {
	const dir = photo.directoryHandle;
	if (!dir) throw new Error("No folder handle for this photo.");
	const name = sidecarName(photo.filename);
	const legacyName = legacySidecarName(photo.filename);
	const existing = await sidecarText(dir, name);
	const legacy = name === legacyName ? null : await sidecarText(dir, legacyName);
	const text = upsertXmp(existing ?? legacy, {
		meta: edits,
		date: dateStr ?? void 0
	});
	await writeBytes(await dir.getFileHandle(name, { create: true }), new TextEncoder().encode(text));
	if (legacy !== null && isOwnPacket(legacy)) try {
		await dir.removeEntry(legacyName);
	} catch {}
}
/** Whether the folder lists an entry under exactly `name`. The desktop folder
*  answers getFileHandle for any name, so listing is the only exact test. */
async function hasEntry(dir, name) {
	for await (const entry of dir.keys()) if (entry === name) return true;
	return false;
}
/** Give a sidecar new letter case. A case-insensitive disk keeps a file's
*  case when it is rewritten, so the old entry is removed before the new name
*  is created, with the packet held in a temporary file meanwhile. */
async function recaseSidecar(dir, from, to, text) {
	const bytes = new TextEncoder().encode(text);
	const why = (e) => e instanceof Error ? e.message : String(e);
	const temp = `__aet_case_${Date.now().toString(36)}_${to}`;
	await writeBytes(await dir.getFileHandle(temp, { create: true }), bytes);
	try {
		await dir.removeEntry(from);
	} catch (e) {
		await dir.removeEntry(temp).catch(() => void 0);
		throw new Error(`${from} couldn't be renamed to ${to} (${why(e)})`);
	}
	try {
		await writeBytes(await dir.getFileHandle(to, { create: true }), bytes);
	} catch (e) {
		throw new Error(`${from} couldn't be renamed to ${to}, so its contents were left in ${temp} (${why(e)})`);
	}
	try {
		await dir.removeEntry(temp);
	} catch {}
}
/** Keep a renamed photo's .xmp sidecar beside it: DSC.ARW → DSC_r.ARW moves
*  DSC.xmp to DSC_r.xmp, and a legacy DSC.ARW.xmp of ours to DSC_r.ARW.xmp (a
*  foreign legacy sidecar is never touched). A sidecar still named by another
*  photo in the folder (`siblings`: DSC.ARW beside DSC.DNG) is copied, not
*  moved. A case-only rename re-cases the sidecar. One already at the new
*  name belongs to another file, so both are left as they are and this throws
*  for the caller to report. */
async function carrySidecar(dir, oldFilename, newFilename, siblings) {
	const moves = [{
		from: sidecarName(oldFilename),
		to: sidecarName(newFilename),
		ownOnly: false
	}];
	const legacyFrom = legacySidecarName(oldFilename);
	if (legacyFrom !== moves[0].from) moves.push({
		from: legacyFrom,
		to: legacySidecarName(newFilename),
		ownOnly: true
	});
	for (const { from, to, ownOnly } of moves) {
		if (from === to) continue;
		const text = await sidecarText(dir, from);
		if (text === null || ownOnly && !isOwnPacket(text)) continue;
		const shared = siblings.some((f) => sidecarName(f) === from || legacySidecarName(f) === from);
		const caseOnly = from.toLowerCase() === to.toLowerCase();
		if (caseOnly ? await hasEntry(dir, to) : await sidecarText(dir, to) !== null) throw new Error(`${to} already exists, so ${from} kept its name`);
		if (caseOnly && !shared) {
			await recaseSidecar(dir, from, to, text);
			continue;
		}
		await writeBytes(await dir.getFileHandle(to, { create: true }), new TextEncoder().encode(text));
		if (shared) continue;
		try {
			await dir.removeEntry(from);
		} catch (e) {
			throw new Error(`${from} was copied to ${to} but couldn't be removed (${e instanceof Error ? e.message : String(e)})`);
		}
	}
}
/** `current` with only the fields this tool edits changed on it. */
function withEdits(current, edits, dateStr) {
	const exif = { ...current.exif };
	if (edits.artist !== void 0) exif.artist = edits.artist || void 0;
	if (edits.copyright !== void 0) exif.copyright = edits.copyright || void 0;
	if (edits.description !== void 0) exif.imageDescription = edits.description || void 0;
	if (dateStr) exif.dateTimeOriginal = dateStr;
	if (edits.gpsLat !== void 0 && edits.gpsLon !== void 0) {
		exif.gpsLatitude = edits.gpsLat;
		exif.gpsLongitude = edits.gpsLon;
	}
	const updated = {
		...current,
		exif
	};
	if (edits.keywords !== void 0) updated.keywords = [...edits.keywords];
	return updated;
}
/** Reflect written edits into the catalogue so the grid/info update this session
*  and survive a reload. Each record is rebuilt from the store as it is now, so
*  a rating, flag or keyword changed while the files were written stays. */
async function updateCatalog(written) {
	if (written.length === 0) return;
	const store = api.stores.useCatalogStore.getState();
	const byId = new Map(written.map((w) => [w.id, w]));
	const updated = [];
	for (const p of store.photos) {
		const w = byId.get(p.id);
		if (w) updated.push(withEdits(p, w.edits, w.dateStr));
	}
	try {
		await store.relocatePhotos(updated);
	} catch (e) {
		for (const w of written) {
			w.result.ok = false;
			w.result.reason = e instanceof Error ? e.message : api.i18n.t("Catalogue update failed");
		}
	}
}
/** Apply `edits` + `dateOp` to each photo, returning a per-photo result. Text
*  fields' {tokens} resolve per photo, by its position in `targets`. IPTC
*  fields always go to the XMP sidecar, so an IPTC-only edit never rewrites a
*  JPEG or TIFF. */
async function applyMetadata(targets, edits, dateOp, onProgress) {
	const badCoordinates = coordinateError(edits);
	if (badCoordinates) throw new Error(badCoordinates);
	const results = [];
	let pending = [];
	let done = 0;
	for (const [index, photo] of targets.entries()) {
		onProgress?.({
			done,
			total: targets.length,
			current: photo.filename
		});
		const dateStr = resolveDate(dateOp, photo);
		const own = expandEdits(edits, photo, index);
		const fileEdit = hasFileEdit(own, dateStr);
		if (photo.copyOf) {
			results.push({
				id: photo.id,
				name: photo.filename,
				ok: false,
				mode: "sidecar",
				reason: api.i18n.t("Virtual copy (edit the original)")
			});
			done++;
			continue;
		}
		if (!fileEdit && !hasIptcEdit(own)) {
			const reason = dateOp.kind === "shift" ? api.i18n.t("no capture time to shift") : api.i18n.t("nothing to change");
			results.push({
				id: photo.id,
				name: photo.filename,
				ok: true,
				mode: "unchanged",
				reason
			});
			done++;
			continue;
		}
		if (!photo.fileHandle && !photo.directoryHandle) {
			results.push({
				id: photo.id,
				name: photo.filename,
				ok: false,
				mode: "sidecar",
				reason: api.i18n.t("No file handle")
			});
			done++;
			continue;
		}
		const ext = extOf(photo.filename);
		const inPlace = fileEdit && !!photo.fileHandle && [
			"jpg",
			"jpeg",
			"tif",
			"tiff"
		].includes(ext);
		let mode = inPlace ? "in-place" : "sidecar";
		let reason;
		let fellBack = false;
		try {
			let wroteFile = false;
			if (inPlace && photo.fileHandle) {
				const buf = new Uint8Array(await (await photo.fileHandle.getFile()).arrayBuffer());
				try {
					const out = ext === "jpg" || ext === "jpeg" ? editJpeg(buf, own, dateStr) : editTiff(buf, own, dateStr);
					await writeBytes(photo.fileHandle, out);
					wroteFile = true;
				} catch (e) {
					mode = "sidecar";
					fellBack = true;
					reason = e instanceof Error ? api.i18n.t("In-place unavailable: {message} — wrote sidecar", { message: e.message }) : api.i18n.t("Wrote sidecar");
					await writeSidecar(photo, own, dateStr);
				}
			} else await writeSidecar(photo, own, dateStr);
			const result = {
				id: photo.id,
				name: photo.filename,
				ok: true,
				mode,
				reason,
				...fellBack ? { fellBack } : {}
			};
			if (wroteFile && hasIptcEdit(own)) try {
				await writeSidecar(photo, { iptc: own.iptc }, null);
			} catch (e) {
				result.ok = false;
				result.reason = api.i18n.t("EXIF written, but the IPTC sidecar failed: {message}", { message: e instanceof Error ? e.message : String(e) });
			}
			results.push(result);
			pending.push({
				id: photo.id,
				edits: own,
				dateStr,
				result
			});
			if (pending.length >= CATALOG_BATCH) {
				await updateCatalog(pending);
				pending = [];
			}
		} catch (e) {
			results.push({
				id: photo.id,
				name: photo.filename,
				ok: false,
				mode,
				reason: e instanceof Error ? e.message : api.i18n.t("Write failed")
			});
		}
		done++;
	}
	await updateCatalog(pending);
	onProgress?.({
		done,
		total: targets.length,
		current: ""
	});
	return results;
}
/** onPhotoImport handler: fold any XMP sidecar we wrote back onto the record so
*  the app shows those edits after a rescan. */
async function readSidecarForImport(ctx) {
	try {
		const text = await sidecarText(ctx.dir, sidecarName(ctx.fileName)) ?? await sidecarText(ctx.dir, legacySidecarName(ctx.fileName));
		if (text === null) return;
		const data = readXmp(text);
		const exif = { ...ctx.photo.exif };
		if (data.meta.artist) exif.artist = data.meta.artist;
		if (data.meta.copyright) exif.copyright = data.meta.copyright;
		if (data.meta.description) exif.imageDescription = data.meta.description;
		if (data.date) exif.dateTimeOriginal = data.date;
		if (data.meta.gpsLat !== void 0 && data.meta.gpsLon !== void 0) {
			exif.gpsLatitude = data.meta.gpsLat;
			exif.gpsLongitude = data.meta.gpsLon;
		}
		const patch = { exif };
		if (data.meta.keywords?.length) patch.keywords = [.../* @__PURE__ */ new Set([...ctx.photo.keywords ?? [], ...data.meta.keywords])];
		return patch;
	} catch {
		return;
	}
}
const HEAD_BYTES = 1 << 20;
/** The photo's IPTC fields: its XMP sidecar first, then, for a JPEG, the XMP
*  and IPTC-IIM embedded in the file (a caption written by another app).
*  Throws when the sidecar exists but can't be read. */
async function readIptc(photo) {
	let embedded = {};
	const ext = extOf(photo.filename);
	if ((ext === "jpg" || ext === "jpeg") && photo.fileHandle) try {
		const file = await photo.fileHandle.getFile();
		const head = file.size > HEAD_BYTES ? file.slice(0, HEAD_BYTES) : file;
		const found = readEmbeddedMeta(new Uint8Array(await head.arrayBuffer()));
		embedded = {
			...found.iim ? parseIim(found.iim).iptc : {},
			...found.xmp ? readXmp(found.xmp).meta.iptc : {}
		};
	} catch {}
	const dir = photo.directoryHandle;
	const text = dir ? await sidecarText(dir, sidecarName(photo.filename)) ?? await sidecarText(dir, legacySidecarName(photo.filename)) : null;
	return {
		...embedded,
		...text ? readXmp(text).meta.iptc : {}
	};
}

//#endregion
//#region src/rename/apply.ts
async function rename(id, base, label, sidecars) {
	const photos = api.stores.useCatalogStore.getState().photos;
	const before = photos.find((p) => p.id === id);
	const r = await api.catalog.renamePhoto(id, base);
	if (!r.ok) return {
		ok: false,
		reason: r.reason
	};
	if (before?.directoryHandle && r.filename !== before.filename) {
		const siblings = photos.filter((p) => p.id !== id && !p.copyOf && p.folder === before.folder).map((p) => p.filename);
		try {
			await carrySidecar(before.directoryHandle, before.filename, r.filename, siblings);
		} catch (e) {
			sidecars.push({
				name: label,
				reason: e instanceof Error ? e.message : String(e)
			});
		}
	}
	return {
		ok: true,
		filename: r.filename
	};
}
async function applyRename(plan, onProgress) {
	const active = plan.items.filter((it) => !it.skip && !it.unchanged);
	const outcome = {
		renamed: 0,
		skipped: plan.items.filter((it) => it.skip).map((it) => ({
			name: it.oldName,
			reason: it.skip
		})),
		failed: [],
		sidecars: []
	};
	const total = active.length;
	let done = 0;
	const report = (current) => onProgress?.({
		done,
		total,
		current
	});
	const nonce = Date.now().toString(36);
	if (plan.needsTempPass) {
		const staged = /* @__PURE__ */ new Map();
		for (let i = 0; i < active.length; i++) {
			const it = active[i];
			const tempBase = `__aet_${nonce}_${i}`;
			const r = await rename(it.id, tempBase, it.oldName, outcome.sidecars);
			if (r.ok) staged.set(it.id, r.filename ?? tempBase);
			else outcome.failed.push({
				name: it.oldName,
				reason: r.reason ?? "Rename failed."
			});
		}
		for (const it of active) {
			const tempName = staged.get(it.id);
			if (tempName === void 0) continue;
			report(it.newName);
			const r = await rename(it.id, it.newBase, it.oldName, outcome.sidecars);
			if (r.ok) outcome.renamed++;
			else {
				const origBase = it.oldName.replace(/\.[^.]+$/, "");
				const restored = await rename(it.id, origBase, it.oldName, outcome.sidecars);
				const reason = r.reason ?? api.i18n.t("Rename failed.");
				outcome.failed.push({
					name: it.oldName,
					reason: restored.ok ? reason : api.i18n.t("{reason} Restoring the name failed too, so it was left as {name}.", {
						reason,
						name: tempName
					})
				});
			}
			done++;
		}
	} else for (const it of active) {
		report(it.newName);
		const r = await rename(it.id, it.newBase, it.oldName, outcome.sidecars);
		if (r.ok) outcome.renamed++;
		else outcome.failed.push({
			name: it.oldName,
			reason: r.reason ?? api.i18n.t("Rename failed.")
		});
		done++;
	}
	report("");
	return outcome;
}

//#endregion
//#region src/settings.ts
const PREVIEW_LAYOUT_KEY = "rename.previewLayout";
const DEFAULT_PREVIEW_LAYOUT = "fit";
const settingsContribution = {
	title: "Advanced EXIF Tools",
	keywords: ["rename", "preview"],
	fields: [{
		key: PREVIEW_LAYOUT_KEY,
		label: "Rename preview",
		type: "select",
		default: "fit",
		options: [{
			value: "fit",
			label: "Side by side when it fits"
		}, {
			value: "stacked",
			label: "New name on its own line"
		}]
	}]
};

//#endregion
//#region src/rename/RenameTab.tsx
const BUILTIN_PRESETS = [
	{
		name: "Original name",
		opts: {
			...DEFAULT_OPTIONS,
			template: "{name}"
		}
	},
	{
		name: "Name + number",
		opts: {
			...DEFAULT_OPTIONS,
			template: "{name}_{seq}"
		}
	},
	{
		name: "Date + number",
		opts: {
			...DEFAULT_OPTIONS,
			template: "{date}_{seq}"
		}
	},
	{
		name: "Timestamp + subseconds",
		opts: {
			...DEFAULT_OPTIONS,
			template: "{yyyy}{mon}{day}_{hour}{min}{sec}.{subsec}"
		}
	},
	{
		name: "Year-month + number",
		opts: {
			...DEFAULT_OPTIONS,
			template: "{yyyy}-{mon}_{seq}"
		}
	},
	{
		name: "Camera + number",
		opts: {
			...DEFAULT_OPTIONS,
			template: "{model}_{seq}"
		}
	}
];
const OPTS_KEY = "rename.options";
const PRESETS_KEY = "rename.presets";
const PREVIEW_LIMIT = 8;
function RenameTab() {
	const { Button, TextInput, NumberInput, SegmentedControl, Select, Section, Field, Row, Stack, LoadingDots, Text, Callout } = ui;
	const targets = api.catalog.useTargetPhotos();
	const t = api.i18n.useT();
	const [opts, setOpts] = React.useState(() => api.settings.get(OPTS_KEY, DEFAULT_OPTIONS));
	const [layout, setLayout] = React.useState(() => api.settings.get(PREVIEW_LAYOUT_KEY, "fit"));
	React.useEffect(() => api.settings.onChange((key, value) => {
		if (key === "rename.previewLayout") setLayout(value === "stacked" ? "stacked" : "fit");
	}), []);
	const [userPresets, setUserPresets] = React.useState(() => api.settings.get(PRESETS_KEY, []));
	const [applying, setApplying] = React.useState(false);
	const [presetName, setPresetName] = React.useState("");
	const set = (patch) => {
		setOpts((prev) => {
			const next = {
				...prev,
				...patch
			};
			api.settings.set(OPTS_KEY, next);
			return next;
		});
	};
	const wantsSubsec = templateUsesSubsec(opts.template);
	const [subsecTick, setSubsecTick] = React.useState(0);
	const readingSubsec = wantsSubsec && missingSubsec(targets).length > 0;
	const showReadingSubsec = ui.useDelayedFlag(readingSubsec);
	React.useEffect(() => {
		if (!wantsSubsec) return;
		const missing = missingSubsec(targets);
		if (!missing.length) return;
		let live = true;
		harvestSubsec(missing).then(() => {
			if (live) setSubsecTick((tick) => tick + 1);
		});
		return () => {
			live = false;
		};
	}, [wantsSubsec, targets]);
	const plan = React.useMemo(() => planRename(targets, opts, subsecMap()), [
		targets,
		opts,
		subsecTick
	]);
	const active = plan.items.filter((it) => !it.skip && !it.unchanged);
	const skipped = plan.items.filter((it) => it.skip);
	const subsecCandidates = targets.filter((p) => !p.copyOf);
	const lackingSubsec = wantsSubsec && !readingSubsec ? subsecCandidates.filter((p) => !subsecOf(p, subsecMap())).length : 0;
	const canApply = targets.length > 0 && active.length > 0 && plan.duplicates.length === 0 && !applying && !readingSubsec;
	const insertToken = (token) => set({ template: opts.template + token });
	const savePreset = () => {
		const name = presetName.trim();
		if (!name) return;
		const next = [...userPresets.filter((p) => p.name !== name), {
			name,
			opts
		}];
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
	const applyPreset = (name) => {
		const builtIn = BUILTIN_PRESETS.find((x) => x.name === name);
		const p = builtIn ?? userPresets.find((x) => x.name === name);
		if (p) {
			set({ ...p.opts });
			setPresetName(builtIn ? t(name) : name);
		}
	};
	const savedMatch = userPresets.some((p) => p.name === presetName.trim());
	const run = async () => {
		setApplying(true);
		const notice = ui.notify({
			message: t("Renaming"),
			progress: 0
		});
		try {
			const outcome = await applyRename(plan, (p) => notice.update({ progress: p.total ? p.done / p.total : 0 }));
			const counts = {
				renamed: outcome.renamed,
				skipped: outcome.skipped.length,
				failed: outcome.failed.length,
				reasons: outcome.failed.slice(0, 2).map((f) => f.reason).join("; ")
			};
			const renamed = outcome.failed.length ? outcome.skipped.length ? t("Renamed {renamed}, skipped {skipped}, failed {failed}: {reasons}", counts) : t("Renamed {renamed}, failed {failed}: {reasons}", counts) : outcome.skipped.length ? t("Renamed {renamed}, skipped {skipped}.", counts) : t("Renamed {renamed}.", counts);
			const stranded = outcome.sidecars.length ? t("{count} .xmp sidecars kept the old name: {reasons}.", {
				count: outcome.sidecars.length,
				reasons: outcome.sidecars.slice(0, 2).map((f) => f.reason).join("; ")
			}) : null;
			notice.update({
				progress: null,
				tone: outcome.failed.length || outcome.sidecars.length ? "warning" : "success",
				message: stranded ? `${renamed} ${stranded}` : renamed
			});
		} catch (e) {
			notice.update({
				progress: null,
				tone: "error",
				message: e instanceof Error ? e.message : String(e)
			});
		} finally {
			setApplying(false);
		}
	};
	return /* @__PURE__ */ React.createElement(Stack, { gap: 12 }, /* @__PURE__ */ React.createElement(Section, { title: t("Template") }, /* @__PURE__ */ React.createElement(Stack, { gap: 8 }, /* @__PURE__ */ React.createElement(TextInput, {
		value: opts.template,
		onChange: (v) => set({ template: v }),
		title: t("Click a token below to add it. Anything else is kept as typed."),
		placeholder: "{name}_{seq}"
	}), api.naming.tokens.map((g) => /* @__PURE__ */ React.createElement(Field, {
		key: g.group,
		label: g.group
	}, /* @__PURE__ */ React.createElement(Row, {
		gap: 4,
		wrap: true
	}, g.tokens.map((token) => /* @__PURE__ */ React.createElement(Button, {
		key: token.insert,
		size: "sm",
		variant: "secondary",
		onClick: () => insertToken(token.insert),
		title: t("{label} — e.g. {sample}", {
			label: token.label,
			sample: token.sample
		})
	}, token.insert))))))), /* @__PURE__ */ React.createElement(Section, { title: t("Numbering") }, /* @__PURE__ */ React.createElement(Row, {
		gap: 10,
		wrap: true
	}, /* @__PURE__ */ React.createElement(Field, { label: t("Start") }, /* @__PURE__ */ React.createElement(NumberInput, {
		value: opts.seqStart,
		onChange: (v) => set({ seqStart: Math.max(0, Math.trunc(v)) }),
		min: 0,
		step: 1,
		width: "64px"
	})), /* @__PURE__ */ React.createElement(Field, { label: t("Step") }, /* @__PURE__ */ React.createElement(NumberInput, {
		value: opts.seqStep,
		onChange: (v) => set({ seqStep: seqStepOf(v) }),
		min: 1,
		step: 1,
		width: "64px"
	})), /* @__PURE__ */ React.createElement(Field, { label: t("Digits") }, /* @__PURE__ */ React.createElement(NumberInput, {
		value: opts.seqPad,
		onChange: (v) => set({ seqPad: Math.min(8, Math.max(1, Math.trunc(v))) }),
		min: 1,
		max: 8,
		step: 1,
		width: "64px"
	})), /* @__PURE__ */ React.createElement(Field, { label: t("Case") }, /* @__PURE__ */ React.createElement(SegmentedControl, {
		value: opts.caseMode,
		onChange: (v) => set({ caseMode: v }),
		options: [
			{
				value: "asis",
				label: "Aa",
				title: t("Keep case")
			},
			{
				value: "lower",
				label: "aa",
				title: t("Lowercase")
			},
			{
				value: "upper",
				label: "AA",
				title: t("Uppercase")
			}
		]
	})))), /* @__PURE__ */ React.createElement(Section, { title: t("Presets") }, /* @__PURE__ */ React.createElement(Stack, { gap: 6 }, /* @__PURE__ */ React.createElement(Select, {
		value: "",
		onChange: applyPreset,
		placeholder: t("Load a preset…"),
		groups: [{
			title: t("Built-in"),
			items: BUILTIN_PRESETS.map((p) => ({
				value: p.name,
				label: t(p.name)
			}))
		}, ...userPresets.length ? [{
			title: t("Saved"),
			items: userPresets.map((p) => ({
				value: p.name,
				label: p.name
			}))
		}] : []]
	}), /* @__PURE__ */ React.createElement(Row, { gap: 6 }, /* @__PURE__ */ React.createElement("div", { style: { flex: 1 } }, /* @__PURE__ */ React.createElement(TextInput, {
		value: presetName,
		onChange: setPresetName,
		placeholder: t("Save current as…")
	})), /* @__PURE__ */ React.createElement(Button, {
		size: "sm",
		onClick: savePreset,
		disabled: !presetName.trim()
	}, savedMatch ? t("Update") : t("Save")), savedMatch && /* @__PURE__ */ React.createElement(Button, {
		size: "sm",
		variant: "danger",
		onClick: deletePreset
	}, t("Delete"))))), /* @__PURE__ */ React.createElement(Section, { title: t("Preview ({count} to rename)", { count: active.length }) }, /* @__PURE__ */ React.createElement(Stack, { gap: 8 }, targets.length === 0 && /* @__PURE__ */ React.createElement(Text, { tone: "muted" }, t("Select one or more photos in the grid.")), plan.unknownTokens.length > 0 && /* @__PURE__ */ React.createElement(Callout, { tone: "warning" }, t("Unknown tokens: {tokens} — resolved to nothing.", {
		count: plan.unknownTokens.length,
		tokens: plan.unknownTokens.map((token) => `{${token}}`).join(", ")
	})), showReadingSubsec && /* @__PURE__ */ React.createElement(Text, { tone: "muted" }, /* @__PURE__ */ React.createElement(LoadingDots, { label: t("Reading subsecond timestamps") })), lackingSubsec > 0 && /* @__PURE__ */ React.createElement(Text, { tone: "muted" }, lackingSubsec === subsecCandidates.length ? t("None of the selected files have a subsecond capture time — {subsec} resolves to nothing.") : t("{count} of {total} selected files have no subsecond capture time — {subsec} resolves to nothing for those files.", {
		count: lackingSubsec,
		total: subsecCandidates.length
	})), plan.duplicates.length > 0 && !readingSubsec && /* @__PURE__ */ React.createElement(Callout, { tone: "error" }, t("Template produces duplicate names (add {seq} or {letter}): {names}", { names: plan.duplicates.slice(0, 3).join(", ") + (plan.duplicates.length > 3 ? "…" : "") })), plan.needsTempPass && active.length > 0 && /* @__PURE__ */ React.createElement(Callout, { tone: "info" }, t("Names overlap the current set — a safe two-pass rename will be used.")), active.length > 0 && /* @__PURE__ */ React.createElement("div", { style: {
		display: "flex",
		flexDirection: "column",
		rowGap: 4
	} }, active.slice(0, PREVIEW_LIMIT).map((it) => /* @__PURE__ */ React.createElement("div", {
		key: it.id,
		style: {
			display: "flex",
			flexWrap: "wrap",
			alignItems: "baseline",
			columnGap: 6
		}
	}, /* @__PURE__ */ React.createElement("div", { style: {
		display: "flex",
		flex: "1 0 calc(4em + 6px)",
		minWidth: 0,
		maxWidth: "max-content",
		alignItems: "baseline",
		columnGap: 6
	} }, /* @__PURE__ */ React.createElement("div", { style: {
		display: "flex",
		flex: "0 1 auto",
		minWidth: 0,
		overflow: "hidden"
	} }, /* @__PURE__ */ React.createElement(Text, {
		tone: "muted",
		truncate: true,
		title: it.oldName
	}, it.oldName)), /* @__PURE__ */ React.createElement("div", { style: {
		display: "flex",
		flex: "none"
	} }, /* @__PURE__ */ React.createElement(Text, { tone: "muted" }, "→"))), /* @__PURE__ */ React.createElement("div", { style: {
		display: "grid",
		gridTemplateColumns: "minmax(0, 1fr)",
		flex: "0 1 auto",
		...layout === "stacked" ? { flexBasis: "100%" } : {},
		minWidth: 0,
		overflowWrap: "break-word"
	} }, /* @__PURE__ */ React.createElement(Text, null, it.newName)))), active.length > PREVIEW_LIMIT && /* @__PURE__ */ React.createElement(Text, { tone: "muted" }, t("…and {count} more", { count: active.length - PREVIEW_LIMIT }))), skipped.length > 0 && /* @__PURE__ */ React.createElement(Text, { tone: "muted" }, t("{count} skipped: {files}", {
		count: skipped.length,
		files: skipped.slice(0, 3).map((s) => `${s.oldName} (${s.skip})`).join("; ") + (skipped.length > 3 ? "…" : "")
	})))), /* @__PURE__ */ React.createElement(Button, {
		variant: "primary",
		full: true,
		disabled: !canApply,
		onClick: run
	}, applying ? t("Renaming…") : active.length === 0 ? t("Rename files") : t("Rename {count} files", { count: active.length })));
}

//#endregion
//#region src/metadata/form.ts
const BASE_KEYS = [
	"artist",
	"copyright",
	"description",
	"keywords"
];
const FORM_KEYS = [...BASE_KEYS, ...IPTC_FIELDS.map((f) => f.key)];
function emptyForm() {
	return Object.fromEntries(FORM_KEYS.map((k) => [k, ""]));
}
function parseKeywords(s) {
	const seen = /* @__PURE__ */ new Set();
	for (const raw of s.split(/[,\n]/)) {
		const k = raw.trim();
		if (k) seen.add(k);
	}
	return [...seen];
}
/** The touched fields as edits; a touched empty field clears its tag. */
function formToEdits(values, touched) {
	const edits = {};
	if (touched.artist) edits.artist = values.artist;
	if (touched.copyright) edits.copyright = values.copyright;
	if (touched.description) edits.description = values.description;
	if (touched.keywords) edits.keywords = parseKeywords(values.keywords);
	const iptc = {};
	for (const f of IPTC_FIELDS) if (touched[f.key]) iptc[f.key] = values[f.key];
	if (Object.keys(iptc).length) edits.iptc = iptc;
	return edits;
}
/** A template of the edited fields that have a value. A single photo's
*  prefilled values are its own, so they never ride along into a batch. */
function templateFromForm(name, values, touched) {
	const kept = {};
	for (const k of FORM_KEYS) {
		const v = values[k];
		if (touched[k] && v && v.trim()) kept[k] = v;
	}
	return {
		name: name.trim(),
		values: kept
	};
}
/** The form with the template's fields filled in and marked touched; the
*  fields it doesn't carry keep their value and state. */
function applyTemplate(values, touched, template) {
	const nextValues = { ...values };
	const nextTouched = { ...touched };
	for (const k of FORM_KEYS) {
		const v = template.values[k];
		if (v === void 0) continue;
		nextValues[k] = v;
		nextTouched[k] = true;
	}
	return {
		values: nextValues,
		touched: nextTouched
	};
}
const sameName = (a, b) => a.localeCompare(b, void 0, { sensitivity: "accent" }) === 0;
/** `list` with `template` added, replacing one of the same name in any case,
*  sorted by name. */
function upsertTemplate(list, template) {
	return [...list.filter((t) => !sameName(t.name, template.name)), template].sort((a, b) => a.name.localeCompare(b.name, void 0, { sensitivity: "base" }));
}
function removeTemplate(list, name) {
	return list.filter((t) => !sameName(t.name, name));
}

//#endregion
//#region src/metadata/MetadataTab.tsx
const TEMPLATES_KEY = "metadata.templates";
/** Whether a measured segmented control sits on one row: nothing overflows it
*  and it is no taller than a one-option control. */
function segmentsFit(control, oneRow) {
	return control.scrollWidth <= control.clientWidth + 1 && control.clientHeight <= oneRow.clientHeight + 1;
}
const ignoreChange = () => void 0;
const READ_LIMIT = 1 << 20;
const TOKENS_TIP = "Text fields take the rename tokens, filled in for each photo: {date}, {yyyy}, {mon}, {day}, {name}, {seq}, {folder}, {make}, {model}, {lens}…";
function MetadataTab() {
	const { Button, TextInput, TextArea, NumberInput, SegmentedControl, Select, Section, Field, Row, Stack, LoadingDots, Toggle, Text, Callout } = ui;
	const targets = api.catalog.useTargetPhotos();
	const t = api.i18n.useT();
	const single = targets.length === 1;
	const firstId = targets[0]?.id;
	const [values, setValues] = React.useState(emptyForm);
	const [touched, setTouched] = React.useState({});
	const touchedRef = React.useRef(touched);
	touchedRef.current = touched;
	const [group, setGroup] = React.useState("content");
	const [iptcErr, setIptcErr] = React.useState(null);
	const [dateMode, setDateMode] = React.useState("none");
	const [dateSet, setDateSet] = React.useState("");
	const [shiftDir, setShiftDir] = React.useState("later");
	const [shiftH, setShiftH] = React.useState(0);
	const [shiftM, setShiftM] = React.useState(0);
	const [gpsOn, setGpsOn] = React.useState(false);
	const [lat, setLat] = React.useState(0);
	const [latHemi, setLatHemi] = React.useState("N");
	const [lon, setLon] = React.useState(0);
	const [lonHemi, setLonHemi] = React.useState("E");
	const setCoordinates = (la, lo) => {
		setLat(Math.abs(la));
		setLatHemi(la < 0 ? "S" : "N");
		setLon(Math.abs(lo));
		setLonHemi(lo < 0 ? "W" : "E");
	};
	const [templates, setTemplates] = React.useState(() => api.settings.get(TEMPLATES_KEY, []));
	const [templateName, setTemplateName] = React.useState("");
	const [applying, setApplying] = React.useState(false);
	const setField = (k, v) => {
		setValues((prev) => ({
			...prev,
			[k]: v
		}));
		setTouched((t) => t[k] ? t : {
			...t,
			[k]: true
		});
	};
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
				keywords: (m.keywords ?? []).join(", ")
			});
			setDateSet(p.exif.dateTimeOriginal ?? "");
			setCoordinates(m.gpsLat ?? 0, m.gpsLon ?? 0);
			readIptc(p).then((iptc) => {
				if (cancelled) return;
				setValues((prev) => {
					const next = { ...prev };
					for (const f of IPTC_FIELDS) if (!touchedRef.current[f.key]) next[f.key] = iptc[f.key] ?? "";
					return next;
				});
			}, (e) => {
				if (!cancelled) setIptcErr(e instanceof Error ? e.message : String(e));
			});
		} else {
			setValues(emptyForm());
			setDateSet("");
			setCoordinates(0, 0);
		}
		return () => {
			cancelled = true;
		};
	}, [firstId, targets.length]);
	const [dump, setDump] = React.useState(null);
	const [dumpErr, setDumpErr] = React.useState(null);
	const [dumpRev, setDumpRev] = React.useState(0);
	React.useEffect(() => {
		let cancelled = false;
		setDump(null);
		setDumpErr(null);
		const p = targets[0];
		if (!p?.fileHandle) return;
		(async () => {
			try {
				const file = await p.fileHandle.getFile();
				const rows = readAllTags(new Uint8Array(await file.slice(0, READ_LIMIT).arrayBuffer()));
				if (!cancelled) setDump(rows);
			} catch (e) {
				if (!cancelled) setDumpErr(e instanceof Error ? e.message : api.i18n.t("Could not read metadata"));
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [firstId, dumpRev]);
	const reading = targets.length > 0 && !dumpErr && dump === null;
	const showReading = ui.useDelayedFlag(reading);
	const storeTemplates = (next) => {
		setTemplates(next);
		api.settings.set(TEMPLATES_KEY, next);
	};
	const savedTemplate = templates.find((tpl) => tpl.name.toLowerCase() === templateName.trim().toLowerCase());
	const saveTemplate = () => {
		const tpl = templateFromForm(templateName, values, touched);
		if (tpl.name) storeTemplates(upsertTemplate(templates, tpl));
	};
	const deleteTemplate = () => {
		storeTemplates(removeTemplate(templates, templateName.trim()));
		setTemplateName("");
	};
	const loadTemplate = (name) => {
		const tpl = templates.find((saved) => saved.name === name);
		if (!tpl) return;
		const next = applyTemplate(values, touched, tpl);
		setValues(next.values);
		setTouched(next.touched);
		setTemplateName(name);
	};
	const buildEdits = () => {
		const edits = formToEdits(values, touched);
		if (gpsOn) {
			edits.gpsLat = latHemi === "S" ? -Math.abs(lat) : Math.abs(lat);
			edits.gpsLon = lonHemi === "W" ? -Math.abs(lon) : Math.abs(lon);
		}
		return edits;
	};
	const buildDateOp = () => {
		if (dateMode === "set") {
			const v = toExifDate(dateSet);
			return v ? {
				kind: "set",
				value: v
			} : { kind: "none" };
		}
		if (dateMode === "shift") {
			const seconds = (Math.abs(shiftH) * 60 + Math.abs(shiftM)) * 60;
			if (!seconds) return { kind: "none" };
			return {
				kind: "shift",
				seconds: shiftDir === "earlier" ? -seconds : seconds
			};
		}
		return { kind: "none" };
	};
	const edits = buildEdits();
	const dateOp = buildDateOp();
	const nothing = Object.keys(edits).length === 0 && dateOp.kind === "none";
	const dateError = dateMode === "set" ? dateInputError(dateSet) : null;
	const shiftErrors = dateMode === "shift" ? rangeErrors([[SHIFT_HOURS, shiftH], [SHIFT_MINUTES, shiftM]], t) : [];
	const gpsErrors = gpsOn ? rangeErrors([[LATITUDE, lat], [LONGITUDE, lon]], t) : [];
	const canApply = targets.length > 0 && !nothing && !dateError && !shiftErrors.length && !gpsErrors.length && !applying;
	const run = async () => {
		setApplying(true);
		const notice = ui.notify({
			message: t("Writing metadata"),
			progress: 0
		});
		try {
			const results = await applyMetadata(targets, buildEdits(), buildDateOp(), (p) => notice.update({ progress: p.total ? p.done / p.total : 0 }));
			const inPlace = results.filter((r) => r.ok && r.mode === "in-place").length;
			const sidecar = results.filter((r) => r.ok && r.mode === "sidecar").length;
			const unchanged = results.filter((r) => r.ok && r.mode === "unchanged");
			const failed = results.filter((r) => !r.ok);
			const fellBack = results.some((r) => r.fellBack);
			const written = [inPlace ? t("{count} in place", { count: inPlace }) : "", sidecar ? t("{count} to sidecar", { count: sidecar }) : ""].filter(Boolean).join(", ");
			const failures = {
				written,
				failed: failed.length,
				reasons: failed.slice(0, 2).map((f) => f.reason).join("; ")
			};
			const sentences = [
				written ? failed.length ? t("Wrote {written}, {failed} failed: {reasons}", failures) : t("Wrote {written}.", failures) : failed.length ? t("Wrote nothing, {failed} failed: {reasons}", failures) : t("Wrote nothing."),
				unchanged.length ? t("{count} unchanged: {reasons}.", {
					count: unchanged.length,
					reasons: [...new Set(unchanged.map((u) => u.reason))].join("; ")
				}) : "",
				fellBack ? t("Some files couldn't be edited in place and got an .xmp sidecar.") : ""
			];
			notice.update({
				progress: null,
				tone: failed.length || !written ? "warning" : "success",
				message: sentences.filter(Boolean).join(" ")
			});
		} catch (e) {
			notice.update({
				progress: null,
				tone: "error",
				message: e instanceof Error ? e.message : String(e)
			});
		} finally {
			setApplying(false);
			setDumpRev((r) => r + 1);
		}
	};
	const keep = single ? "" : t("(leave unchanged)");
	const tokensTip = t(TOKENS_TIP);
	const iptcTip = t("Kept in the .xmp sidecar for every format; the original file is never changed for these. {tokens}", { tokens: tokensTip });
	const iptcInput = (f) => {
		if (f.form === "marked") {
			const options = COPYRIGHT_STATUS_OPTIONS.map((o) => ({
				...o,
				label: !o.value && keep && !touched[f.key] ? keep : t(o.label)
			}));
			return /* @__PURE__ */ React.createElement(Select, {
				value: values[f.key],
				onChange: (v) => setField(f.key, v),
				options,
				title: iptcTip
			});
		}
		return f.multiline ? /* @__PURE__ */ React.createElement(TextArea, {
			value: values[f.key],
			onChange: (v) => setField(f.key, v),
			rows: 2,
			placeholder: keep,
			title: iptcTip
		}) : /* @__PURE__ */ React.createElement(TextInput, {
			value: values[f.key],
			onChange: (v) => setField(f.key, v),
			placeholder: keep,
			title: iptcTip
		});
	};
	const groupTouched = (g) => IPTC_FIELDS.some((f) => f.group === g && touched[f.key]);
	const groupMeasure = React.useRef(null);
	const groupOneRow = React.useRef(null);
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
		title: groupTouched(g.value) ? t("{group} has edited fields", { group: t(g.label) }) : void 0,
		label: groupTouched(g.value) ? /* @__PURE__ */ React.createElement("span", { style: { position: "relative" } }, t(g.label), /* @__PURE__ */ React.createElement("span", {
			"aria-hidden": true,
			style: {
				position: "absolute",
				left: "100%",
				whiteSpace: "nowrap"
			}
		}, " •")) : t(g.label)
	}));
	return /* @__PURE__ */ React.createElement(Stack, { gap: 12 }, /* @__PURE__ */ React.createElement(Section, { title: targets.length > 1 ? t("Edit metadata ({count} photos)", { count: targets.length }) : t("Edit metadata") }, /* @__PURE__ */ React.createElement(Stack, { gap: 8 }, targets.length === 0 && /* @__PURE__ */ React.createElement(Text, { tone: "muted" }, t("Select one or more photos in the grid.")), /* @__PURE__ */ React.createElement(Field, { label: t("Creator") }, /* @__PURE__ */ React.createElement(TextInput, {
		value: values.artist,
		onChange: (v) => setField("artist", v),
		placeholder: keep,
		title: tokensTip
	})), /* @__PURE__ */ React.createElement(Field, { label: t("Copyright") }, /* @__PURE__ */ React.createElement(TextInput, {
		value: values.copyright,
		onChange: (v) => setField("copyright", v),
		placeholder: keep,
		title: tokensTip
	})), /* @__PURE__ */ React.createElement(Field, { label: t("Caption / description") }, /* @__PURE__ */ React.createElement(TextArea, {
		value: values.description,
		onChange: (v) => setField("description", v),
		rows: 2,
		placeholder: keep,
		title: tokensTip
	})), /* @__PURE__ */ React.createElement(Field, { label: t("Keywords") }, /* @__PURE__ */ React.createElement(TextArea, {
		value: values.keywords,
		onChange: (v) => setField("keywords", v),
		rows: 2,
		placeholder: single ? t("sunset, coast") : keep,
		title: t("Comma-separated. Kept in the catalogue and .xmp sidecars, not written into JPEG or TIFF files.")
	})), /* @__PURE__ */ React.createElement(Field, { label: "IPTC" }, /* @__PURE__ */ React.createElement(Stack, { gap: 8 }, /* @__PURE__ */ React.createElement("div", { style: { position: "relative" } }, groupFits ? /* @__PURE__ */ React.createElement(SegmentedControl, {
		value: group,
		onChange: (v) => setGroup(v),
		options: groupOptions
	}) : /* @__PURE__ */ React.createElement(Select, {
		value: group,
		onChange: (v) => setGroup(v),
		options: IPTC_GROUPS.map((g) => ({
			value: g.value,
			label: groupTouched(g.value) ? `${t(g.label)} •` : t(g.label)
		}))
	}), /* @__PURE__ */ React.createElement("div", {
		"aria-hidden": true,
		style: {
			position: "absolute",
			inset: 0,
			overflow: "hidden",
			visibility: "hidden",
			pointerEvents: "none"
		}
	}, /* @__PURE__ */ React.createElement("div", { ref: groupMeasure }, /* @__PURE__ */ React.createElement(SegmentedControl, {
		value: group,
		onChange: ignoreChange,
		options: IPTC_GROUPS.map((g) => ({
			value: g.value,
			label: t(g.label)
		}))
	})), /* @__PURE__ */ React.createElement("div", { ref: groupOneRow }, /* @__PURE__ */ React.createElement(SegmentedControl, {
		value: group,
		onChange: ignoreChange,
		options: [{
			value: group,
			label: t(IPTC_GROUPS[0].label)
		}]
	})))), IPTC_FIELDS.filter((f) => f.group === group).map((f) => /* @__PURE__ */ React.createElement(Field, {
		key: f.key,
		label: t(f.label)
	}, iptcInput(f))), iptcErr && /* @__PURE__ */ React.createElement(Callout, { tone: "warning" }, iptcErr))), /* @__PURE__ */ React.createElement(Field, { label: t("Capture time") }, /* @__PURE__ */ React.createElement(Stack, { gap: 6 }, /* @__PURE__ */ React.createElement(SegmentedControl, {
		value: dateMode,
		onChange: (v) => setDateMode(v),
		options: [
			{
				value: "none",
				label: t("Leave")
			},
			{
				value: "set",
				label: t("Set")
			},
			{
				value: "shift",
				label: t("Shift")
			}
		]
	}), dateMode === "set" && /* @__PURE__ */ React.createElement(TextInput, {
		value: dateSet,
		onChange: setDateSet,
		placeholder: t("YYYY:MM:DD HH:MM:SS")
	}), dateError && /* @__PURE__ */ React.createElement(Callout, { tone: "error" }, t(dateError)), dateMode === "shift" && /* @__PURE__ */ React.createElement(SegmentedControl, {
		value: shiftDir,
		onChange: (v) => setShiftDir(v),
		options: [{
			value: "earlier",
			label: t("Earlier"),
			title: t("Move each photo's time back, for a camera clock that runs fast")
		}, {
			value: "later",
			label: t("Later"),
			title: t("Move each photo's time forward, for a camera clock that runs slow")
		}]
	}), dateMode === "shift" && /* @__PURE__ */ React.createElement(Row, {
		gap: 10,
		wrap: true
	}, /* @__PURE__ */ React.createElement(Field, { label: t(SHIFT_HOURS.label) }, /* @__PURE__ */ React.createElement(NumberInput, {
		value: shiftH,
		onChange: setShiftH,
		min: SHIFT_HOURS.min,
		max: SHIFT_HOURS.max,
		step: 1,
		width: "64px"
	})), /* @__PURE__ */ React.createElement(Field, { label: t(SHIFT_MINUTES.label) }, /* @__PURE__ */ React.createElement(NumberInput, {
		value: shiftM,
		onChange: setShiftM,
		min: SHIFT_MINUTES.min,
		max: SHIFT_MINUTES.max,
		step: 1,
		width: "64px"
	}))), shiftErrors.map((e) => /* @__PURE__ */ React.createElement(Callout, {
		key: e,
		tone: "error"
	}, e)))), /* @__PURE__ */ React.createElement(Field, { label: "GPS" }, /* @__PURE__ */ React.createElement(Stack, { gap: 6 }, /* @__PURE__ */ React.createElement(Toggle, {
		checked: gpsOn,
		onChange: setGpsOn,
		label: t("Set coordinates")
	}), gpsOn && /* @__PURE__ */ React.createElement(Row, {
		gap: 10,
		wrap: true
	}, /* @__PURE__ */ React.createElement(Field, { label: t(LATITUDE.label) }, /* @__PURE__ */ React.createElement(Row, { gap: 6 }, /* @__PURE__ */ React.createElement(NumberInput, {
		value: lat,
		onChange: setLat,
		min: LATITUDE.min,
		max: LATITUDE.max,
		step: 1e-4,
		width: "100px"
	}), /* @__PURE__ */ React.createElement(SegmentedControl, {
		size: "sm",
		value: latHemi,
		onChange: (v) => setLatHemi(v),
		options: [{
			value: "N",
			label: t("N"),
			title: t("North")
		}, {
			value: "S",
			label: t("S"),
			title: t("South")
		}]
	}))), /* @__PURE__ */ React.createElement(Field, { label: t(LONGITUDE.label) }, /* @__PURE__ */ React.createElement(Row, { gap: 6 }, /* @__PURE__ */ React.createElement(NumberInput, {
		value: lon,
		onChange: setLon,
		min: LONGITUDE.min,
		max: LONGITUDE.max,
		step: 1e-4,
		width: "100px"
	}), /* @__PURE__ */ React.createElement(SegmentedControl, {
		size: "sm",
		value: lonHemi,
		onChange: (v) => setLonHemi(v),
		options: [{
			value: "E",
			label: t("E"),
			title: t("East")
		}, {
			value: "W",
			label: t("W"),
			title: t("West")
		}]
	})))), gpsErrors.map((e) => /* @__PURE__ */ React.createElement(Callout, {
		key: e,
		tone: "error"
	}, e)))), /* @__PURE__ */ React.createElement(Button, {
		variant: "primary",
		full: true,
		disabled: !canApply,
		onClick: run,
		title: targets.length > 1 ? t("Only the fields you change are written. Empty a field to clear it.") : void 0
	}, applying ? t("Writing…") : targets.length ? t("Apply to {count} photos", { count: targets.length }) : t("Apply to photos")))), /* @__PURE__ */ React.createElement(Section, { title: t("Templates") }, /* @__PURE__ */ React.createElement(Stack, { gap: 6 }, /* @__PURE__ */ React.createElement(Select, {
		value: "",
		onChange: loadTemplate,
		placeholder: templates.length ? t("Fill in from a template…") : t("No templates yet"),
		disabled: templates.length === 0,
		options: templates.map((tpl) => ({
			value: tpl.name,
			label: tpl.name
		})),
		title: t("A template fills in its fields; Apply writes them. Tokens such as {date} stay tokens until then.")
	}), /* @__PURE__ */ React.createElement(Row, { gap: 6 }, /* @__PURE__ */ React.createElement("div", { style: { flex: 1 } }, /* @__PURE__ */ React.createElement(TextInput, {
		value: templateName,
		onChange: setTemplateName,
		placeholder: t("Template name"),
		title: t("Save keeps the fields you filled in or changed under this name.")
	})), /* @__PURE__ */ React.createElement(Button, {
		size: "sm",
		onClick: saveTemplate,
		disabled: !templateName.trim()
	}, savedTemplate ? t("Update") : t("Save")), savedTemplate && /* @__PURE__ */ React.createElement(Button, {
		size: "sm",
		variant: "danger",
		onClick: deleteTemplate
	}, t("Delete"))))), /* @__PURE__ */ React.createElement(Section, { title: single ? t("Inspector") : t("Inspector (first selected)") }, targets.length === 0 && /* @__PURE__ */ React.createElement(Text, { tone: "muted" }, t("Nothing selected.")), targets.length > 0 && dumpErr && /* @__PURE__ */ React.createElement(Callout, { tone: "warning" }, dumpErr), showReading && /* @__PURE__ */ React.createElement(Text, { tone: "muted" }, /* @__PURE__ */ React.createElement(LoadingDots, { label: t("Reading") })), dump !== null && dump.length === 0 && /* @__PURE__ */ React.createElement(Text, { tone: "muted" }, t("No EXIF metadata found in this file.")), dump !== null && dump.length > 0 && /* @__PURE__ */ React.createElement(TagDump, { rows: dump })));
}
/** A tag name's words, split where its capitals start one, so a long name can
*  wrap between words: an acronym and trailing digits stay with their word. */
function nameWords(name) {
	return name.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/);
}
function tagTip(e) {
	const id = `0x${e.tag.toString(16).padStart(4, "0")}`;
	return e.name.endsWith(id) ? e.name : `${e.name} (${id})`;
}
function TagDump({ rows }) {
	const { tokens, Text } = ui;
	const groups = React.useMemo(() => {
		const byIfd = /* @__PURE__ */ new Map();
		for (const r of rows) {
			const arr = byIfd.get(r.ifd) ?? [];
			arr.push(r);
			byIfd.set(r.ifd, arr);
		}
		return [...byIfd.entries()];
	}, [rows]);
	return /* @__PURE__ */ React.createElement("div", { style: {
		maxHeight: 260,
		overflow: "auto",
		border: `1px solid ${tokens.borderSubtle}`,
		borderRadius: 6
	} }, groups.map(([ifd, entries]) => /* @__PURE__ */ React.createElement("div", { key: ifd }, /* @__PURE__ */ React.createElement("div", { style: {
		position: "sticky",
		top: 0,
		display: "flex",
		background: `rgb(from ${tokens.surface2} r g b / 1)`,
		padding: "3px 8px",
		borderBottom: `1px solid ${tokens.borderSubtle}`
	} }, /* @__PURE__ */ React.createElement(Text, {
		size: "xs",
		tone: "secondary"
	}, /* @__PURE__ */ React.createElement("span", { style: {
		textTransform: tokens.headingCase,
		letterSpacing: tokens.headingTracking
	} }, ifd))), entries.map((e) => /* @__PURE__ */ React.createElement("div", {
		key: `${ifd}-${e.tag}`,
		style: {
			display: "flex",
			flexWrap: "wrap",
			alignItems: "baseline",
			columnGap: 8,
			padding: "2px 8px",
			borderBottom: `1px solid ${tokens.borderSubtle}`,
			overflowWrap: "anywhere"
		}
	}, /* @__PURE__ */ React.createElement(Text, {
		tone: "muted",
		title: tagTip(e)
	}, nameWords(e.name).flatMap((w, i) => i ? [/* @__PURE__ */ React.createElement("wbr", { key: i }), w] : [w])), /* @__PURE__ */ React.createElement("div", { style: {
		display: "flex",
		justifyContent: "flex-end",
		minWidth: 0,
		marginLeft: "auto",
		textAlign: "right",
		overflowWrap: "anywhere"
	} }, /* @__PURE__ */ React.createElement(Text, {
		tone: "secondary",
		title: e.detail
	}, e.value)))))));
}

//#endregion
//#region src/Panel.tsx
let pendingTab = null;
const listeners = /* @__PURE__ */ new Set();
/** Ask the panel to show a particular tab (used by the grid context menu). */
function requestTab(tab) {
	pendingTab = tab;
	listeners.forEach((l) => l());
}
function ToolsPanel() {
	const { SegmentedControl, Stack } = ui;
	const [tab, setTab] = React.useState("rename");
	const t = api.i18n.useT();
	React.useEffect(() => {
		const apply = () => {
			if (pendingTab) {
				setTab(pendingTab);
				pendingTab = null;
			}
		};
		listeners.add(apply);
		apply();
		return () => {
			listeners.delete(apply);
		};
	}, []);
	return /* @__PURE__ */ React.createElement("div", { style: { padding: 12 } }, /* @__PURE__ */ React.createElement(Stack, { gap: 10 }, /* @__PURE__ */ React.createElement(SegmentedControl, {
		value: tab,
		onChange: (v) => setTab(v),
		options: [{
			value: "rename",
			label: t("Rename")
		}, {
			value: "metadata",
			label: t("Metadata")
		}]
	}), tab === "rename" ? /* @__PURE__ */ React.createElement(RenameTab, null) : /* @__PURE__ */ React.createElement(MetadataTab, null)));
}

//#endregion
//#region src/metadata/export.ts
const EXPORT_SETTINGS = [{
	key: "embed",
	label: "Embed IPTC metadata",
	hint: "JPEG only: creator, copyright, caption and the IPTC fields from the Metadata tab, as XMP and IPTC-IIM.",
	type: "boolean",
	default: false
}, {
	key: "keywords",
	label: "Include keywords",
	type: "boolean",
	default: true
}];
function isJpeg(bytes) {
	return bytes.length > 2 && bytes[0] === 255 && bytes[1] === 216;
}
/** What the export carries: creator, copyright and caption as the catalogue
*  holds them, keywords if asked, and the IPTC fields from the sidecar. */
async function exportMeta(photo, keywords) {
	const meta = {};
	if (photo.exif.artist) meta.artist = photo.exif.artist;
	if (photo.exif.copyright) meta.copyright = photo.exif.copyright;
	if (photo.exif.imageDescription) meta.description = photo.exif.imageDescription;
	if (keywords && photo.keywords?.length) meta.keywords = [...photo.keywords];
	const iptc = await readIptc(photo);
	if (Object.keys(iptc).length) meta.iptc = iptc;
	return meta;
}
/** `blob` with the photo's IPTC metadata embedded, or `blob` itself when the
*  option is off, the export isn't a JPEG, or there is nothing to embed. A
*  failure keeps the export as it was rather than failing it. */
async function embedForExport(blob, photo, settings) {
	if (settings.embed !== true) return blob;
	try {
		const bytes = new Uint8Array(await blob.arrayBuffer());
		if (!isJpeg(bytes)) return blob;
		const meta = await exportMeta(photo, settings.keywords !== false);
		if (Object.keys(meta).length === 0) return blob;
		const out = embedIptcInJpeg(bytes, upsertXmp(null, { meta }), buildIim(meta));
		return new Blob([out], { type: blob.type || "image/jpeg" });
	} catch (e) {
		console.warn(`[Advanced EXIF Tools] IPTC not embedded in ${photo.filename}:`, e);
		return blob;
	}
}

//#endregion
//#region src/index.tsx
const ID = "anthonyreimche.advanced-exif-tools";
const PANEL_ID = `${ID}.panel`;
function activate(api) {
	initRuntime(api);
	api.registerPanel({
		id: PANEL_ID,
		title: "EXIF Tools",
		component: ToolsPanel,
		defaultDock: {
			module: "library",
			direction: "right",
			order: 20,
			width: 300
		}
	});
	const open = (tab) => {
		requestTab(tab);
		if (!api.dock.isPanelOpen(PANEL_ID)) api.dock.togglePanel(PANEL_ID);
	};
	api.registerGridMenuItem({
		id: `${ID}.rename`,
		label: (ids) => ids.length > 1 ? api.i18n.t("Batch rename… ({count})", { count: ids.length }) : api.i18n.t("Rename with template…"),
		order: 10,
		onClick: () => open("rename")
	});
	api.registerGridMenuItem({
		id: `${ID}.metadata`,
		label: (ids) => ids.length > 1 ? api.i18n.t("Edit metadata… ({count})", { count: ids.length }) : api.i18n.t("Edit metadata…"),
		order: 11,
		onClick: () => open("metadata")
	});
	api.registerCatalogHooks({
		id: `${ID}.sidecar`,
		onPhotoImport: (ctx) => readSidecarForImport(ctx)
	});
	api.registerExportProcessor({
		id: `${ID}.iptc`,
		label: "IPTC metadata",
		settings: EXPORT_SETTINGS,
		process: (blob, photo, settings) => embedForExport(blob, photo, settings)
	});
	api.registerSettings(settingsContribution);
}

//#endregion
export { activate };