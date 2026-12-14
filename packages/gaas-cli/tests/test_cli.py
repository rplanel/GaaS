"""Smoke tests for the gaas-cli Typer app.

The CliRunner and mocking patterns here are the ones documented in
packages/gaas-cli/AGENTS.md and .agents/skills/gaas-cli-dev/SKILL.md.
Keep them in sync when you change the documented examples.
"""

from unittest.mock import ANY, MagicMock, patch

import pytest
import typer
from typer.testing import CliRunner

from gaas_cli.biblio.crossref import gen_crossref_record
from gaas_cli.biblio.zotero import add_doi
from gaas_cli.main import app

runner = CliRunner()


def test_help():
    result = runner.invoke(app, ["--help"])
    assert result.exit_code == 0
    # the exact groups, so adding, removing or renaming one fails
    assert sorted(typer.main.get_command(app).commands) == ["biblio", "content"]


def test_gen_crossref_record_mocked():
    with patch("gaas_cli.biblio.crossref.requests.get") as mock_get:
        mock_get.return_value = MagicMock(
            status_code=200, json=lambda: {"status": "ok"}
        )
        records = list(gen_crossref_record(["10.1000/example"]))
        assert records == [{"status": "ok"}]
        mock_get.assert_called_once()
        # the DOI must reach the URL
        assert "10.1000/example" in mock_get.call_args.args[0]


def test_gen_crossref_record_rejects_non_200():
    with patch("gaas_cli.biblio.crossref.requests.get") as mock_get:
        mock_get.return_value = MagicMock(status_code=404, json=lambda: {})
        with pytest.raises(Exception, match="404"):
            list(gen_crossref_record(["10.1000/example"]))


CROSSREF_RECORD = {
    "message": {
        "type": "journal-article",
        "title": ["A title"],
        "container-title": ["Journal"],
        "short-container-title": ["J"],
        "author": [{"given": "A", "family": "Author"}],
        "resource": {"primary": {"URL": "https://example.com"}},
        "published": {"date-parts": [[2026]]},
        "DOI": "10.1000/example",
    }
}


def test_add_doi_writes_new_items_to_zotero():
    zot = MagicMock()
    zot.create_items.return_value = {
        "successful": {"0": {"data": {"title": "A title"}}}
    }
    with (
        patch("gaas_cli.biblio.zotero.gen_fetch_from_zotero", return_value=iter([])),
        patch(
            "gaas_cli.biblio.zotero.gen_get_dois_from_collection",
            return_value=iter([]),
        ),
        patch(
            "gaas_cli.biblio.zotero.gen_content_dois",
            return_value=iter(["10.1000/example"]),
        ),
        patch(
            "gaas_cli.biblio.zotero.dois_not_in_collection",
            return_value={"10.1000/example"},
        ),
        patch(
            "gaas_cli.biblio.zotero.gen_crossref_record",
            return_value=iter([CROSSREF_RECORD]),
        ),
        patch("gaas_cli.biblio.zotero.zotero.Zotero", return_value=zot) as zotero_cls,
    ):
        add_doi(key="key", library_id="lib", collection_id="coll")

        zotero_cls.assert_called_once_with("lib", "user", "key")
        zot.check_items.assert_called_once()
        zot.create_items.assert_called_once()
        zot.addto_collection.assert_called_once_with("coll", ANY)
