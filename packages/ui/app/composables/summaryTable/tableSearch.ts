import type { Selection, SelectionClause } from '@uwdata/mosaic-core'
import type { Ref } from 'vue'
import type { PageEngine } from '../usePageEngine'
import { clauseMatch } from '@uwdata/mosaic-core'
import { log } from 'evlog/client'
import { computed, ref, watch } from 'vue'
import { errorText } from './errorText'
import { onFiltersCleared } from './onFiltersCleared'
import { hitsPredicate, searchHitsQuery, searchPredicate } from './searchColumn'

/** How long typing must pause before the search box filters the rows, in ms. */
const SEARCH_DEBOUNCE_MS = 250

/** What the search reads: the loaded table, its search column and its row column. */
export interface SearchTarget {
  table: string
  searchColumn: string
  rowColumn?: string
}

/**
 * The search the selection filters by: its text, empty for none, and its hits
 * (`searchHitsQuery`), which a table with no row column has none of.
 */
interface AppliedSearch {
  text: string
  hits?: string
}

/** The search box of a summary table: its text, and the filter that text sets. */
export interface TableSearch {
  /** The search box's text: typing in it filters the rows once it pauses. */
  input: Ref<string>
  /**
   * What to tell the reader while a text's hits could not be read and the
   * box still holds it: the rows stay filtered by the search before it.
   */
  failureText: Readonly<Ref<string | undefined>>
  /** Search the table just loaded, or none: a table with no search column. */
  search: (target: SearchTarget | undefined) => void
  /**
   * Empty the search box, and drop its filter with the table it searched.
   * The hits go with the table (`PageEngine.drop`).
   */
  drop: () => void
  /** Stop following the search box and the filter state. */
  destroy: () => void
}

/**
 * Connect a summary table's search box to its filter state `selection`: a
 * text typed in it is applied as a clause once typing pauses, over the hits
 * read once per text from the table it searches (#303).
 */
export function connectTableSearch({ engine, selection }: { engine: PageEngine, selection: Selection }): TableSearch {
  /** The search box's text, and the last text it asked to filter by. */
  const searchInput = ref('')
  let searchAsked = ''
  let searchTimer: ReturnType<typeof setTimeout> | undefined
  /**
   * Counts the texts asked for, and the searches cancelled: a text whose hits
   * are read once a later text was asked for, or the search cancelled, is not
   * published.
   */
  let searchGeneration = 0

  /** The loaded table's search target, while it has a search column. */
  let searchTarget: SearchTarget | undefined

  let searchApplied: AppliedSearch = { text: '' }

  /**
   * A text whose hits could not be read, while the box still holds it: the
   * rows stay filtered by the applied search, `kept`, and the reader is told
   * so. `message` is `errorText`'s, with no signed URL's token.
   */
  const searchFailure = ref<{ text: string, message: string, kept: string }>()
  const searchFailureText = computed(() => {
    const failure = searchFailure.value
    if (!failure)
      return undefined
    // "Not filtered: " opens it, as a column summary's does, which the
    // benchmark reads as the page saying something failed.
    const said = `Not filtered: searching for “${failure.text}” failed (${failure.message}).`
    return failure.kept ? `${said} Still filtered by “${failure.kept}”.` : said
  })

  /** Drop hits of the loaded table `table` that no clause filters by any more. */
  function dropHits(table: string, hits: string | undefined) {
    if (!hits)
      return
    engine.dropDerived(table, hits).catch((cause) => {
      log.warn({ action: 'summary_table:search_drop_failed', tag: 'connectTableSearch', table, error: errorText(cause) })
    })
  }

  /**
   * Empty the search box and stop any search on its way, and answer the search
   * the selection filtered by, which the caller takes out of it.
   */
  function cancelSearch(): AppliedSearch {
    clearTimeout(searchTimer)
    searchGeneration++
    searchAsked = ''
    searchInput.value = ''
    searchFailure.value = undefined
    const applied = searchApplied
    searchApplied = { text: '' }
    return applied
  }

  /** The source of the search clause; `Selection.reset()` empties the box through it. */
  const searchSource = {
    reset() {
      // The reset takes the clause out of the selection: its hits go with it.
      const applied = cancelSearch()
      if (searchTarget)
        dropHits(searchTarget.table, applied.hits)
    },
  }

  // A search not applied yet, while typing settles or its first hits are read,
  // has no clause in the selection, so `Selection.reset()` does not reach its
  // source: clearing every filter cancels it here instead. A clause published
  // as soon as the reader types would be reached, but none filters nothing:
  // the selection drops one with no predicate, one with a predicate sends every
  // query again, and one every client skips leaves a client's own query (a
  // sort, the next page) with no filter at all while it is the latest. Once a
  // search applies, its clause's reset has cancelled it already, and this
  // finds nothing left to cancel.
  const stopListening = onFiltersCleared(selection, () => searchSource.reset())

  /**
   * The search box's filter of `text`, with Mosaic's `clauseMatch` metadata:
   * the rows among its hits `hits`. A table with no row column has none, and
   * is filtered by its search column, which was lower-cased once, at load.
   */
  function searchClause(target: SearchTarget, { text, hits }: AppliedSearch): SelectionClause {
    let predicate = null
    if (text && hits && target.rowColumn)
      predicate = hitsPredicate(target.rowColumn, hits)
    else if (text)
      predicate = searchPredicate(target.searchColumn, text)
    return { ...clauseMatch(target.searchColumn, text, { source: searchSource }), predicate }
  }

  /**
   * Filter by `text`: its hits are read once (#303), then its clause replaces
   * the applied one, unless another text was asked for, or the search
   * cancelled, meanwhile. When its hits cannot be read, the applied search
   * stays and the reader is told so (`searchFailure`); asking for it again, or
   * for none, works as ever.
   */
  async function publishSearch(text: string) {
    const target = searchTarget
    // The box no longer holds the text that failed, if one did.
    searchFailure.value = undefined
    if (text === searchAsked || !target)
      return
    searchAsked = text
    const generation = ++searchGeneration
    const isCurrent = () => generation === searchGeneration && target === searchTarget
    let hits: string | undefined
    if (text && target.rowColumn) {
      try {
        hits = await engine.derive(target.table, searchHitsQuery(target.table, target.searchColumn, target.rowColumn, text))
      }
      catch (cause) {
        if (isCurrent()) {
          searchAsked = searchApplied.text
          searchFailure.value = { text, message: errorText(cause), kept: searchApplied.text }
          log.error({ action: 'summary_table:search_failed', tag: 'connectTableSearch', table: target.table, error: searchFailure.value.message })
        }
        return
      }
      if (!isCurrent()) {
        dropHits(target.table, hits)
        return
      }
    }
    const replaced = searchApplied
    searchApplied = { text, hits }
    selection.update(searchClause(target, searchApplied))
    // After the update: no query sent from here on reads the replaced hits,
    // and the engine drops them after every query sent before.
    dropHits(target.table, replaced.hits)
  }

  const stopWatching = watch(searchInput, (text) => {
    clearTimeout(searchTimer)
    searchTimer = setTimeout(() => void publishSearch(text), SEARCH_DEBOUNCE_MS)
  })

  /**
   * Empty the search box, and drop its filter with the table it searched. The
   * hits go with the table (`PageEngine.drop`).
   */
  function dropSearch() {
    const applied = cancelSearch()
    const target = searchTarget
    searchTarget = undefined
    if (applied.text && target)
      selection.update(searchClause(target, { text: '' }))
  }

  return {
    input: searchInput,
    failureText: searchFailureText,
    search: (target) => {
      searchTarget = target
    },
    drop: dropSearch,
    destroy: () => {
      stopWatching()
      stopListening()
      clearTimeout(searchTimer)
    },
  }
}
