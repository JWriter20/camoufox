"""
A family the identity's font list leaves out stays missing on Linux, alias or not.

The bundled fontconfig/linux/fonts.conf carries stock Ubuntu's binding="same"
aliases (Century -> C059, ITC Zapf Dingbats -> D050000L, ...), and Gecko follows
them. The font allowlist was checked against the family fontconfig substituted,
not the one the page asked for, so every alias of a listed target rendered:
"Century" measured as C059 on every Linux identity that listed C059. Real
Firefox on Linux reports C059 without Century, so the page saw a font the
identity does not claim, and one no real device of its kind shows.

The launch lists every family the Linux bundle reports except the alias names,
so each alias's target is listed and the alias is not.

What PASS means: no alias name is detected, and every target it points at is.

    python browser/tests/playwright/patches/font-alias-allowlist.py
"""

import asyncio
import json
import sys
import xml.etree.ElementTree as ET
from importlib.resources import files
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from helpers import launch_kwargs, resolve_binary  # noqa: E402

CAMOUCAT = files("camoucore.camoucat")
GENERICS = {"serif", "sans-serif", "sans serif", "sans", "monospace", "mono", "cursive", "fantasy",
            "system-ui", "emoji", "math"}

# fpcollect's detection: a family is present when either fallback's metrics move.
PROBE = """(fonts) => {
  const ctx = document.createElement('canvas').getContext('2d');
  const text = 'mmmmmmmmmmlliWWWWWWWWWW';
  const sig = font => {
    ctx.font = font;
    const m = ctx.measureText(text);
    return [m.width, m.fontBoundingBoxAscent, m.fontBoundingBoxDescent].join();
  };
  const bases = ['monospace', 'sans-serif'].map(g => [g, sig(`72px ${g}`)]);
  return fonts.filter(f => bases.some(([g, b]) => sig(`72px "${f}", ${g}`) !== b));
}"""


def aliases(reportable):
    """(alias, target) for each binding="same" alias whose target the bundle reports."""
    conf = resolve_binary().parent / "fontconfig" / "linux" / "fonts.conf"
    out = set()
    for alias in ET.parse(conf).getroot().iter("alias"):
        if alias.get("binding") != "same":
            continue
        name = alias.findtext("family", "").strip()
        accept = alias.find("accept")
        target = accept.findtext("family", "").strip() if accept is not None else ""
        if name.lower() not in GENERICS and target in reportable:
            out.add((name, target))
    return sorted(out)


async def main() -> int:
    from camoucat.async_api import AsyncCamoucat

    reportable = set(json.loads((CAMOUCAT / "fonts.json").read_text())["lin"])
    pairs = aliases(reportable)
    names = {name for name, _ in pairs}
    targets = sorted({target for _, target in pairs} - names)
    if len(pairs) < 10:
        print(f"FAIL: only {len(pairs)} aliases to a reported target; is the fontconfig staged?")
        return 1
    fonts = sorted(reportable - names)
    async with AsyncCamoucat(**launch_kwargs(os="linux", fonts=fonts, i_know_what_im_doing=True)) as browser:
        page = await browser.new_page()
        await page.goto("about:blank")
        leaked = await page.evaluate(PROBE, sorted(names))
        found = set(await page.evaluate(PROBE, targets))
    missing = [t for t in targets if t not in found]
    print(f"  {len(pairs)} aliases, {len(targets)} targets listed")
    if missing:
        print(f"FAIL: listed targets not detected (the probe proves nothing): {missing[:8]}")
        return 1
    if leaked:
        print(f"FAIL: {len(leaked)} unlisted alias names render: {leaked[:8]}")
        return 1
    print("PASS: no unlisted alias renders, and every listed target does")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
