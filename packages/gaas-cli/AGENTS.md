# AGENTS.md - gaas-cli Python CLI

## Section 1: Stack Definition With Exact Versions

| Component | Version | Purpose |
|-----------|---------|---------|
| **Python** | ^3.13.0 | Runtime |
| **Typer** | ^0.20.0 | CLI framework |
| **Rich** | ^14.2.0 | Terminal output |
| **Pydantic** | ^2.12.5 | Data validation |
| **Pandas** | ^2.3.3 | Data processing |
| **Meilisearch** | ^0.37.0 | Search client |
| **uv** | latest | Package manager |

### Key Dependencies
```
typer>=0.20.0
rich>=14.2.0
pydantic>=2.12.5
pandas>=2.3.3
pyarrow>=22.0.0
meilisearch>=0.37.0
python-dotenv>=1.2.1
pyzotero>=1.7.5
requests>=2.32.5
```

### Dev Dependencies
```
black>=25.11.0
pytest>=9.2.0
pytest-cov>=7.1.0
ruff>=0.14.6
```

## Section 2: Executable Commands With Full Flags

### CLI Commands
```bash
# Every command below runs from packages/gaas-cli.
# The entry point (`gaas = "gaas_cli.main:app"`) is defined in pyproject.toml.
uv run gaas --help                          # Show all commands
uv run gaas meili --help                    # One command group's help
uv run gaas <command>                       # Run any command, e.g. `uv run gaas meili --help`
```

### Development (using uv)
```bash
# Setup
uv sync                                     # Install dependencies and the CLI, editable
# uv.lock, next to this file, pins them for reproducibility

# Linting & Formatting (always through uv, so the pinned versions run)
uv run ruff check .                         # Lint all code
uv run ruff check src/                      # Lint specific directory
uv run ruff check --fix .                   # Auto-fix issues
uv run black src/                           # Format code

# Running during dev
uv run gaas --help                          # Run with uv
uv run gaas meili --help                    # Any command group or command
```

### Testing
```bash
uv run pytest                               # Run all tests
uv run pytest tests/                        # Run specific directory
uv run pytest -v                            # Verbose output
uv run pytest -k test_help                  # Run specific test
uv run pytest --cov=gaas_cli                # With coverage
```

### Build & Release
```bash
# Version: read it from the installed CLI
uv run gaas --version
# _version.py is written at install time and goes stale. Refresh it with:
uv sync --reinstall-package gaas-cli

# Building: the sdist, then the wheel from it, as CI does
uv build
# Not `hatch build`: it builds the wheel from this directory, without the LICENSE

# Publishing: handled by CI, never from here. Push a `gaas-cli-vX.Y.Z` tag
# and the `publish:gaas-cli` job builds the wheel and publishes it to the
# project's PyPI package registry. There is no version to bump by hand:
# uv-dynamic-versioning derives it from the `gaas-cli-v*` git tags.
# The root `pnpm release` publishes only the npm packages, not this one.
```

## Section 3: Coding Conventions and Patterns

### Project Structure
```
gaas-cli/
├── src/
│   └── gaas_cli/
│       ├── __init__.py
│       ├── _version.py          # Auto-generated at build time, gitignored
│       ├── main.py              # CLI entry point
│       ├── biblio/              # Zotero/CrossRef commands
│       ├── content/             # Nuxt content (Wiki) commands
│       │   └── collection/
│       ├── meili/               # MeiliSearch commands
│       │   ├── document/
│       │   ├── index/
│       │   ├── key/
│       │   └── task/
│       └── schema/
│           └── utils.py        # Reusable Pydantic validators
├── tests/                       # pytest tests
├── pyproject.toml              # Project config
└── README.md
```

### CLI Pattern with Typer
```python
# gaas_cli/main.py (abridged)
import typer
from rich.console import Console

import gaas_cli.biblio as biblio
import gaas_cli.content as content
import gaas_cli.meili as meili

app = typer.Typer(no_args_is_help=True)
console = Console(stderr=True)

app.add_typer(
    biblio.app,
    name="biblio",
    help="Manage bibliographic data.",
)

@app.callback()
def main(
    ctx: typer.Context,
    verbose: bool = False,
):
    """
    Tool kit to manage gaas related tasks.
    """
    ctx.obj = {"verbose": verbose}

if __name__ == "__main__":
    app()
```

### Subcommand Pattern
```python
# gaas_cli/<group>/__init__.py
import typer
from rich.console import Console

console = Console(stderr=True)

app = typer.Typer(no_args_is_help=True)

@app.command("import")
def import_something(ctx: typer.Context, file: str = typer.Argument(...)):
    """Docstring becomes the help text."""
    verbose = ctx.obj.get("verbose", False)
    if verbose:
        console.print(f"Importing {file}...")

# In main.py:
# app.add_typer(<group>.app, name="<group>", help="…")
```

### Rich Output Pattern
```python
from rich.console import Console
from rich.table import Table
from rich.panel import Panel
from rich.progress import Progress

console = Console(stderr=True)

def show_results(results: list[dict]):
    table = Table(title="Results")
    table.add_column("ID", style="cyan")
    table.add_column("Name", style="magenta")
    table.add_column("Status", style="green")

    for result in results:
        table.add_row(
            str(result["id"]),
            result["name"],
            "✓ Complete" if result["complete"] else "◌ Pending"
        )

    console.print(table)

def show_progress(items: list):
    with Progress() as progress:
        task = progress.add_task("Processing...", total=len(items))
        for item in items:
            # process item
            progress.advance(task)
```

### Data Processing with Pandas
```python
import pandas as pd
import pyarrow as pa

def process_data(df: pd.DataFrame) -> pd.DataFrame:
    """Process Galaxy analysis results."""
    return df.groupby("category").agg({
        "value": "mean",
        "count": "sum"
    }).reset_index()

def export_arrow(df: pd.DataFrame, path: str):
    """Export to Arrow format."""
    table = pa.Table.from_pandas(df)
    pa.parquet.write_table(table, path)
```

### Pydantic Model Pattern
```python
from pydantic import BaseModel, Field

class AnalysisConfig(BaseModel):
    """Configuration for Galaxy analysis."""
    workflow_id: str = Field(..., description="Galaxy workflow ID")
    inputs: dict = Field(default_factory=dict)
    timeout: int = Field(default=3600, ge=60, le=86400)

    model_config = {
        "validate_assignment": True,
        "extra": "forbid"
    }
```

## Section 4: Testing Rules

### Test Commands
```bash
uv run pytest                                # Run all tests
uv run pytest tests/                         # Specific directory
uv run pytest -x                            # Stop on first fail
uv run pytest --lf                           # Run last failures
uv run pytest -k "test_help"                # Filter by name
uv run pytest --cov=gaas_cli                # With coverage
```

### Testing Standards
- **Framework**: pytest with pytest-cov for coverage (both in the `dev` group)
- **CLI Testing**: Use `typer.testing.CliRunner`
- **Mocking**: Use `unittest.mock` for external calls
- **Coverage**: Minimum 80% for commands
- **Fixtures**: Use `conftest.py` for shared fixtures

### CLI Test Pattern
```python
# tests/test_cli.py
from typer.testing import CliRunner
from gaas_cli.main import app

runner = CliRunner()

def test_help():
    result = runner.invoke(app, ["--help"])
    assert result.exit_code == 0
    assert "meili" in result.output
```

### Mocking Pattern
Patch a module that exists — e.g. `gaas_cli.biblio.crossref`, which calls
`requests.get`:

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

## Section 5: "Don't Touch" Zones and Permission Boundaries

### Protected Files
1. **src/gaas_cli/_version.py** - Auto-generated at build time by uv-dynamic-versioning
2. **uv.lock** - Dependency lock file
3. **dist/** - Build artifacts (gitignored)

### Version Management
- Derived from git tags matching `gaas-cli-v*` by `uv-dynamic-versioning`
- Falls back to `0.0.0.dev0`
- Never edit `_version.py` manually; refresh a stale one with
  `uv sync --reinstall-package gaas-cli`

### Permission Boundaries
- **DO**: Create CLI commands for admin operations
- **DO**: Handle data export/import tasks
- **DO**: Integrate with Meilisearch for search operations
- **DO**: Process data with Pandas/PyArrow
- **DON'T**: Add Galaxy API logic here — Galaxy integration lives in the
  TypeScript packages (`blendtype`, `nuxt-galaxy`); gaas-cli talks to Zotero,
  CrossRef and MeiliSearch
- **DON'T**: Access databases directly (use API endpoints)
- **DON'T**: Handle user authentication (done in Nuxt layer)

### Code Style
- **Formatter**: Black (line length 88)
- **Linter**: Ruff
- **Imports**: Sorted with `isort` (via ruff)
- **Type hints**: Required for public APIs

### Environment Variables
```bash
# Zotero (biblio commands, optional — options with envvar= defaults)
GAAS_ZOTERO_API_KEY=xxx
GAAS_ZOTERO_LIBRARY_ID=xxx
GAAS_ZOTERO_COLLECTION_ID=xxx

# Meilisearch (meili commands read these through Typer's envvar=)
MEILI_HOST=http://localhost:7700
MEILI_MASTER_KEY=xxx
```

### Python Path
`uv run` handles paths automatically, so prefer it over any manual PYTHONPATH.
The manual escape hatch, when running from outside the package, is:

```bash
PYTHONPATH=<repo>/packages/gaas-cli/src
```
