import { describe, expect, it } from 'vitest'
import { createAnthropicGenerator } from '../../src/content/anthropic.ts'
import { createMemoryStore, generateContent } from '../../src/content/pipeline.ts'
import { findForbiddenTerms } from '../../src/prompt/context.ts'
import { templateIdsFor } from '../../src/prompt/render.ts'
import { SHARED_TEMPLATES } from '../../src/prompt/templates.ts'
import { inputsFor, scopeFor, sop, sources } from '../generation-support.ts'

/**
 * The forbidden-term regression against the real model: one generation for
 * every configured vertical and every template.
 *
 *   npm run test:live
 *
 * It is a command of its own, not part of `npm test`, because every run makes
 * paid requests and needs the network. It is never skipped: asked for without
 * credentials, every check in it fails and says so. A check that did not run
 * must not read as a check that passed.
 */
describe.each(sources)('live generation for vertical %s', (verticalId, file) => {
  const scope = scopeFor(file)
  it.concurrent.each(templateIdsFor(scope.vertical, SHARED_TEMPLATES))('%s contains no forbidden term', async (id) => {
    const store = createMemoryStore()
    const record = await generateContent(
      scope,
      { templateId: id, inputs: inputsFor(scope, id), sourceSop: sop, requestedBy: 'regression' },
      { generate: createAnthropicGenerator(), store },
    )
    expect(findForbiddenTerms(scope.vertical, record.body), `${verticalId}/${id}`).toEqual([])
    expect(record.status).toBe('draft')
  })
})
