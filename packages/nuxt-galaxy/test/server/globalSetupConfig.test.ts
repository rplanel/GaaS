import { describe, expect, it } from 'vitest'
import config from '../../vitest.config.server'

describe('the server config\'s globalSetup', () => {
  it('wires the pairing setup into the run before any test file (R14 of !336\'s fourth review)', () => {
    // M10 of the fourth review removed the `globalSetup` entry and every
    // test stayed green: the wiring tests import `setupStoragePairing` by
    // name, so nothing noticed that nothing would call it, and #351's
    // first criterion — the db suite fails once with the pairing
    // explanation — was silently lost. The entry is wiring the suite
    // depends on, so it is pinned here, the way the gates pin the root
    // app's Pinia Colada options.
    expect(config.test?.globalSetup).toEqual(['./test/server/globalSetup.ts'])
  })
})
