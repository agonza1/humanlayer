import type { HostModelCatalog } from '@humanlayer/schemas/zod/model-catalog'

export const narrowCodexCatalog: HostModelCatalog = {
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
				defaultEffort: 'low',
				supportsFastMode: false,
				supportsAutoMode: false,
			},
		],
	},
}
