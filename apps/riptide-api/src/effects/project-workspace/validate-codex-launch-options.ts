import { isEffortSupported, isFastModeSupported } from '@humanlayer/ai/config'
import type { CodingAgent } from '@humanlayer/schemas/coding-agent'
import { findHostModelCatalogEntry, type HostModelCatalog } from '@humanlayer/schemas/zod/model-catalog'
import { Effect } from 'effect'

import { UnsupportedCodexLaunchOption } from './errors'

export const validateCodexLaunchOptions = Effect.fn('project_workspace.validate_codex_launch_options')(
	function* (input: {
		codingAgent: CodingAgent
		provider?: string | null | undefined
		model?: string | null | undefined
		effort?: string | null | undefined
		fastMode?: boolean | null | undefined
		catalog: HostModelCatalog | null
	}) {
		const { codingAgent, provider, model, effort, fastMode, catalog } = input
		if (provider !== 'codex') return
		const entry = findHostModelCatalogEntry(catalog, 'codex', model)
		if (!isEffortSupported(codingAgent, provider, model, effort, entry)) {
			return yield* new UnsupportedCodexLaunchOption({
				message: 'Choose an effort level supported by this model on the selected host.',
			})
		}
		if (!isFastModeSupported(codingAgent, provider, model, fastMode, entry)) {
			return yield* new UnsupportedCodexLaunchOption({
				message: 'Turn off fast mode or choose a model that supports it on the selected host.',
			})
		}
	},
)
