import { UApp } from '#components'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AnalysisListPanel from '../../app/components/analysis/AnalysisListPanel.vue'

/** The one analysis the list holds, as the list query serves it, reduced to what the panel reads. */
const ANALYSIS = {
  id: 5,
  name: 'Integrons of E. coli',
  state: 'ok',
  histories: { is_sync: true },
  workflows: { name: 'Integron Finder', version_key: '2.0', name_key: 'integronFinder' },
}

/** Every update the panel sent to the analyses table, in the order it sent them. */
const { updates, writes } = vi.hoisted(() => ({
  updates: [] as { table: string, values: unknown, id: unknown }[],
  /** What a sent update waits on before it answers; a test holds the write by replacing it. */
  writes: { answered: Promise.resolve() as Promise<void> },
}))

mockNuxtImport('useSupabaseClient', () => () => ({
  schema: () => ({
    from: (table: string) => ({
      update: (values: unknown) => ({
        eq: (_column: string, id: unknown) => ({
          select: async () => {
            updates.push({ table, values, id })
            await writes.answered
            return { data: [], error: null }
          },
        }),
      }),
    }),
  }),
}))
mockNuxtImport('analysesListWithWorkflowAndHistoryQuery', () => () => ({
  key: ['test', 'analyses-list'],
  query: async () => [ANALYSIS],
}))
/** The list's realtime subscription plays no part here; none reaches Supabase. */
mockNuxtImport('useSupabaseRealtime', () => () => {})

let panel: Awaited<ReturnType<typeof mountPanel>> | undefined

async function mountPanel() {
  return mountSuspended({
    components: { UApp, AnalysisListPanel },
    template: '<UApp><AnalysisListPanel /></UApp>',
  }, { attachTo: document.body })
}

/**
 * Open the analysis's action menu and press Rename, as a reader does. The
 * menu renders in a portal on `document.body`, outside the wrapper, and its
 * Rename entry is a slot whose own element carries the click handler, so the
 * innermost element reading "Rename" is the one pressed.
 */
async function startRenaming(mounted: NonNullable<typeof panel>) {
  const trigger = await vi.waitFor(() => {
    const found = mounted.find('button[aria-haspopup="menu"]')
    expect(found.exists(), 'the analysis is listed with its action menu').toBe(true)
    return found
  })
  await trigger.trigger('click')
  const rename = await vi.waitFor(() => {
    const labels = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"] div')]
      .filter(element => element.textContent?.trim() === 'Rename')
    expect(labels.length, 'the menu offers Rename').toBeGreaterThan(0)
    return labels.at(-1)!
  })
  rename.click()
  return vi.waitFor(() => {
    const input = mounted.find<HTMLInputElement>('input[aria-label="Name of the analysis"]')
    expect(input.exists(), 'the name is open for editing').toBe(true)
    return input
  })
}

/** Type `name` over the one being edited, then press the button that saves it. */
async function rename(mounted: NonNullable<typeof panel>, name: string) {
  const input = await startRenaming(mounted)
  await input.setValue(name)
  await mounted.find('button[aria-label="Save the name"]').trigger('click')
}

beforeEach(() => {
  updates.length = 0
  writes.answered = Promise.resolve()
})

afterEach(() => {
  panel?.unmount()
  panel = undefined
  document.body.innerHTML = ''
})

/**
 * #194. Starting an analysis refuses a blank or over-long name and stores it
 * trimmed; the rename wrote whatever was typed, so it stored names the start
 * would never have let through. Both now apply nuxt-galaxy's one rule.
 */
describe('renaming an analysis from the list', () => {
  it('writes nothing for a name of only spaces, and says a name is required', async () => {
    panel = await mountPanel()

    await rename(panel, '   ')

    await vi.waitFor(() => {
      expect(panel!.text()).toContain('Required')
    })
    expect(updates).toEqual([])
  })

  // A screen reader reads the refusal out on the box it describes, so the box
  // is named, as the start form names the same value (!206, R2).
  it('says a refusal against the box it refuses, which is named', async () => {
    panel = await mountPanel()

    await rename(panel, '   ')

    await vi.waitFor(() => {
      expect(panel!.text()).toContain('Required')
    })
    const input = panel.find('input[aria-label="Name of the analysis"]').element
    expect(input.getAttribute('aria-invalid')).toBe('true')
    const description = document.getElementById(input.getAttribute('aria-describedby') ?? '')
    expect(description?.textContent?.trim()).toBe('Required')
  })

  // The box a reader clears is still open: it used to close the moment it
  // emptied, which left nowhere to say why nothing was written.
  it('writes nothing for a cleared name, and keeps the box open to say a name is required', async () => {
    panel = await mountPanel()

    await rename(panel, '')

    await vi.waitFor(() => {
      expect(panel!.text()).toContain('Required')
    })
    expect(panel.find('input').exists()).toBe(true)
    expect(updates).toEqual([])
  })

  it('forgets a refusal once renaming is cancelled', async () => {
    panel = await mountPanel()
    await rename(panel, '   ')
    await vi.waitFor(() => {
      expect(panel!.text()).toContain('Required')
    })

    await panel.find('button[aria-label="Cancel renaming"]').trigger('click')
    const input = await startRenaming(panel)

    expect(input.element.value, 'renaming opened again').toBe(ANALYSIS.name)
    expect(panel.text()).not.toContain('Required')
  })

  it('forgets a refusal once Rename is pressed again, which puts the stored name back', async () => {
    panel = await mountPanel()
    await rename(panel, '   ')
    await vi.waitFor(() => {
      expect(panel!.text()).toContain('Required')
    })

    const input = await startRenaming(panel)

    await vi.waitFor(() => {
      expect(input.element.value, 'the stored name is back in the box').toBe(ANALYSIS.name)
    })
    expect(panel.text()).not.toContain('Required')
  })

  it('forgets a refusal once a corrected name is written', async () => {
    panel = await mountPanel()
    const input = await startRenaming(panel)
    await input.setValue('   ')
    await panel.find('button[aria-label="Save the name"]').trigger('click')
    await vi.waitFor(() => {
      expect(panel!.text()).toContain('Required')
    })

    await input.setValue('Integrons, again')
    await panel.find('button[aria-label="Save the name"]').trigger('click')
    await vi.waitFor(() => {
      expect(updates).toHaveLength(1)
    })
    await startRenaming(panel)

    expect(panel.text()).not.toContain('Required')
  })

  // The write is held, so the box is still open: a write that answered would
  // close it, and the refusal would be gone whether or not it was forgotten.
  it('forgets a refusal once a corrected name passes, before the write answers', async () => {
    panel = await mountPanel()
    const input = await startRenaming(panel)
    await input.setValue('   ')
    await panel.find('button[aria-label="Save the name"]').trigger('click')
    await vi.waitFor(() => {
      expect(panel!.text()).toContain('Required')
    })
    let answer!: () => void
    writes.answered = new Promise((resolve) => {
      answer = resolve
    })

    await input.setValue('Integrons, again')
    await panel.find('button[aria-label="Save the name"]').trigger('click')
    await vi.waitFor(() => {
      expect(updates, 'the corrected name is being written').toHaveLength(1)
    })

    expect(panel.find('input').exists(), 'the write has not answered').toBe(true)
    expect(panel.text()).not.toContain('Required')
    answer()
    await vi.waitFor(() => {
      expect(panel!.find('input').exists(), 'the write answered').toBe(false)
    })
  })

  it('writes the name trimmed', async () => {
    panel = await mountPanel()

    await rename(panel, '  x  ')

    await vi.waitFor(() => {
      expect(updates).toEqual([{ table: 'analyses', values: { name: 'x' }, id: ANALYSIS.id }])
    })
  })

  // The column is `varchar(256)`: a longer name was refused by the database,
  // and the click handler threw with nothing shown to the reader.
  it('writes nothing for a name of 257 characters, and says how long a name may be', async () => {
    panel = await mountPanel()

    await rename(panel, 'a'.repeat(257))

    await vi.waitFor(() => {
      expect(panel!.text()).toContain('Must be at most 256 characters')
    })
    expect(updates).toEqual([])
  })
})
