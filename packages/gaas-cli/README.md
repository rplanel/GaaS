# gaas-cli

`gaas` is the command line interface of [GaaS](https://github.com/rplanel/GaaS) (Galaxy as a Service) for the content a GaaS app serves in its wiki: the bibliography its pages cite, through Zotero and CrossRef, and Nuxt Content collections built from tabular files. It does not talk to Galaxy.

It needs Python 3.13 or later and is managed with [uv](https://docs.astral.sh/uv/).

## Usage

From a clone of the repository:

```bash
cd packages/gaas-cli
uv sync
uv run gaas --help
```

| Command | What it does |
| --- | --- |
| `gaas biblio fetch` | Saves each item of a Zotero collection as its own JSON file in a folder (`--output`, `biblio/` by default). |
| `gaas biblio fetch-crossref` | Unfinished: takes no DOI and fetches nothing yet ([#330](https://gitlab.pasteur.fr/gaas/GaaS/-/issues/330)). |
| `gaas biblio sync-dois` | Adds to the Zotero collection, with their CrossRef metadata, the DOIs a content directory cites that the collection lacks. |
| `gaas biblio dois-in-zotero` | Lists the DOIs the Zotero collection holds. |
| `gaas content to-parquet` | Converts CSV or JSON files to Parquet. |
| `gaas content collection create-from-csv` | Writes one JSON file of a Nuxt Content collection for each row of a CSV file. |
| `gaas meili …` | Manages MeiliSearch indexes, documents, tasks and keys. GaaS no longer uses MeiliSearch, and these commands are due to be removed. |

The `biblio` commands read `GAAS_ZOTERO_API_KEY`, `GAAS_ZOTERO_LIBRARY_ID` and `GAAS_ZOTERO_COLLECTION_ID`, and the `meili` commands read `MEILI_HOST` and `MEILI_MASTER_KEY`. A value given on the command line wins over the variable.

Each `gaas-cli-vX.Y.Z` tag is published to the GitLab project's package registry by CI.

## Development

[`AGENTS.md`](AGENTS.md) has the commands to lint, format, test and build the package.

## Licence

MIT, copyright Institut Pasteur.
