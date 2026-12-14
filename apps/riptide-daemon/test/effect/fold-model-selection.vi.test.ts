import { describe, expect, it } from '@effect/vitest'
import type { HostModelCatalog } from '@humanlayer/schemas/zod/model-catalog'
import { Cause, ConfigProvider, Effect, Exit } from 'effect'

import {
	foldModelSelectionFromSession,
	makeFoldModel,
} from '../../src/effects/services/fold-sessions/fold-model-selection'
import type { FoldModelSelection } from '../../src/effects/services/fold-sessions/fold-sessions.schemas'

const required = {
	CODELAYER_CODEX_BASE_URL: 'https://bedrock-mantle.us-east-1.api.aws/openai/v1/responses/',
	CODELAYER_CODEX_API_KEY: 'test-key',
}

const resolveModel = (selection: FoldModelSelection, configuration: Record<string, string>) =>
	makeFoldModel(selection).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(configuration))))

const codexSelection: FoldModelSelection = {
	provider: 'codex',
	model: 'gpt-5.6-sol',
	reasoning: 'medium',
}

describe('custom Fold Codex configuration', () => {
	it('defaults an unset Codex session to Sol at medium without rewriting an explicit selection', () => {
		expect(foldModelSelectionFromSession({ provider: 'codex', model: null, effort: null })).toEqual({
			provider: 'codex',
			model: 'gpt-6.2-sol',
			reasoning: 'medium',
		})
		expect(foldModelSelectionFromSession({ provider: 'codex', model: 'gpt-6.3-astra', effort: 'max' })).toEqual({
			provider: 'codex',
			model: 'gpt-6.3-astra',
			reasoning: 'max',
		})
	})

	it('uses advertised effort when a stored value is no longer supported', () => {
		const catalog: HostModelCatalog = {
			probedAt: 1,
			anthropic: { status: 'unavailable', reason: 'not probed', models: [] },
			codex: {
				status: 'ok',
				models: [
					{
						provider: 'codex',
						value: 'gpt-6.2-sol',
						label: 'GPT-6.2 Sol',
						isDefault: true,
						hidden: false,
						effortLevels: ['low', 'medium'],
						supportsFastMode: false,
						supportsAutoMode: false,
					},
				],
			},
		}
		const row = { provider: 'codex', model: 'gpt-6.2-sol', effort: 'max' }
		expect(foldModelSelectionFromSession(row, catalog).reasoning).toBe('medium')
		expect(foldModelSelectionFromSession({ ...row, effort: 'low' }, catalog).reasoning).toBe('low')
		expect(foldModelSelectionFromSession(row).reasoning).toBe('max')
	})

	it.effect('preserves canonical current and legacy Codex model descriptors', () =>
		Effect.gen(function* () {
			for (const modelId of [
				'gpt-6.2-sol',
				'gpt-6.3-astra',
				'gpt-6.2-astra',
				'gpt-6.1-terra',
				'gpt-6.1-sol',
				'gpt-6-sol',
				'gpt-6-luna',
			]) {
				const model = yield* resolveModel({ provider: 'codex', model: modelId, reasoning: 'max' }, {})

				expect(model.activeModel).toMatchObject({
					providerKind: 'codex',
					modelId,
					requestedReasoningLevel: 'max',
				})
			}
		}),
	)

	it.effect('uses saved Codex authentication when no custom settings exist', () =>
		Effect.gen(function* () {
			const model = yield* resolveModel(codexSelection, {})

			expect(model.activeModel.providerKind).toBe('codex')
		}),
	)

	it.effect('maps custom endpoint settings to an OpenAI-compatible model', () =>
		Effect.gen(function* () {
			const model = yield* resolveModel(codexSelection, {
				...required,
				CODELAYER_CODEX_API_KEY_HEADER: 'api-key',
				CODELAYER_CODEX_MODEL: 'azure-deployment',
				CODELAYER_CODEX_REASONING_SUMMARY: 'concise',
			})

			expect(model.activeModel).toMatchObject({
				providerKind: 'openai-compatible',
				modelId: 'azure-deployment',
				reasoningSummary: 'concise',
			})
			expect(model.provider).toMatchObject({
				_tag: 'openai-compatible',
				baseUrl: 'https://bedrock-mantle.us-east-1.api.aws/openai/v1',
				apiKeyHeader: 'api-key',
			})
		}),
	)

	it.effect('omits reasoning summaries by default for custom endpoints', () =>
		Effect.gen(function* () {
			const model = yield* resolveModel(codexSelection, required)

			expect(model.activeModel.providerKind).toBe('openai-compatible')
			if (model.activeModel.providerKind !== 'openai-compatible') return
			expect(model.activeModel.reasoningSummary).toBeUndefined()
		}),
	)

	it.effect('treats an empty reasoning summary as omitted', () =>
		Effect.gen(function* () {
			const model = yield* resolveModel(codexSelection, {
				...required,
				CODELAYER_CODEX_REASONING_SUMMARY: '',
			})

			expect(model.activeModel.providerKind).toBe('openai-compatible')
			if (model.activeModel.providerKind !== 'openai-compatible') return
			expect(model.activeModel.reasoningSummary).toBeUndefined()
		}),
	)

	it.effect('requires the base URL and API key when any custom setting exists', () =>
		Effect.gen(function* () {
			const missingBaseUrl = yield* resolveModel(codexSelection, {
				CODELAYER_CODEX_MODEL: 'deployment',
			}).pipe(Effect.exit)
			const missingApiKey = yield* resolveModel(codexSelection, {
				CODELAYER_CODEX_BASE_URL: required.CODELAYER_CODEX_BASE_URL,
			}).pipe(Effect.exit)

			expect(Exit.isFailure(missingBaseUrl)).toBe(true)
			expect(Exit.isFailure(missingApiKey)).toBe(true)
			if (Exit.isFailure(missingBaseUrl)) {
				expect(Cause.pretty(missingBaseUrl.cause)).toContain('CODELAYER_CODEX_BASE_URL')
			}
			if (Exit.isFailure(missingApiKey)) {
				expect(Cause.pretty(missingApiKey.cause)).toContain('CODELAYER_CODEX_API_KEY')
			}
		}),
	)

	it.effect('rejects unsupported reasoning summaries', () =>
		Effect.gen(function* () {
			const result = yield* resolveModel(codexSelection, {
				...required,
				CODELAYER_CODEX_REASONING_SUMMARY: 'unsupported',
			}).pipe(Effect.exit)

			expect(Exit.isFailure(result)).toBe(true)
			if (Exit.isFailure(result)) {
				expect(Cause.pretty(result.cause)).toContain('CODELAYER_CODEX_REASONING_SUMMARY')
			}
		}),
	)
})
