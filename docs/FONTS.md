# Bundled fonts: what ships, what is reported, how to verify

Camoucat ships its own fonts so that font enumeration and text rendering are a
property of the *claimed* OS rather than of the host. There are two halves: a
font bundle (`browser/bundle/fonts/`) and one fontconfig per OS
(`browser/bundle/fontconfig/<os>/fonts.conf`). The data the launcher draws from
(`fonts.json`, `font-lists.json`, `font-bases.json` and `essential-fonts.json`
in the driver's [`camoucore/camoucat/`](https://github.com/CamouBrowser/camoucore/blob/main/python/camoucat/src), in
camoucore) is generated against that bundle and must be regenerated
with it. The marker fonts and Windows 11 marker fonts, in `markerFonts` and
`windows11MarkerFonts` of the driver's `launcher-constants.json`, are
kept by hand and must name fonts the bundle has.

## Getting the bundle

The bundle is **a release asset, not repo content**: 1616 faces, 2.6 GB
extracted. It cannot live in git: GitHub caps a tracked
file at 100 MiB (`Apple Color Emoji.ttc` alone is 183 MiB) and an `.xz` archive
cannot be delta-compressed, so every font update would append another archive
to history forever. Release assets allow 2 GB per file, which fits the
whole bundle with no splitting and no LFS. It is the same trust model the build
already uses for the Firefox source itself.

```
make -C browser fetch-fonts     # download + verify the archive (browser/bundle/fonts-bundle-*.tar.xz)
make -C browser fonts-extract   # ...and unpack it to browser/bundle/fonts/   (gitignored)
make -C browser fonts-check     # verify the archive against the pin; non-zero if absent
make -C browser fonts-clean     # drop the extracted tree
```

`browser/scripts/data/font-bundle.json` pins the tag, asset name, size and **sha256**,
so a given commit expects one exact bundle and a truncated or substituted
download fails loudly instead of silently producing a browser that reports fonts
it cannot draw. `make fonts-extract` stamps the unpacked tree with that sha256
(`browser/bundle/fonts/.bundle-sha256`), so re-running it is free — which is what lets
`package-*` and `stage-fonts` depend on it unconditionally.

The asset is hosted by this repository, never by a fork: a build input that
lives in someone's personal account breaks the moment that account renames the
repo or deletes the release.

Publishing a new bundle: rebuild the archive, `python3 browser/scripts/fetch-fonts.py
--write-spec <archive> --tag font-bundle-vN`, then upload it under that tag.
Font-bundle tags do not match `release.yml`'s `vX.Y.Z` trigger, so they do not
start a release, and they carry no `manifest.json`, so no library pairs with them.

## Layout: each face stored once

A face used by several OSes is stored **once**, in a directory named for the set
of OSes that use it. `browser/bundle/fonts/groups.json` records which groups each OS
reads.

| group | faces | read by |
|-------|------:|---------|
| `LMW` | 326 | all three |
| `LM`  |  92 | Linux + macOS |
| `LW`  |  81 | Linux + Windows |
| `MW`  |  53 | macOS + Windows |
| `L`   | 344 | Linux only |
| `M`   | 353 | macOS only |
| `W`   | 367 | Windows only |

An OS reads the four groups its letter appears in: Linux `L+LM+LMW+LW` (843
faces), macOS `LM+LMW+M+MW` (824), Windows `LMW+LW+MW+W` (827). Storing a full
copy per OS instead made 41% of the bundle byte-identical duplicates (2955 files
/ 3.96 GB became 1513 / 2.16 GB in the first bundle) while leaving every OS's
set unchanged.

The second bundle (`font-bundle-v2`) added the families real Firefox devices
report that the first could not draw: the Office and optional-feature fonts of
Windows 11, the fonts macOS downloads on demand (Hei, Kaiti, Yu Gothic, Osaka,
Toppan, Nanum and others) taken from macOS 27, and on Linux Bitstream Vera,
Adwaita, the Noto CJK extra weights, the static Open Sans and STIX Two faces,
Droid Sans Mono and Syriac Edessa, from their Debian and GNOME packages.

Every package ships **all seven groups**, so the fingerprint is built from the
fonts actually available. What differs is how they are gated:

- **Linux packages** keep the group subdirectories and `groups.json`.
  `utils._generate_fontconfig` reads it at launch and hands fontconfig one
  `<dir>` per group the claimed OS reads. The parent is never named, because
  fontconfig scans `<dir>` **recursively** — naming it would put every other
  OS's faces on the search path.
- **macOS and Windows packages** flatten the groups into one directory: CoreText
  and DirectWrite activate a single directory and cannot read subfolders. There
  is no directory gate on those hosts; the allowlist in
  `browser/patches/font-hijacker.patch` is what restricts a lookup. Basenames therefore
  must not collide within a package's group set, which `verify-fonts.py` checks.
- **On Linux, a launch without the launcher's config gets the host's fonts.**
  It claims no OS, fontconfig uses the host's own configuration, and
  `font-hijacker.patch` adds only the files directly in `fonts/` (Firefox's
  `TwemojiMozilla.ttf`), as stock does, never the group subdirectories.
  `browser/tests/playwright/patches/bare-launch-host-fonts.py` checks it.
- **On Windows, a launch without the launcher's config gets the host's fonts
  too.** It claims no OS, so it is treated as a native Windows identity: of
  `fonts/`, DirectWrite registers `TwemojiMozilla.ttf` alone (#1045).
- **On a macOS host, a file holding a hidden system face (a PostScript name
  starting with `.`) is never activated.** WebRender loads those by name and gets
  the host's copy, so the UI drew wrong glyphs (#918). Check it on a Mac with
  `browser/scripts/check-macos-hidden-fonts.py`.

This replaced the 455 `<glob>` duplicate-face rejects the Windows fontconfig used
to carry. They were redundant under grouping and also unsound: 114 bundled
filenames contain `[ ]` (e.g. `ReemKufi[wght].ttf`), which fontconfig parses as a
character class, so those rejects silently matched nothing.

## The two invariants

**1. Everything reported must be renderable.** Every family the launcher may
report for an OS must be one the packaged browser can draw under that OS's
bundled fontconfig. `font-hijacker.patch` prunes lookups by family name both
before and after fontconfig substitution, so a reported name fontconfig cannot
resolve measures as the fallback (a **reverse leak**), and an alias renders only
when the list claims the alias itself. An early `fonts.json[mac]` carried 70
names of the first kind (Hiragino etc.); the current lists carry none.

**2. Nothing outside an OS's groups may be reachable.** The converse, and the
one the group layout exists to enforce: a Windows identity must not be able to
render a macOS-only face, or an emoji/CJK glyph can fall back to Segoe UI Emoji
or PingFang on a machine claiming Linux. No reported name reveals this, and no
draw test can see it — it is checked directly, by asking fontconfig for every
file it can reach under each OS's conf and requiring all of them to sit inside
that OS's own groups (827 / 824 / 843 faces).

The reverse direction of invariant 1 is deliberately loose: an OS renders more
families than it ever reports (546 renderable vs 292 reportable on Windows,
1064 vs 562 on macOS, 669 vs 366 on Linux; `gen-fonts-json.py --dump-union`
lists the gap). Those are names a real OS never presents as a family — weight-variant
subfamilies DirectWrite folds into their parent ("Barlow Black"), the bare
`Sitka` / `Segoe UI Variable` umbrella names, and CJK families a stock install
does not report. They stay renderable but unreported.

## How `fonts.json` is derived (`browser/scripts/gen-fonts-json.py`)

```
reportable[os] = fc-scan(the groups <os> reads)          families fontconfig publishes
               + SCAN_FAMILIES                           Sitka * / Segoe UI Variable * (scan-time matches)
               + ALIASES                                 names fonts.conf rewrites to a bundled target
               + SHIPPED_BY_BROWSER                      Twemoji Mozilla (from the Firefox build)
               ∩ names(browser/scripts/data/font-manifests.json  OS-version bases, marker fonts and
                       + BrowserForge's Firefox font lists)  every family BrowserForge records for that OS
               + ALIASES, REPORTABLE_EXTRA               forced in
```

Matching is case-insensitive, as Gecko's lookup is. The same run writes
`font-lists.json`: every Firefox font list BrowserForge records for the OS whose
families all render, with its probability, renormalised over those lists. It
prints the families BrowserForge records that the bundle cannot render, and the
share of real lists that are drawable.

Namespace matters here and is easy to get wrong: Windows and macOS enumerate the
**legacy family** (nameID 1), while Linux enumerates through **fontconfig**.
`system_profiler` and WPF report *typographic* families (nameID 16), a different
namespace — a list gathered that way will disagree with what a browser sees.

`--print-bases` prints the OS base lists intersected with the result and writes
them to `essential-fonts.json`. Each OS's list there is the
**intersection** of an OS's bases, never a superset: a name present in only one
version's base must not be forced onto every identity, or that version's base
becomes a no-op.

Regenerate together whenever the bundle changes:

```
python3 browser/scripts/gen-fonts-json.py           # fonts.json + font-lists.json
python3 browser/scripts/gen-font-bases.py           # font-bases.json
python3 browser/scripts/gen-fonts-json.py --print-bases   # essential-fonts.json
python3 browser/scripts/verify-fonts.py             # must pass before committing
```

Deliberate choices:

- **Windows aliases are unconditional.** The GDI-substitution and
  Light/Semilight rules (`Courier -> Courier New`, `Helvetica -> Arial`,
  `Calibri Light -> Calibri`, ...) and the families Windows has as `.fon` files
  FreeType cannot read (`Script -> Segoe Script`) are unconditional in
  `browser/bundle/fontconfig/windows/fonts.conf`, because every Windows install
  resolves them and there is no per-launch fontconfig hook.
- **macOS TTC weight names are reported.** The confs rewrite `American
  Typewriter Semibold`, `Futura Bold`, `STIX Two Math Regular`, ... to their base
  family. A real Mac registers those as families but `fc-scan` cannot see them,
  so the ones whose target is bundled are forced in.
- **An alias renders only when the list claims it.** fontconfig's `binding="same"`
  aliases (`Century -> C059`, `Calibri -> Carlito`) are followed by Gecko, and
  `font-hijacker.patch` checks the name the page asked for before the
  substitution, so a Linux list with `C059` and without `Century` measures
  `Century` as missing, as real Firefox on Linux does.
  `browser/tests/playwright/patches/font-alias-allowlist.py` checks it.
- **`Twemoji Mozilla` is reportable on Linux** (a CreepJS Linux marker, and
  Firefox exposes its bundled font to content). Not reported on macOS.

## The per-launch draw (`fingerprints._generate_random_font_subset`)

An identity reports one font list a real Firefox device of its OS reported,
drawn from `font-lists.json` by how common it is. A list put together from
parts, a base plus independent additions, is a combination no device may have,
and a page that compares an identity's fonts with real devices of its kind can
tell.

| OS | real lists | drawable | share of real devices drawable |
|----|-----------:|---------:|-------------------------------:|
| Windows | 55 | 54 | 98.9% |
| macOS | 12 | 10 | 96.1% |
| Linux | 67 | 62 | 88.9% |

A list with a family the bundle cannot render is never drawn: claiming it
would report a font that measures as the fallback.

For a **native** identity (the host's own OS) on macOS and Windows the draw
claims the OS base only (`essential-fonts.json`), because the real system fonts
are the right ones there and `font-hijacker.patch` does not activate the bundle.
On a Windows host the Windows 11 marker families are *subtracted* when the host
cannot render them, rather than added when it can; claiming a marker the host
lacks is the leak.

`font-bases.json` (the OS-version bases with their weights) is also what a
Linux identity's voices follow: one Ubuntu release, drawn by weight.

The driver's `tests/test_font_distribution.py` covers the draw: every draw is a
recorded list, each list is drawn at its recorded rate (binomial tolerance at
5σ), every recorded list renders, and one identity always draws the same list.

## fontconfig parity

Linux: generics resolve as a stock Ubuntu does (`sans-serif` → Noto Sans,
`serif` → Noto Serif, `monospace` → DejaVu Sans Mono, `cursive` → Z003),
`hintstyle` is `hintslight`, and the stock metric aliases (30-metric-aliases),
49-sansserif, urw-base35 and the non-Latin rule files are merged in stock
`conf.d` order. Windows: `sans-serif` → Arial, `serif` → Times New Roman,
`monospace` → Consolas, `cursive` → Comic Sans MS, plus `MS Shell Dlg 2 ->
Tahoma`, the `Sitka` / `Segoe UI Variable` scan-time instance families and the
alias block above. macOS: Helvetica / Times / Menlo / Apple Chancery / Zapfino. All three
carry stock's 49-sansserif rule, so a family the bundle lacks (the desktop's
UI font, which the browser chrome asks for) resolves to the default sans, not
to whichever face fontconfig scores best (Cascadia Code).
`system-ui` is left to Gecko, which resolves it itself. The
`<dir prefix="cwd">fonts</dir>` line that `utils.py` rewrites is kept in all
three — `verify-fonts.py` fails if it is missing.

## Verifying

```
python3 browser/scripts/verify-fonts.py          # full: builds a fontconfig cache over the bundle, minutes on first run
python3 browser/scripts/verify-fonts.py --quick  # constants, draws and layout only
cd python && python3 -m pytest -q -k "font or humanize or launch_environment"
```

The full run checks, per OS: `fonts.json[os]` ⊆ what `fc-list` publishes (aliases
resolved via `fc-match`), no file reachable outside that OS's groups, generics
resolve to a reportable family, an unknown family resolves to the default sans, essential / variant / marker ⊆ `fonts.json`,
every list `font-lists.json` draws from and 20 draws stay inside `fonts.json`, each face stored exactly once, no subfolders, and no
basename collisions within a package's group set. The release runs the full
check; every pull request runs `--quick` on the fonts its build carries,
which skips fc-list but still checks that an unknown family resolves to the
default sans.

## Known residue

- **Some real lists are not drawable.** The bundle cannot render `ZWAdobeF`
  (Windows, 1% of lists), `BIZ UDGothic` and `BIZ UDMincho` (macOS, 3.9%), or,
  on Linux, the Japanese Windows fonts a few devices carry (Meiryo UI and its
  set) and a tail of families single devices report. Those lists are never
  drawn, so the identities under-represent them.
- **The macOS base weights (0.20 / 0.65 / 0.15) are estimates.** They decide
  only a native macOS identity's base. There is no version-share data source
  behind them.
- **Rendering is Linux's.** A Windows or macOS identity on a Linux host reports
  and draws that OS's families, rasterised by FreeType, not by DirectWrite or
  CoreText.
