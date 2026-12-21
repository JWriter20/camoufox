#!/usr/bin/env python3
"""Regenerate the camoucat package's fonts.json FROM the actual bundled fonts.

fonts.json[os] is the pool the per-launch font draw reports from
(fingerprints._generate_random_font_subset) and the list update_fonts() merges
in for callers that pass their own `fonts=`. Every name in it MUST be a family
the packaged browser can render under that OS's bundled fontconfig, or the
browser reports a font it cannot draw (a reverse leak). So this script reads
the group directories that OS reads with fc-scan (bundle/fonts/groups.json
stores each face once, under the set of OSes that use it), and then keeps only
the names a real machine of that OS reports: the per-OS font manifest
(scripts/data/font-manifests.json) and every family BrowserForge records for
Firefox on that OS, whose font lists the launcher draws:

  reportable[os] = fc-scan(the groups <os> reads)         # what fontconfig publishes
                 + SCAN_FAMILIES additions                 # opsz instance families
                 + ALIASES (rewritten by fonts.conf)       # Courier -> Courier New ...
                 + SHIPPED_BY_BROWSER                      # Twemoji Mozilla
                 INTERSECT names(font-manifests.json)      # OS-version bases + MARKER_FONTS
                           + browserforge_families(os)     # real Firefox font lists
                 + REPORTABLE_EXTRA                        # camoucat-only additions

The intersection is deliberate: the bundle carries families a real OS never
presents as families (weight-variant subfamilies such as "Barlow Black" that
DirectWrite folds into "Barlow", the bare "Sitka" and "Segoe UI Variable"
umbrella names, CJK families a stock Windows install does not report), and
those stay renderable but are never reported. The renderable-but-unreported names
are written next to the output (fonts.json.unreported.txt is NOT produced in
the package; pass --dump-union to see them) so the gap stays visible.

Usage (build machine, after the bundle changed):
    python3 scripts/gen-fonts-json.py [--camoucore DIR] [--bundle bundle/fonts]
                                      [--out <camoucore>/python/camoucat/src/fonts.json]
                                      [--manifest scripts/data/font-manifests.json]
                                      [--print-bases] [--dump-union DIR]

It also writes font-lists.json beside fonts.json: the real Firefox font lists
whose every family renders, which the launcher draws a non-native identity's
fonts from. The manifest lists, per OS, the base font sets of each OS version
(with their real-world share), which an identity on its host's own OS claims.
--print-bases prints
the OS base lists (intersected with the result) and writes the essential floor
to the camoucat package's essential-fonts.json, which both launchers read and which
must be kept in step with this file.

The driver's data files live in https://github.com/CamouBrowser/camoucore, so
this reads and writes a camoucore checkout (--camoucore DIR, $CAMOUCORE_DIR, or
../camoucore beside this repository; see _camoucat_package.py). Commit the
output there, in a camoucore pull request. Imported without a checkout (the
tests do, for ALIASES), it reads the installed driver instead.
"""
import argparse
import json
import os
import subprocess
import sys

from _camoucat_package import add_camoucore_argument, camoucore_package_dir, package_dir
from _font_bundle import read_groups, require_bundle

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# Read from the camoucore checkout when there is one, else the installed driver;
# written only to the checkout (main() refuses otherwise).
_CHECKOUT = camoucore_package_dir(required=False)
PACKAGE = str(_CHECKOUT or package_dir())
OSDIRS = {'win': 'windows', 'mac': 'macos', 'lin': 'linux'}
FONT_EXT = ('.ttf', '.otf', '.ttc', '.dfont')

# Mirrors the <match target="scan"> block in bundle/fontconfig/windows/fonts.conf.
SCAN_FAMILIES = {
    'win': {
        'Sitka': ['Sitka Small', 'Sitka Subheading', 'Sitka Heading', 'Sitka Display', 'Sitka Banner'],
        'Segoe UI Variable': ['Segoe UI Variable Small', 'Segoe UI Variable Text', 'Segoe UI Variable Display'],
    },
    'mac': {
        'Noto Sans Meetei Mayek': ['Noto Sans MeeteiMayek'],
        'Noto Sans New Tai Lue': ['Noto Sans NewTaiLue'],
        'Noto Sans Old Persian': ['Noto Sans OldPersian'],
        'Noto Sans Pau Cin Hau': ['Noto Sans PauCinHau'],
        'Noto Sans Warang Citi': ['Noto Sans WarangCiti'],
        'STSong': ['华文宋体'],
        'Nanum Gothic': ['NanumGothic'],
        'Nanum Myeongjo': ['NanumMyeongjo'],
        'Osaka': ['Osaka-Mono'],
    },
    'lin': {},
}

# Mirrors the alias block in bundle/fontconfig/windows/fonts.conf: names with no
# file of their own that fonts.conf rewrites to a bundled target. The target
# MUST be bundled.
ALIASES = {
    'win': {
        'Courier': 'Courier New',
        'Helvetica': 'Arial',
        'MS Sans Serif': 'Microsoft Sans Serif',
        'Small Fonts': 'Arial',
        'MS Serif': 'Times New Roman',
        'Roman': 'Times New Roman',
        'Times': 'Times New Roman',
        'Calibri Light': 'Calibri',
        'Candara Light': 'Candara',
        'Corbel Light': 'Corbel',
        'Leelawadee UI Semilight': 'Leelawadee UI',
        'Nirmala Text Semilight': 'Nirmala UI',
        'Nirmala UI Semilight': 'Nirmala UI',
        'Script': 'Segoe Script',
        'Franklin Gothic': 'Franklin Gothic Medium',
    },
    # macOS registers each weight of these TTCs as its own family, which
    # fontconfig and fc-scan do not, so they are listed here, reported by each
    # OS version that has the base family; bundle/fontconfig/macos/fonts.conf
    # rewrites each to its base family.
    'mac': {
        'American Typewriter Semibold': 'American Typewriter',
        'Apple SD Gothic Neo ExtraBold': 'Apple SD Gothic Neo',
        'Futura Bold': 'Futura',
        'InaiMathi Bold': 'InaiMathi',
        'Kohinoor Devanagari Medium': 'Kohinoor Devanagari',
        'Noto Sans Canadian Aboriginal Regular': 'Noto Sans Canadian Aboriginal',
        'STIX Two Math Regular': 'STIX Two Math',
        'STIX Two Text Regular': 'STIX Two Text',
        'PingFang MO': 'PingFang HK',
        'GB18030 Bitmap': 'STSong',
    },
    # Metric-compatible aliases every stock Linux fontconfig ships
    # (30-metric-aliases.conf, copied into bundle/fontconfig/linux/fonts.conf):
    # a page asking for Arial gets Liberation Sans at Arial's exact metrics, so
    # a real Ubuntu Firefox "has" these names. Targets are all bundled.
    'lin': {
        'Arial': 'Liberation Sans',
        'Arial Narrow': 'Liberation Sans Narrow',
        'Helvetica': 'Liberation Sans',
        'Helvetica Narrow': 'Nimbus Sans Narrow',
        'Times': 'Liberation Serif',
        'Times New Roman': 'Liberation Serif',
        'Courier': 'Liberation Mono',
        'Courier New': 'Liberation Mono',
        'Calibri': 'Carlito',
        'Cambria': 'Caladea',
        'Palatino': 'P052',
        'Palatino Linotype': 'P052',
        'Bookman Old Style': 'URW Bookman',
        'Century Schoolbook': 'C059',
        'Symbol': 'Standard Symbols PS',
        'Nimbus Sans L': 'Nimbus Sans',
        'Nimbus Roman No9 L': 'Nimbus Roman',
        'Nimbus Mono L': 'Nimbus Mono PS',
        'Standard Symbols L': 'Standard Symbols PS',
        'Dingbats': 'D050000L',
    },
}

# Families the BROWSER ships (dist/bin/fonts/TwemojiMozilla.ttf, staged by the
# Firefox build into the same fonts/ dir the bundled fontconfig scans), so an
# fc-scan over bundle/fonts cannot see them. The manifest lists it for win only
# (it is in the Windows base, measured); lin keeps camoucat's long-standing
# CreepJS marker.
SHIPPED_BY_BROWSER = {'win': ['Twemoji Mozilla'], 'mac': [], 'lin': ['Twemoji Mozilla']}

# The CreepJS OS-marker families the font draw adds back after the random
# subset (when bundled). They are reportable even when no base or addition
# names them, so they count as wanted here.
with open(os.path.join(PACKAGE, 'launcher-constants.json'), encoding='utf-8') as _fh:
    MARKER_FONTS = json.load(_fh)['markerFonts']

# Reportable names that are NOT in the manifest for that OS. Each entry is a
# deliberate camoucat deviation and must be renderable (checked below).
REPORTABLE_EXTRA = {
    'win': [],
    'mac': [],
    # Firefox exposes its bundled Twemoji Mozilla to content on Linux; it has
    # been a Linux marker font since the font draw was introduced.
    'lin': ['Twemoji Mozilla'],
}


def bundle_dirs_for(bundle, os_key):
    """The group directories this OS renders from."""
    _, read_by = read_groups(bundle)
    return [os.path.join(bundle, g) for g in read_by[os_key]]


def scan_families(directory):
    """Families fontconfig publishes from one directory, or several.

    The bundle stores each face once, in a directory named for the set of OSes
    that use it (bundle/fonts/groups.json), so an OS's renderable set is the
    union of the groups its letter appears in -- not one per-OS directory.
    """
    directories = [directory] if isinstance(directory, str) else list(directory)
    files = []
    for d in directories:
        if not os.path.isdir(d):
            sys.exit(f'bundle dir missing: {d}')
        for dp, _dn, fn in os.walk(d):
            for f in fn:
                if f.lower().endswith(FONT_EXT):
                    files.append(os.path.join(dp, f))
    if not files:
        sys.exit(f'no font files under {directories} (is the bundle restored?)')
    fams = set()
    # fc-scan takes many files at once; chunk to keep argv bounded.
    for i in range(0, len(files), 200):
        out = subprocess.run(
            ['fc-scan', '--format', '%{family}\n', *files[i:i + 200]],
            capture_output=True, text=True, check=True,
        ).stdout
        for line in out.splitlines():
            for fam in line.split(','):
                fam = fam.strip()
                if fam:
                    fams.add(fam)
    return fams


def load_manifest(args):
    with open(args.manifest, encoding='utf-8') as fh:
        return json.load(fh)


def manifest_names(man, os_key):
    names = set()
    for base in man[os_key]['bases'].values():
        names.update(base['fonts'])
    return names


def browserforge_lists(os_key):
    """[(font list, probability)]: the Firefox font lists BrowserForge records on this OS."""
    from browserforge import Generator
    return Generator().trace('fonts', browser='firefox', os={'win': 'windows', 'mac': 'macos', 'lin': 'linux'}[os_key])


def drawable_lists(lists, reportable):
    """The lists every family of which this OS's bundle renders, their probabilities renormalised:
    what the launcher draws a non-native identity's fonts from (font-lists.json)."""
    keep = [(sorted(fonts), p) for fonts, p in lists if set(fonts) <= reportable]
    total = sum(p for _, p in keep)
    keep.sort(key=lambda lp: (-lp[1], lp[0]))
    return [{'p': round(p / total, 6), 'fonts': fonts} for fonts, p in keep]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--bundle', default=os.path.join(REPO, 'bundle', 'fonts'))
    add_camoucore_argument(ap)
    ap.add_argument('--out', default=None, help='default: fonts.json in the camoucore checkout')
    ap.add_argument('--manifest', default=os.path.join(REPO, 'scripts', 'data', 'font-manifests.json'),
                    help='per-OS font manifest (OS-version bases)')
    ap.add_argument('--print-bases', action='store_true', help='print OS base lists as Python literals')
    ap.add_argument('--dump-union', default=None, help='dir to write <os>-union.txt / <os>-unreported.txt')
    args = ap.parse_args()
    if args.out is None:
        args.out = os.path.join(str(camoucore_package_dir()), 'fonts.json')
    require_bundle(args.bundle)

    man = load_manifest(args)
    result = {}
    font_lists = {}
    bases_out = {}
    for os_key in OSDIRS:
        union = scan_families(bundle_dirs_for(args.bundle, os_key))
        for src, added in SCAN_FAMILIES[os_key].items():
            if src in union:
                union.update(added)
        for name, target in ALIASES[os_key].items():
            if target not in union:
                sys.exit(f'{os_key}: alias {name} -> {target}: target is not bundled')
            union.add(name)
        union.update(SHIPPED_BY_BROWSER[os_key])

        lists = browserforge_lists(os_key)
        real = {family for fonts, _ in lists for family in fonts}
        wanted = manifest_names(man, os_key) | set(MARKER_FONTS[os_key]) | real
        # Gecko looks families up case-insensitively, and real lists hold both spellings ("AVENIR").
        renderable = {name.lower() for name in union}
        reportable = {name for name in wanted if name.lower() in renderable}
        # An alias renders through fonts.conf wherever its target is bundled, and
        # only when the identity's list claims it (font-hijacker.patch), so every
        # one is reportable.
        reportable |= set(ALIASES[os_key])
        # Families whose mere presence makes CreepJS-class detectors infer
        # Windows 11 (measured 2026-09-14: a Linux identity that drew Cascadia
        # was read as "Windows 11 vs UA Linux"). The manifest models them as a
        # rare developer install on Linux/macOS; the detector cost outweighs the
        # realism, so they are never reported (or rendered) off Windows.
        if os_key in ('lin', 'mac'):
            reportable -= {'Cascadia Code', 'Cascadia Mono', 'Cascadia Code PL', 'Cascadia Mono PL'}
        for name in REPORTABLE_EXTRA[os_key]:
            if name not in union:
                sys.exit(f'{os_key}: REPORTABLE_EXTRA {name} is not renderable')
            reportable.add(name)
        unbundled = sorted(name for name in wanted if name.lower() not in renderable)
        font_lists[os_key] = drawable_lists(lists, reportable)
        print(f'{os_key}: {len(font_lists[os_key])} of {len(lists)} real Firefox font lists render, '
              f'{sum(p for fonts, p in lists if set(fonts) <= reportable):.1%} of them by probability',
              file=sys.stderr)
        unreported = sorted(union - reportable)
        result[os_key] = sorted(reportable)
        print(f'{os_key}: {len(union)} renderable families from '
              f'{"+".join(os.path.basename(d) for d in bundle_dirs_for(args.bundle, os_key))}, '
              f'{len(result[os_key])} reportable, {len(unreported)} renderable-but-unreported, '
              f'{len(unbundled)} manifest names unbundled', file=sys.stderr)
        if real - reportable:
            print(f'{os_key}: BrowserForge families the bundle cannot render: {sorted(real - reportable)}',
                  file=sys.stderr)
        if args.dump_union:
            os.makedirs(args.dump_union, exist_ok=True)
            for tag, data in (('union', sorted(union)), ('unreported', unreported), ('unbundled', unbundled)):
                with open(os.path.join(args.dump_union, f'{os_key}-{tag}.txt'), 'w', encoding='utf-8') as fh:
                    fh.write('\n'.join(data) + '\n')
        # A base "has" an alias name fonts.conf rewrites only when it has the
        # target: the alias renders only through it. Calibri and Cambria
        # (Carlito, Caladea) are LibreOffice's on Linux, not a stock Ubuntu's;
        # every Linux identity claimed them, and only Windows' own files, which
        # the bundled-font activation leaked to every OS, rendered them.
        bases_out[os_key] = {
            key: sorted(fonts | {name for name, target in ALIASES[os_key].items() if target in fonts})
            for key, base in man[os_key]['bases'].items()
            if base['fonts'] and not base.get('deferred')
            for fonts in [set(base['fonts']) & reportable]
        }

    with open(args.out, 'w', encoding='utf-8') as fh:
        # Same shape as before: {"win": [...], "mac": [...], "lin": [...]}, each
        # list sorted, tab-indented and wrapped so diffs stay reviewable.
        fh.write('{\n')
        for i, os_key in enumerate(('win', 'mac', 'lin')):
            rows, row = [], []
            for name in result[os_key]:
                row.append(json.dumps(name, ensure_ascii=False))
                if len(', '.join(row)) > 88:
                    rows.append('\t\t' + ', '.join(row))
                    row = []
            if row:
                rows.append('\t\t' + ', '.join(row))
            fh.write(f'\t"{os_key}": [\n' + ',\n'.join(rows) + '\n\t]' + (',' if i < 2 else '') + '\n')
        fh.write('}\n')
    print(f'wrote {args.out}', file=sys.stderr)
    lists_out = os.path.join(os.path.dirname(args.out), 'font-lists.json')
    with open(lists_out, 'w', encoding='utf-8') as fh:
        # One list per line, so a data update diffs by list.
        fh.write('{\n')
        for i, os_key in enumerate(('win', 'mac', 'lin')):
            rows = ',\n'.join('\t\t' + json.dumps(entry, ensure_ascii=False) for entry in font_lists[os_key])
            fh.write(f'\t"{os_key}": [\n{rows}\n\t]' + (',' if i < 2 else '') + '\n')
        fh.write('}\n')
    print(f'wrote {lists_out}', file=sys.stderr)

    if args.print_bases:
        for os_key, bases in bases_out.items():
            for key, fonts in bases.items():
                print(f'# {os_key} base {key}: {len(fonts)} families')
                print(json.dumps(fonts, ensure_ascii=False))

        # _ESSENTIAL_FONTS_* is the floor UNDER whichever base was drawn, so it
        # is the INTERSECTION of the bases, not any one of them. Making it a
        # superset of one base silently forces that base's exclusive families
        # onto every identity -- which is what made a macOS 26 identity keep
        # claiming 131 Sonoma-only families. The alias names come with each
        # base (bases_out) where their target is in it.
        essential = {}
        for os_key in OSDIRS:
            bases = list(bases_out[os_key].values())
            if not bases:
                continue
            common = set(bases[0])
            for b in bases[1:]:
                common &= set(b)
            common &= set(result[os_key])
            suffix = {'win': 'WINDOWS', 'mac': 'MACOS', 'lin': 'LINUX'}[os_key]
            print(f'# _ESSENTIAL_FONTS_{suffix}: {len(common)} families '
                  f'(intersection of {len(bases)} base(s) + aliases)')
            essential[os_key] = sorted(common)
        path = os.path.join(str(camoucore_package_dir()), 'essential-fonts.json')
        # Both launchers read every OS's list at import, so a file missing one
        # breaks `import camoucat`. Keep the old file rather than write that.
        missing = [k for k in OSDIRS if k not in essential]
        if missing:
            sys.exit(f'not writing {path}: no OS bases for {", ".join(missing)} '
                     f'in the manifest')
        with open(path, 'w', encoding='utf-8') as f:
            f.write('{\n' + ',\n'.join(f'  {json.dumps(k)}: {json.dumps(v, ensure_ascii=False)}'
                                        for k, v in essential.items()) + '\n}\n')
        print(f'wrote {path}')


if __name__ == '__main__':
    main()
