# Advanced EXIF Tools

Batch and single **file renaming** with a digicam-style token system,
plus an advanced **metadata inspector and editor**, for
[Safelight](https://github.com/anthonyreimche/SafeLight).

Adds an **Advanced EXIF Tools** panel to the Library (and *Rename with
template…* / *Edit metadata…* entries to the photo right-click menu, which show
the panel on the matching tab).

## Rename

Build a filename from **tokens** and literal text, preview the result across the
whole selection, then apply it. Renames go through Safelight's own atomic rename,
so ratings, edits, cached previews and the `.safelight.json` sidecar follow the
file, and this extension moves the photo's `.xmp` sidecar along with it
(`DSC01318.ARW` → `DSC01318_r.ARW` takes `DSC01318.xmp` to `DSC01318_r.xmp`).
A change of case alone (`Teapot.jpg` → `teapot.jpg`) re-cases the sidecar too,
on Windows as well. A different sidecar already sitting at the new name belongs
to another file, so both are left alone and the rename notice says so. A
numbering shuffle (e.g. renumbering a whole shoot) is done as a safe two-pass
rename so nothing collides.

The preview shows each new name beside its old one when the panel has room, and
under it when it doesn't. *Rename preview* in Preferences ▸ Extensions can put
every new name on its own line instead.

| Token | Meaning | Example |
|---|---|---|
| `{name}` | Original name (no extension) | `IMG_1234` |
| `{seq}` / `{seq:4}` | Sequence number (padding from settings, or inline) | `001` / `0001` |
| `{letter}` / `{LETTER}` | Position letter (a, b … z, aa), always from `a` | `a` / `A` |
| `{folder}` | Containing folder | `Trip` |
| `{ext}` | Extension (the renamed file keeps its own) | `nef` |
| `{yyyy}` `{yy}` `{mon}` `{day}` | Capture date parts | `2026` `26` `06` `30` |
| `{hour}` `{min}` `{sec}` | Capture time parts | `14` `05` `42` |
| `{subsec}` / `{subsec:2}` | Subseconds from EXIF, as milliseconds (or an inline digit count) | `541` / `54` |
| `{date}` `{time}` | `yyyymmdd` / `hhmmss` | `20260630` `140542` |
| `{make}` `{model}` `{lens}` | Camera & lens | `NIKON` `Z8` |
| `{iso}` `{fnum}` `{shutter}` `{focal}` | Exposure | `400` `f2.8` `1_250` `35mm` |

Renaming uses Safelight's shared naming tokens. Safelight tidies every rendered
name: characters no file system takes become `_`, doubled separators collapse,
and separators or dots at either end are dropped, so `{name}` on
`_DSC3615.NEF` gives `DSC3615`.

Sequence **start**, **step**, zero-pad **digits**, and a **case** transform are
set in the panel, and named **presets** can be saved. Start, step and digits
number `{seq}`; `{letter}` always counts the selection from `a`.

`{subsec}` reads `SubSecTimeOriginal` from each file's own EXIF (first match of
Original / Digitized / plain `SubSecTime`), so a same-second burst renames to
unique timestamps — e.g. `20260715_120841.541.NEF`, `…841.555.NEF`,
`…841.577.NEF` from the built-in *Timestamp + subseconds* preset. Files without
subsecond EXIF resolve it to nothing, and so does a photo whose capture time
Safelight's catalogue doesn't have (its date tokens then show the import time);
before you apply, the panel says how many of the selected files that is.

## Metadata

Edit the high-value writable fields across one photo or a whole selection —
**creator**, **copyright**, **caption**, **keywords**, **capture time** (set an
absolute time, or *shift* every photo's own time earlier or later to fix a
camera clock), and **GPS** (degrees with N/S and E/W) — over a full-tag EXIF **inspector** (every IFD0 / Exif / GPS / Interop /
thumbnail tag the file carries, not just the handful the Info panel shows). The
inspector reads JPEG, TIFF and TIFF-based RAW (NEF, ARW, DNG, Panasonic RW2,
Olympus ORF…), Canon CR3 (its IFD0, Exif and GPS blocks) and Fujifilm RAF (the
EXIF in its embedded preview), and reads the file again after **Apply**. A
Panasonic RW2's documented IFD0 tags show under their Panasonic names (the
undocumented ones, such as `0x0039`–`0x0048` on newer bodies, show by id),
version tags such as `ExifVersion` and a UserComment read as text, and maker
notes, previews and other binary runs show by size, with their first bytes in
the tooltip.

Latitude runs 0–90 and longitude 0–180 (the hemisphere is picked beside each),
and a shift takes up to 72 hours and 59 minutes; **Apply** stays off while a
number is out of range.

A capture time you *set* or *shift* is written to `DateTimeOriginal`,
`DateTimeDigitized` and `DateTime` in a JPEG or TIFF, and to
`exif:DateTimeOriginal` in a sidecar. *Set* takes `YYYY:MM:DD HH:MM:SS` (or the
ISO form) and refuses a date or time that doesn't exist, such as month 13 or
30 February. *Shift* leaves a photo with no capture time as it is,
and the notice counts it as unchanged.

**How edits are written**

- **JPEG / TIFF** → written *in place* as native EXIF. Every rewritten buffer is
  re-parsed and validated (and for TIFF the pixel/thumbnail data is checked
  byte-for-byte) **before** it touches disk, so a file is never left damaged.
- **RAW and everything else** → a non-destructive **`.xmp` sidecar** next to the
  file (read back by this extension when Safelight scans the folder, so it
  still shows the values; Safelight's *Re-import* doesn't read them yet). If an
  in-place edit can't be done safely it falls back to a sidecar automatically
  rather than risking the original. Sidecars follow the naming shared with the
  XMP Tools extension: a RAW's is `NAME.xmp` (`DSC01234.ARW` → `DSC01234.xmp`),
  and any other format's is `NAME_ext.xmp` (`gradient.tif` →
  `gradient_tif.xmp`, `IMG.JPG` → `IMG_jpg.xmp`), so a RAW and its JPEG never
  share one. Edits merge into an existing sidecar without touching properties
  written by other tools. Sidecars this extension wrote under its old
  `DSC01234.ARW.xmp` naming migrate automatically on the next edit; foreign
  sidecars using that naming are read but never deleted.

**Undo:** writing metadata and renaming change files on disk, outside
Safelight's edit history, so Ctrl+Z doesn't reverse them. To go back, apply the
old values again or rename again.

Keywords are stored in the catalogue for every format (and in the sidecar for
RAW); the other fields are written into the file's EXIF for JPEG/TIFF.

### IPTC

The **IPTC** fields, grouped as Content, Rights, Location and Workflow:

| Field | XMP | IPTC-IIM |
|---|---|---|
| Title | `dc:title` | 2:05 Object Name |
| Headline | `photoshop:Headline` | 2:105 |
| Caption writer | `photoshop:CaptionWriter` | 2:122 |
| Copyright status | `xmpRights:Marked` | — |
| Rights usage terms | `xmpRights:UsageTerms` | — |
| Copyright info URL | `xmpRights:WebStatement` | — |
| Credit line | `photoshop:Credit` | 2:110 |
| Source | `photoshop:Source` | 2:115 |
| Creator's job title | `photoshop:AuthorsPosition` | 2:85 |
| Sublocation | `Iptc4xmpCore:Location` | 2:92 |
| City | `photoshop:City` | 2:90 |
| Province / state | `photoshop:State` | 2:95 |
| Country | `photoshop:Country` | 2:101 |
| Country code | `Iptc4xmpCore:CountryCode` | 2:100 |
| Job ID | `photoshop:TransmissionReference` | 2:103 |
| Instructions | `photoshop:Instructions` | 2:40 |

These always go to the `.xmp` sidecar, whatever the format, so an IPTC edit
never rewrites an original. For a JPEG captioned elsewhere (another editor, a
camera), the editor shows the XMP and IPTC-IIM already in the file until the
sidecar has its own value. Sidecars that keep these as attributes are read and
updated too.

**Templates** save the fields you filled in or changed under a name (a single
photo's own prefilled values stay out of it); choosing one fills those fields
in the form for the current selection, and **Apply** writes them.

**Variables:** every text field takes the rename tokens (`{date}`, `{yyyy}`,
`{name}`, `{seq}`, `{folder}`, `{make}`, `{model}`, …), filled in per photo
when you apply, so `{name} — {city}` style captions and `Shot {date}` headlines
work across a batch. Unknown `{words}` are left as typed, and spaces left at
either end (a token that resolved to nothing) are trimmed.

### Export

The Export panel gains an **IPTC metadata** section. With **Embed IPTC
metadata** on (it is off by default, like Safelight's own metadata option),
exported JPEGs carry creator, copyright, caption, keywords (unless *Include
keywords* is off) and the IPTC fields, as both an XMP packet and IPTC-IIM, the
forms picture desks and wire services read. Other formats export unchanged.

## Languages

From 1.5.0, on Safelight 3.2.11 or newer, the panel, its grid-menu items and Preferences ▸ Advanced EXIF Tools follow Safelight's language: English, French, German, Simplified Chinese and Traditional Chinese. The translations are in `locales/`, keyed by the English text. Tag names in the inspector, rename tokens and the IPTC metadata settings in the Export panel stay in English.

## Install

Install from the in-app **Extensions** store, or clone this repo into
`userData/plugins/`. Requires **Safelight 3.2.11+**.

## Build

```
npm install
npm run build      # bundles src/ → dist/index.js (committed)
npm run typecheck
```

React is left external and taken from `api.react`; the single ESM bundle exports
`activate(api)`.

## Licence

MIT © Anthony Reimche
