import type { GalaxyInstanceDetails } from '../../../types/nuxt-galaxy'
import { useRuntimeConfig } from '#imports'
import { getVersionEffect } from 'blendtype'
import { Effect } from 'effect'
import { defineEventHandler } from 'h3'
import { answerGalaxyProxy } from '../../utils/galaxyProxy'

export default defineEventHandler(async (event): Promise<GalaxyInstanceDetails> => {
  const { public: { galaxy: { url } } } = useRuntimeConfig()
  return answerGalaxyProxy(event, 'galaxy instance', Effect.map(getVersionEffect, version => ({ url, ...version })))
})
