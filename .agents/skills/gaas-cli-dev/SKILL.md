---
name: gaas-cli-dev
description: |
  Assistant for developing the gaas-cli Python CLI in the GaaS monorepo. Use this
  skill whenever the user is adding a command to gaas-cli, modifying the Typer/Rich
  CLI, working in packages/gaas-cli, writing tests for gaas-cli, running uv/ruff/black,
  or navigating the CLI codebase. Also use for any question about Typer subcommands,
  Rich console output, CliRunner testing, uv-dynamic-versioning, or the gaas-cli package
  structure.
---

# gaas-cli developer guide

This skill helps you develop `gaas-cli`, the Python command-line toolkit for GaaS located in `packages/gaas-cli/`.

## Project overview

- **Runtime:** Python 3.13+
- **CLI framework:** Typer
- **Output:** Rich
- **Validation:** Pydantic
- **Package manager:** `uv` (do not use `pip` directly)
- **Versioning:** `uv-dynamic-versioning` with git tag prefix `gaas-cli-`
- **Entry point:** `gaas = "gaas_cli.main:app"` in `pyproject.toml`
- **Auto-generated:** `src/gaas_cli/_version.py` — never edit by hand

## Project structure

```text
packages/gaas-cli/
├── pyproject.toml
├── src/gaas_cli/
│   ├── __init__.py
│   ├── _version.py              # generated at build time, gitignored
│   ├── main.py                  # top-level Typer app
│   ├── biblio/                  # Zotero/CrossRef commands
│   ├── content/                 # content conversion commands
│   │   └── collection/
│   └── schema/
│       └── utils.py             # reusable Pydantic validators
└── tests/                       # pytest tests (tests/test_cli.py)
```

## Development setup

Follow the Development section of `packages/gaas-cli/AGENTS.md` — a single
`uv sync` from `packages/gaas-cli` installs the dependencies and the CLI,
editable.

## Common tasks

**Every command lives in `packages/gaas-cli/AGENTS.md` — the single source.**
Run them as printed there, from `packages/gaas-cli`. They all go through
`uv run`, so the pinned `ruff`/`black`/`pytest` run, not whatever is on your
PATH. This skill does not repeat them: a second copy is how the last one went
stale.

## Adding a new top-level command group

1. Create a new package under `src/gaas_cli/`:

```bash
mkdir -p src/gaas_cli/newgroup
touch src/gaas_cli/newgroup/__init__.py
```

2. Define the Typer app in `src/gaas_cli/newgroup/__init__.py`:

```python
import typer
from rich.console import Console

console = Console(stderr=True)

app = typer.Typer(no_args_is_help=True)


@app.command()
def hello(name: str):
    """Say hello."""
    console.print(f"Hello {name}")
```

3. Register it in `src/gaas_cli/main.py`:

```python
import gaas_cli.newgroup as newgroup

app.add_typer(
    newgroup.app,
    name="newgroup",
    help="New group commands.",
)
```

4. Verify:

```bash
uv run gaas newgroup --help
uv run gaas newgroup hello World
```

5. Lint and format:

```bash
uv run ruff check src/gaas_cli/newgroup/ src/gaas_cli/main.py
uv run black src/gaas_cli/newgroup/ src/gaas_cli/main.py
```

6. Update `test_help` and its documented example. The test pins the exact
list of registered groups, so it fails until the new group is in it. Put
`"newgroup"` in the expected list in `tests/test_cli.py`, and in the same
`test_help` example in `packages/gaas-cli/AGENTS.md`, which the package
requires to change together:

```python
assert sorted(typer.main.get_command(app).commands) == ["biblio", "content", "newgroup"]
```

Then run `uv run pytest`: `test_help` passes again.

## Adding a command to an existing group

Add an `@app.command()` decorated function in the relevant `__init__.py`. Use `ctx.obj.get("verbose", False)` to respect the global `--verbose` flag.

Example:

```python
@app.command()
def my_command(ctx: typer.Context, arg: str):
    """Docstring becomes help text."""
    verbose = ctx.obj.get("verbose", False)
    if verbose:
        console.print(f"Running my_command with {arg}")
    ...
```

## Conventions

### Console output

Always use `Console(stderr=True)` so command output can be piped cleanly:

```python
from rich.console import Console
console = Console(stderr=True)
```

Use Rich tables, panels, and progress indicators for user-facing output.

### Typer apps

Set `no_args_is_help=True` on command groups so running the group alone shows help:

```python
app = typer.Typer(no_args_is_help=True)
```

### Environment variables

Use Typer's `envvar=` option for options that should be configurable via env vars:

```python
key: Annotated[str, typer.Option(envvar="GAAS_API_KEY", help="...")] = "..."
```

### Avoid shadowing built-ins

If a command name collides with a Python built-in (e.g., `list`), expose it via `typer.command("list")` and name the function something else:

```python
@app.command("list")
def list_items():
    """List items."""
    ...
```

### Pydantic validators

Reusable validators are in `src/gaas_cli/schema/utils.py`:

- `NaFloat` — float with `"na"`/`"nan"` handling
- `NaString` — string with empty/NA handling
- `CommaList` — comma-separated string to list

## Testing

`pytest` and `pytest-cov` are in the `dev` dependency group, so a fresh
`uv sync` makes the test commands in `packages/gaas-cli/AGENTS.md` work.
Use `typer.testing.CliRunner` for command tests, and mock external calls
with `unittest.mock`, patching a module that exists.

The worked examples — a CliRunner test against `gaas_cli.main.app`, and a
mocking test that patches `gaas_cli.biblio.crossref.requests.get` — live in
the Testing section of `packages/gaas-cli/AGENTS.md`, and
`packages/gaas-cli/tests/test_cli.py` runs them. Keep the three in sync:
an example that no test exercises is how the last one went stale.

## Versioning

Versions are derived from git tags matching `gaas-cli-v*`; there is nothing
to bump by hand. `src/gaas_cli/_version.py` is written at install time and
goes stale — the refresh command is in the Build & Release section of
`packages/gaas-cli/AGENTS.md`.

## Protected files

Do not edit manually:

- `src/gaas_cli/_version.py`
- `uv.lock`
- `dist/`

## Permission boundaries

- **DO** create admin/data-operation commands.
- **DO** use Pandas/PyArrow for data processing.
- **DO NOT** add Galaxy API logic here — Galaxy integration lives in the
  TypeScript packages (`blendtype`, `nuxt-galaxy`); gaas-cli talks to Zotero
  and CrossRef.
- **DO NOT** access databases directly — use API endpoints.
- **DO NOT** handle user authentication — that lives in the Nuxt layer.

## References

- `packages/gaas-cli/AGENTS.md` — authoritative package conventions
- `packages/gaas-cli/pyproject.toml` — dependencies and tool config
