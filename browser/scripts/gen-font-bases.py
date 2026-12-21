#!/usr/bin/env python3
"""Regenerate the camoucat package's font-bases.json from the per-OS font manifest.

The manifest (scripts/data/font-manifests.json) lists each OS version's own font
set with its real-world share. font-bases.json is that list projected onto the
families Camoucat can report (fonts.json, which scripts/gen-fonts-json.py
generates from the bundle): an identity on its host's own OS claims its base,
and a Linux identity's voices follow the Ubuntu release it draws.

Usage (after the bundle or the manifest changed, and AFTER gen-fonts-json.py):
    python3 scripts/gen-font-bases.py [--camoucore DIR]

fonts.json and font-bases.json are the driver's, in
https://github.com/CamouBrowser/camoucore: this reads and writes a camoucore
checkout (--camoucore DIR, $CAMOUCORE_DIR, or ../camoucore beside this
repository; see _camoucat_package.py). Commit the output there, in a camoucore
pull request.
"""

import argparse
import json
import os

from _camoucat_package import add_camoucore_argument, camoucore_package_dir

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OS_KEYS = ('win', 'mac', 'lin')


def build_bases(manifest, reportable):
    """The reportable projection of each OS's VERSION BASES, with their weights.

    A real machine has exactly one OS-version base, in full. Windows 11's base is Windows 10's plus a handful of
    families, but macOS 26's is not a superset of Sonoma's -- each has families
    the other does not -- so the bases have to be drawn as whole alternatives
    rather than as "core plus the newer version's extras".
    """
    out = {}
    for os_key in OS_KEYS:
        pool = set(reportable.get(os_key, []))
        bases = []
        for base_id, base in manifest[os_key]['bases'].items():
            if not base.get('weight'):
                continue
            fonts = [f for f in base['fonts'] if f in pool]
            if not fonts:
                continue
            bases.append({'id': base_id, 'weight': base['weight'], 'fonts': fonts})
        total = sum(b['weight'] for b in bases)
        if total:
            for b in bases:
                b['weight'] = round(b['weight'] / total, 6)
        out[os_key] = bases
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--manifest', default=os.path.join(REPO, 'scripts', 'data', 'font-manifests.json'))
    add_camoucore_argument(ap)
    ap.add_argument('--fonts', default=None, help='default: fonts.json in the camoucore checkout')
    ap.add_argument('--out', default=None, help='default: font-bases.json in the camoucore checkout')
    args = ap.parse_args()
    if None in (args.fonts, args.out):
        package = str(camoucore_package_dir())
        args.fonts = args.fonts or os.path.join(package, 'fonts.json')
        args.out = args.out or os.path.join(package, 'font-bases.json')

    with open(args.manifest) as fh:
        manifest = json.load(fh)
    with open(args.fonts) as fh:
        reportable = json.load(fh)

    bases = build_bases(manifest, reportable)
    with open(args.out, 'w') as fh:
        json.dump(bases, fh, indent=1, ensure_ascii=False, sort_keys=False)
        fh.write('\n')
    for os_key in OS_KEYS:
        for b in bases[os_key]:
            print('%s: base %-10s weight=%-8s %d families' % (os_key, b['id'], b['weight'], len(b['fonts'])))
    print('wrote %s' % args.out)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
