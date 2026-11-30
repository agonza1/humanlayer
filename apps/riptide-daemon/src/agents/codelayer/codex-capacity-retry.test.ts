import { resolveModel } from '@humanlayer/codelayer'
import { streamText, type LanguageModel } from 'ai'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { withCodexCapacityRetry } from './codex-capacity-retry'

type Model = Extract<LanguageModel, { specificationVersion: 'v3' }>
type Result = Awaited<ReturnType<Model['doStream']>>
type Part = Result['stream'] extends ReadableStream<infer Value> ? Value : never

const capacityError = { type: 'error', error: new Error('model_overloaded: The model is at capacity') } as const

function fakeModel(...parts: Part[]) {
	const doStream = vi.fn<Model['doStream']>(async () => ({
		stream: new ReadableStream<Part>({
			start(controller) {
				for (const part of parts) controller.enqueue(part)
				controller.close()
			},
		}),
	}))
	const model: Model = {
		specificationVersion: 'v3',
		provider: 'codex.fixture',
		modelId: 'gpt-5.4',
		supportedUrls: {},
		doStream,
		async doGenerate() {
			throw new Error('This fixture requires streaming')
		},
	}
	return { doStream, model }
}

async function collect(stream: Result['stream']) {
	const parts: Part[] = []
	for await (const part of stream) parts.push(part)
	return parts
}

describe('Codex capacity retry', () => {
	afterEach(() => {
		vi.unstubAllEnvs()
		vi.unstubAllGlobals()
	})

	it('retries the same request after a Responses capacity event and exposes only the successful response', async () => {
		let calls = 0
		const fetchResponses = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => {
			calls += 1
			const created = {
				type: 'response.created',
				response: { id: `response-${calls}`, created_at: 1, model: 'gpt-5.4' },
			}
			const events =
				calls === 1
					? [
							created,
							{
								type: 'response.failed',
								response: { error: { code: 'model_overloaded', message: 'The model is at capacity' } },
							},
						]
					: [
							created,
							{
								type: 'response.output_item.added',
								output_index: 0,
								item: { type: 'message', id: 'message-2' },
							},
							{ type: 'response.output_text.delta', item_id: 'message-2', delta: 'Recovered' },
							{
								type: 'response.output_item.done',
								output_index: 0,
								item: { type: 'message', id: 'message-2' },
							},
							{
								type: 'response.completed',
								response: { usage: { input_tokens: 2, output_tokens: 1 } },
							},
						]
			const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
			return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
		})
		vi.stubEnv('CODELAYER_CODEX_BASE_URL', 'https://capacity-fixture.invalid/v1')
		vi.stubEnv('CODELAYER_CODEX_API_KEY', 'fixture-only')
		vi.stubGlobal('fetch', fetchResponses)
		const responses = await resolveModel('codex', 'gpt-5.4')
		if (typeof responses === 'string' || responses.specificationVersion !== 'v3') {
			throw new Error('Expected the custom Responses model')
		}
		const onRetry = vi.fn()
		const result = streamText({
			model: withCodexCapacityRetry(responses, onRetry),
			prompt: 'Continue the authorized task',
			maxRetries: 0,
		})

		expect(await result.text).toBe('Recovered')
		expect((await result.response).id).toBe('response-2')
		expect(fetchResponses).toHaveBeenCalledTimes(2)
		expect(fetchResponses.mock.calls[1]?.[1]?.body).toEqual(fetchResponses.mock.calls[0]?.[1]?.body)
		expect(onRetry).toHaveBeenCalledExactlyOnceWith(1_000)
	})

	it('does not repeat a response that already emitted a tool call', async () => {
		const parts: Part[] = [
			{ type: 'stream-start', warnings: [] },
			{ type: 'tool-call', toolCallId: 'push-1', toolName: 'publish', input: '{}' },
			capacityError,
		]
		const { model, doStream } = fakeModel(...parts)
		const result = await withCodexCapacityRetry(model).doStream({ prompt: [] })
		expect(await collect(result.stream)).toEqual(parts)
		expect(doStream).toHaveBeenCalledTimes(1)
	})

	it('leaves quota failures to the normal error path', async () => {
		const failure = { type: 'error', error: { code: 'insufficient_quota', message: 'Quota exhausted' } } as const
		const { model, doStream } = fakeModel(failure)
		const result = await withCodexCapacityRetry(model).doStream({ prompt: [] })
		expect(await collect(result.stream)).toEqual([failure])
		expect(doStream).toHaveBeenCalledTimes(1)
	})

	it('cancels a pending retry when the session is interrupted', async () => {
		const { model, doStream } = fakeModel(capacityError)
		const controller = new AbortController()
		const retrying = withCodexCapacityRetry(model, () => controller.abort())
		await expect(retrying.doStream({ prompt: [], abortSignal: controller.signal })).rejects.toMatchObject({
			name: 'AbortError',
		})
		expect(doStream).toHaveBeenCalledTimes(1)
	})
})
