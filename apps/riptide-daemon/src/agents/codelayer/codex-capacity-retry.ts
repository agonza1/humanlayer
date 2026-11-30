import { setTimeout as delay } from 'node:timers/promises'

import { CUSTOM_RESPONSES_PROVIDER } from '@humanlayer/agentlayer-core'
import type { LanguageModel } from 'ai'

type CodexModel = Extract<LanguageModel, { specificationVersion: 'v3' }>
type StreamResult = Awaited<ReturnType<CodexModel['doStream']>>
type StreamPart = StreamResult['stream'] extends ReadableStream<infer Part> ? Part : never

const RETRY_DELAYS_MS = [1_000, 5_000, 20_000]
const CAPACITY_CODES = new Set(['model_at_capacity', 'model_overloaded', 'server_overloaded', 'overloaded_error'])
const MAX_PREFIX_PARTS = 8

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null
}

function isCapacityError(error: unknown) {
	// Custom Responses endpoints keep the error object. The native Codex adapter flattens it.
	const response = isObject(error) && error.type === 'response.failed' ? error.response : undefined
	const details = isObject(response) ? response.error : error
	if (!isObject(details)) return false
	if (typeof details.code === 'string' && CAPACITY_CODES.has(details.code)) return true
	if (typeof details.message !== 'string') return false
	const [code] = details.message.split(':', 1)
	return (
		CAPACITY_CODES.has(code ?? '') ||
		/^(?:server_error:\s*)?(?:(?:the |this )?(?:selected |requested )?model) is (?:currently )?at capacity\b/i.test(
			details.message,
		)
	)
}

function replayPrefix(stream: StreamResult['stream'], prefix: StreamPart[]): StreamResult['stream'] {
	const reader = stream.getReader()
	let cancelled = false
	return new ReadableStream<StreamPart>({
		async pull(controller) {
			const part = prefix.shift()
			if (part) {
				controller.enqueue(part)
				return
			}
			try {
				const next = await reader.read()
				if (cancelled) return
				if (next.done) {
					reader.releaseLock()
					controller.close()
				} else {
					controller.enqueue(next.value)
				}
			} catch (error) {
				if (cancelled) return
				reader.releaseLock()
				throw error
			}
		},
		async cancel(reason) {
			cancelled = true
			try {
				await reader.cancel(reason)
			} finally {
				reader.releaseLock()
			}
		},
	})
}

async function readPrefix(stream: StreamResult['stream'], canRetry: boolean): Promise<StreamPart[] | null> {
	const reader = stream.getReader()
	const prefix: StreamPart[] = []
	try {
		for (let index = 0; index < MAX_PREFIX_PARTS; index += 1) {
			const next = await reader.read()
			if (next.done) break
			const part = next.value
			const details = part.type === 'raw' ? part.rawValue : part.type === 'error' ? part.error : undefined
			if (isCapacityError(details)) {
				if (canRetry) {
					await reader.cancel()
					return null
				}
				prefix.push(part)
				if (part.type === 'raw') {
					prefix.push({
						type: 'error',
						error: new Error('The selected model is still at capacity after retries'),
					})
				}
				break
			}
			prefix.push(part)
			// From the first normalized output onward the agent may execute tools. Never replay it.
			if (part.type !== 'stream-start' && part.type !== 'response-metadata' && part.type !== 'raw') break
		}
		return prefix
	} finally {
		reader.releaseLock()
	}
}

export function withCodexCapacityRetry(model: CodexModel, onRetry?: (delayMs: number) => void): CodexModel {
	const doStream: CodexModel['doStream'] = async (params) => {
		// The custom Responses adapter reports response.failed as a bare error finish.
		// Enable its raw events internally so we can distinguish capacity from other failures.
		const hideRaw = model.provider === CUSTOM_RESPONSES_PROVIDER && !params.includeRawChunks
		const request = hideRaw ? { ...params, includeRawChunks: true } : params
		for (let attempt = 0; ; attempt += 1) {
			params.abortSignal?.throwIfAborted()
			const delayMs = RETRY_DELAYS_MS[attempt]
			try {
				const result = await model.doStream(request)
				const prefix = await readPrefix(result.stream, delayMs !== undefined)
				if (prefix) {
					let stream = replayPrefix(result.stream, prefix)
					if (hideRaw) {
						stream = stream.pipeThrough(
							new TransformStream<StreamPart, StreamPart>({
								transform(part, controller) {
									if (part.type !== 'raw') controller.enqueue(part)
								},
							}),
						)
					}
					return { ...result, stream }
				}
			} catch (error) {
				if (delayMs === undefined || !isCapacityError(error)) throw error
			}
			if (delayMs === undefined) throw new Error('Missing Codex capacity retry delay')
			onRetry?.(delayMs)
			await delay(delayMs, undefined, { signal: params.abortSignal })
		}
	}

	// Keep provider-specific metadata such as the Responses model's reasoning summary.
	return new Proxy(model, {
		get(target, key) {
			if (key === 'doStream') return doStream
			if (key === 'doGenerate') return target.doGenerate.bind(target)
			return Reflect.get(target, key)
		},
	})
}
