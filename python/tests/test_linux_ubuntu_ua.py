"""
A drawn Linux identity presents Ubuntu's Firefox: "X11; Ubuntu; Linux x86_64".

Run with:
    cd python && python -m pytest tests/test_linux_ubuntu_ua.py -v

Measured 2026-11-01, Firefox 158.0.1 on Ubuntu, residential IP, fresh profiles,
headed: Ubuntu's snap sends "X11; Ubuntu; Linux x86_64" and reports appVersion
"5.0 (X11; Ubuntu)"; Mozilla's tarball sends "X11; Linux x86_64" and "5.0 (X11)".
platform and oscpu are "Linux x86_64" in both, in the page and in workers.
marriott.com (Akamai) gave the tarball its sensor challenge and then 403, and
gave the snap the page. The two document requests differed only in the
User-Agent. Camoufox drew the token-less form for ~88% of Linux identities.
"""

import pytest

from camoufox.fingerprints import from_fpgen, from_preset

_PLAIN = "Mozilla/5.0 (X11; Linux x86_64; rv:152.0) Gecko/20100101 Firefox/152.0"
_UBUNTU = "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:152.0) Gecko/20100101 Firefox/152.0"


def _preset(platform: str, user_agent: str) -> dict:
    return {"navigator": {"platform": platform, "userAgent": user_agent}}


def _fpgen(platform: str, user_agent: str) -> dict:
    return {"navigator": {"platform": platform, "userAgent": user_agent}}


@pytest.mark.parametrize("convert", [from_preset, from_fpgen], ids=["preset", "fpgen"])
def test_a_plain_linux_identity_becomes_ubuntu(convert):
    config = convert(_preset("Linux x86_64", _PLAIN))

    assert config["navigator.userAgent"] == _UBUNTU
    assert config["navigator.appVersion"] == "5.0 (X11; Ubuntu)"


@pytest.mark.parametrize("convert", [from_preset, from_fpgen], ids=["preset", "fpgen"])
def test_the_firefox_version_is_still_rewritten(convert):
    config = convert(_preset("Linux x86_64", _PLAIN), "158")

    assert config["navigator.userAgent"] == (
        "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:158.0) Gecko/20100101 Firefox/158.0"
    )


def test_an_arm_linux_identity_keeps_its_architecture():
    config = from_preset(
        _preset("Linux aarch64", "Mozilla/5.0 (X11; Linux aarch64; rv:152.0) Gecko/20100101 Firefox/152.0")
    )

    assert config["navigator.userAgent"] == (
        "Mozilla/5.0 (X11; Ubuntu; Linux aarch64; rv:152.0) Gecko/20100101 Firefox/152.0"
    )


def test_an_ubuntu_identity_is_not_tagged_twice():
    assert from_preset(_preset("Linux x86_64", _UBUNTU))["navigator.userAgent"] == _UBUNTU


@pytest.mark.parametrize(
    ("platform", "user_agent"),
    [
        ("Win32", "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:152.0) Gecko/20100101 Firefox/152.0"),
        ("MacIntel", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:152.0) Gecko/20100101 Firefox/152.0"),
    ],
)
def test_other_systems_are_untouched(platform, user_agent):
    assert from_preset(_preset(platform, user_agent))["navigator.userAgent"] == user_agent
