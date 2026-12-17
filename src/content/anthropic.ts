import Anthropic from '@anthropic-ai/sdk'
import type { Generator } from './pipeline.ts'

export class GenerationError extends Error {}

/**
 * The production generator: one streamed Messages request per attempt.
 * Credentials come from the environment (the SDK reads them); none are held
 * here. A refusal or a cut-off answer is an error, so a partial draft is
 * never validated or saved.
 */
export function createAnthropicGenerator(options: { client?: Anthropic; model?: string; maxTokens?: number } = {}): Generator {
  const client = options.client ?? new Anthropic()
  return async (request) => {
    const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: request.user }]
    if (request.correction) {
      messages.push(
        { role: 'assistant', content: request.correction.previous_output },
        { role: 'user', content: request.correction.instruction },
      )
    }
    const message = await client.beta.messages
      .stream({
        model: options.model ?? 'claude-opus-5-5',
        max_tokens: options.maxTokens ?? 32000,
        thinking: { type: 'adaptive' },
        output_config: { effort: 'high' },
        // If the model declines on policy grounds, the API retries the same request on a fallback model.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system: [{ type: 'text', text: request.system, cache_control: { type: 'ephemeral' } }],
        messages,
      })
      .finalMessage()

    if (message.stop_reason === 'refusal') {
      throw new GenerationError(`The model declined to generate "${request.template_id}".`)
    }
    if (message.stop_reason === 'max_tokens') {
      throw new GenerationError(`The draft for "${request.template_id}" was cut off at the output limit; nothing was saved.`)
    }
    return message.content
      .filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('')
  }
}
