"""A build's executable is camoucat's, or camoufox's when it predates the rename."""

import pytest

from camoufox import pkgman
from camoufox.exceptions import CamoufoxNotInstalled


@pytest.mark.parametrize("name", ["camoucat-bin", "camoufox-bin"])
def test_launch_path_finds_either_name(tmp_path, monkeypatch, name):
    monkeypatch.setattr(pkgman, "OS_NAME", "lin")
    (tmp_path / name).write_text("")
    assert pkgman.launch_path(tmp_path) == str(tmp_path / name)


def test_a_directory_with_neither_is_not_an_install(tmp_path, monkeypatch):
    monkeypatch.setattr(pkgman, "OS_NAME", "lin")
    with pytest.raises(CamoufoxNotInstalled):
        pkgman.launch_path(tmp_path)
