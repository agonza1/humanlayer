import type { ProviderType } from '@humanlayer/codelayer'
import type { HostModelCatalog } from '@humanlayer/schemas/zod/model-catalog'

type RiptideProviderType = ProviderType | 'firepass'

const CURRENT_TERRA = 'gpt-6.1-terra'
const LEGACY_TERRA = 'gpt-5.6-terra'
const CODEX_MODELS_WITH_TERRA_RESEARCH = new Set([
	'gpt-6.3-astra',
	'gpt-6.2-sol',
	'gpt-6.2-astra',
	CURRENT_TERRA,
	'gpt-6.1-sol',
	'gpt-6-astra',
	'gpt-6-sol',
	'gpt-6-luna',
	'gpt-5.6-sol',
	LEGACY_TERRA,
	'gpt-5.6-luna',
])

export function getResearchSubagentModelId(
	provider: RiptideProviderType,
	modelId: string,
	catalog: HostModelCatalog | undefined,
): string | undefined {
	if (provider !== 'codex' || !CODEX_MODELS_WITH_TERRA_RESEARCH.has(modelId)) return undefined
	if (catalog?.codex.status !== 'ok' || catalog.codex.models.length === 0) return LEGACY_TERRA
	const available = new Set(catalog.codex.models.map((entry) => entry.value))
	if (available.has(CURRENT_TERRA)) return CURRENT_TERRA
	return available.has(LEGACY_TERRA) ? LEGACY_TERRA : undefined
}
