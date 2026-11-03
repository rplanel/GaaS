"""Smoke tests for the gaas-cli Typer app.

The CliRunner and mocking patterns here are the ones documented in
packages/gaas-cli/AGENTS.md and .agents/skills/gaas-cli-dev/SKILL.md.
Keep them in sync when you change the documented examples.
"""

from unittest.mock import MagicMock, patch

from typer.testing import CliRunner

from gaas_cli.biblio.crossref import gen_crossref_record
from gaas_cli.main import app

runner = CliRunner()


def test_help():
    result = runner.invoke(app, ["--help"])
    assert result.exit_code == 0
    assert "biblio" in result.output
    assert "meili" in result.output


def test_gen_crossref_record_mocked():
    with patch("gaas_cli.biblio.crossref.requests.get") as mock_get:
        mock_get.return_value = MagicMock(
            status_code=200, json=lambda: {"status": "ok"}
        )
        records = list(gen_crossref_record(["10.1000/example"]))
        assert records == [{"status": "ok"}]
        mock_get.assert_called_once()
