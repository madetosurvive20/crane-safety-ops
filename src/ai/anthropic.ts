import Anthropic from '@anthropic-ai/sdk'
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod'
import { type Advisor, AdvisorError, ADVISOR_RULES } from './advisor.ts'

/**
 * Claude, through the Anthropic API. Credentials come from the environment,
 * read by the SDK (ANTHROPIC_API_KEY, or a profile from `ant auth login`);
 * none are held here. One streamed request per question, answered in the
 * shape the question asks for. A refusal, a cut-off answer or one out of shape
 * is an error, and nothing from it is shown.
 */
export function anthropicAdvisor(options: { client?: Anthropic; model?: string } = {}): Advisor {
  const client = options.client ?? new Anthropic()
  const model = options.model ?? 'claude-opus-5-5'
  return {
    name: 'Claude (Anthropic)',
    async ask(request) {
      const records = JSON.stringify(request.facts, null, 1)
      const content: Anthropic.Beta.BetaContentBlockParam[] = [
        ...(request.images ?? []).map((i) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: i.media_type, data: i.data } })),
        { type: 'text', text: `${request.instruction}\n\n<records>\n${records}\n</records>` },
      ]
      let message: Anthropic.Beta.BetaMessage
      try {
        message = await client.beta.messages
          .stream({
            model,
            max_tokens: 16000,
            thinking: { type: 'adaptive' },
            output_config: { effort: request.effort ?? 'high', format: betaZodOutputFormat(request.schema) },
            // If the model declines on policy grounds, the API retries the same request on a fallback model.
            betas: ['server-side-fallback-2026-07-01'],
            fallbacks: 'default',
            system: [{ type: 'text', text: `${ADVISOR_RULES}\n\n${request.system}`, cache_control: { type: 'ephemeral' } }],
            messages: [{ role: 'user', content }],
          })
          .finalMessage()
      } catch (e) {
        throw new AdvisorError(`The AI could not be reached: ${(e as Error).message}`)
      }
      if (message.stop_reason === 'refusal') throw new AdvisorError('The AI declined to answer.')
      if (message.stop_reason === 'max_tokens') throw new AdvisorError('The answer was cut off before it was finished.')
      const text = message.content
        .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('')
      let json: unknown
      try {
        json = JSON.parse(text)
      } catch {
        throw new AdvisorError('The answer was not in the shape asked for.')
      }
      const parsed = request.schema.safeParse(json)
      if (!parsed.success) throw new AdvisorError(`The answer was not in the shape asked for: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`)
      return { model: message.model, output: parsed.data }
    },
  }
}
