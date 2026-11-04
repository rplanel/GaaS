# gaas-cli

A Python CLI (Typer and Rich) for GaaS's data chores: Zotero and CrossRef bibliography, Nuxt Content collections and MeiliSearch. It sits outside the pnpm workspace and is managed with uv. Galaxy is not its business: Galaxy integration lives in the TypeScript packages.

Every command below runs from `packages/gaas-cli`, through `uv run`, so the versions `uv.lock` pins run rather than whatever is on `PATH`.

## Development

```bash
uv sync                          # dependencies, the dev group and the CLI, editable
uv run gaas --help               # every command group; `uv run gaas meili --help` for one
uv run ruff check .              # lint; `--fix` to apply fixes
uv run black src/                # format
```

CI runs neither Ruff nor Black, only the tests. Run both before you hand work over.

The `meili` commands read `MEILI_HOST` and `MEILI_MASTER_KEY`, and the `biblio` commands `GAAS_ZOTERO_API_KEY`, `GAAS_ZOTERO_LIBRARY_ID` and `GAAS_ZOTERO_COLLECTION_ID`, through Typer's `envvar=`: a value given on the command line wins, as an option (`--key`) or, for the library and collection IDs, as a positional argument. Importing `biblio`, which every command does, also calls `load_dotenv()`, so the nearest `.env` in or above `src/gaas_cli/biblio/` sets any of them, `MEILI_*` included.

## Testing

```bash
uv run pytest                    # the suite, as the test:gaas-cli job runs it after `uv sync --locked`
uv run pytest -k test_help       # one test by name
uv run pytest --cov=gaas_cli     # with coverage; no minimum is enforced
```

Test a command through `typer.testing.CliRunner`, and patch a module that exists for any external call. `tests/test_cli.py` runs both examples below; change them together.

```python
from typer.testing import CliRunner
from gaas_cli.main import app

runner = CliRunner()

def test_help():
    result = runner.invoke(app, ["--help"])
    assert result.exit_code == 0
    assert "biblio" in result.output
    assert "meili" in result.output
```

```python
from unittest.mock import MagicMock, patch
from gaas_cli.biblio.crossref import gen_crossref_record

def test_gen_crossref_record_mocked():
    with patch("gaas_cli.biblio.crossref.requests.get") as mock_get:
        mock_get.return_value = MagicMock(
            status_code=200, json=lambda: {"status": "ok"}
        )
        records = list(gen_crossref_record(["10.1000/example"]))
        assert records == [{"status": "ok"}]
        mock_get.assert_called_once()
        assert "10.1000/example" in mock_get.call_args.args[0]
```

## Build & Release

The version comes from the `gaas-cli-v*` git tags through uv-dynamic-versioning (`0.0.0.dev0` without one), so there is nothing to bump by hand.

```bash
uv run gaas --version                     # the installed CLI's version
uv sync --reinstall-package gaas-cli      # refresh a stale src/gaas_cli/_version.py, which is written at install and never by hand
uv build                                  # the sdist, then the wheel from it, as CI does
```

Build with `uv build`, not `hatch build` or `uv build --wheel`: the package has no LICENSE of its own, and only a wheel built from the sdist carries the root one.

Publishing is CI's: push a `gaas-cli-vX.Y.Z` tag and the `publish:gaas-cli` job publishes the wheel to the project's PyPI package registry. The root `pnpm release` publishes only the npm packages.
