import {
	DEFAULT_CODEX_MODEL,
	DEFAULT_CODEX_REASONING,
	getDefaultEffort,
	isEffortSupported,
} from '@humanlayer/ai/config'
import { codexModel } from '@humanlayer/fold-codex'
import { OpenAiReasoningSummary, openaiModel } from '@humanlayer/fold-core'
import { xaiModel } from '@humanlayer/fold-xai'
import { findHostModelCatalogEntry, type HostModelCatalog } from '@humanlayer/schemas/zod/model-catalog'
import { Config, Effect, Option } from 'effect'

import type { FoldModelSelection } from './fold-sessions.schemas'

export function foldModelSelectionFromSession(
	row:
		| {
				provider: string | null
				model: string | null
				effort: string | null
		  }
		| undefined,
	catalog?: HostModelCatalog,
) {
	const provider = row?.provider
	const model = row?.model ?? (provider === 'codex' ? DEFAULT_CODEX_MODEL : undefined)
	const entry = provider === 'codex' ? findHostModelCatalogEntry(catalog, provider, model) : null
	if (entry) {
		const effort = row?.effort
		const reasoning =
			effort != null && isEffortSupported('fold', provider, model, effort, entry)
				? effort
				: (getDefaultEffort('fold', provider, model, entry) ?? 'off')
		return { provider, model, reasoning }
	}
	const reasoning =
		row?.effort ?? (provider === 'codex' && model === DEFAULT_CODEX_MODEL ? DEFAULT_CODEX_REASONING : 'low')
	return { provider, model, reasoning }
}

const CUSTOM_CODEX_VARIABLES = [
	'CODELAYER_CODEX_BASE_URL',
	'CODELAYER_CODEX_API_KEY',
	'CODELAYER_CODEX_API_KEY_HEADER',
	'CODELAYER_CODEX_MODEL',
	'CODELAYER_CODEX_REASONING_SUMMARY',
] as const

const customCodexSettings = Config.all({
	baseUrl: Config.String('CODELAYER_CODEX_BASE_URL').pipe(Config.map((url) => url.replace(/\/responses\/?$/, ''))),
	apiKey: Config.Redacted('CODELAYER_CODEX_API_KEY'),
	apiKeyHeader: Config.option(Config.String('CODELAYER_CODEX_API_KEY_HEADER')),
	model: Config.option(Config.String('CODELAYER_CODEX_MODEL')),
	reasoningSummary: Config.option(Config.schema(OpenAiReasoningSummary, 'CODELAYER_CODEX_REASONING_SUMMARY')),
})

// `Config.option` over the whole group would treat a partial setup as absent; any custom variable must
// instead require the base URL and API key.
const customCodexConfiguration = Config.all(
	CUSTOM_CODEX_VARIABLES.map((name) => Config.option(Config.String(name))),
).pipe(
	Config.flatMap((values) =>
		values.some(Option.isSome)
			? customCodexSettings.pipe(Config.map(Option.some))
			: Config.succeed(Option.none<Config.Success<typeof customCodexSettings>>()),
	),
)

export const makeFoldModel = Effect.fn('fold.make_model')(function* (selection: FoldModelSelection) {
	if (selection.provider === 'xai') return xaiModel({ model: selection.model, reasoning: selection.reasoning })

	const customCodex = yield* customCodexConfiguration
	if (Option.isNone(customCodex)) return codexModel({ model: selection.model, reasoning: selection.reasoning })

	const custom = customCodex.value
	return openaiModel({
		model: Option.getOrElse(custom.model, () => selection.model),
		apiKey: custom.apiKey,
		baseUrl: custom.baseUrl,
		apiKeyHeader: Option.getOrUndefined(custom.apiKeyHeader),
		reasoning: selection.reasoning,
		reasoningSummary: Option.getOrUndefined(custom.reasoningSummary),
	})
})
