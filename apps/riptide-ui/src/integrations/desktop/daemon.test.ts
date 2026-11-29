import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
	electron: vi.fn<() => boolean>(),
	tauri: vi.fn<() => boolean>(),
}))

vi.mock('@/lib/utils', () => ({ isElectron: mocks.electron, isTauri: mocks.tauri }))
vi.mock('@/integrations/electron/daemon', () => ({}))
vi.mock('@/integrations/tauri/daemon', () => ({}))

import { shouldStartManagedDaemon } from './daemon'

describe('desktop managed daemon policy', () => {
	afterEach(() => vi.unstubAllEnvs())

	it.each(['Tauri', 'Electron'])('uses the external daemon when opted in on %s', (shell) => {
		mocks.tauri.mockReturnValue(shell === 'Tauri')
		mocks.electron.mockReturnValue(shell === 'Electron')
		vi.stubEnv('DEV', false)
		vi.stubEnv('VITE_PUBLIC_EXTERNAL_DAEMON', 'true')

		expect(shouldStartManagedDaemon()).toBe(false)
	})

	it.each([undefined, 'false'])('keeps the packaged Tauri daemon with flag %s', (flag) => {
		mocks.tauri.mockReturnValue(true)
		mocks.electron.mockReturnValue(false)
		vi.stubEnv('DEV', false)
		vi.stubEnv('VITE_PUBLIC_EXTERNAL_DAEMON', flag)

		expect(shouldStartManagedDaemon()).toBe(true)
	})
})
