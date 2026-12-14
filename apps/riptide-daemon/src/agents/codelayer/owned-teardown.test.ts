import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { runOwnedCommand } from './owned-process'
import { processTable, signalVerified, type Identity } from './process-table'

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }))
vi.mock('node:child_process', async (original) => ({
	...(await original<typeof import('node:child_process')>()),
	spawn,
}))
vi.mock('./process-table', async (original) => ({
	...(await original<typeof import('./process-table')>()),
	processTable: vi.fn(),
	signalVerified: vi.fn(),
}))

afterEach(() => {
	vi.useRealTimers()
	vi.resetAllMocks()
})

describe('interrupted command cleanup', () => {
	it.each(['inspection', 'signal'] as const)(
		'continues after a failed %s and never suspends a child',
		async (failure) => {
			vi.useFakeTimers()
			const child = Object.assign(new EventEmitter(), {
				pid: 800001,
				exitCode: null,
				signalCode: null as string | null,
				stdout: new PassThrough(),
				stderr: new PassThrough(),
				kill: vi.fn(),
			})
			spawn.mockReturnValue(child)
			const root = { pid: child.pid, parent: process.pid, started: '1:2', state: '' }
			const leaf = { pid: 800002, parent: child.pid, started: '1:3', state: '' }
			const other = { pid: 800003, parent: process.pid, started: '1:4', state: '' }
			let rows: Identity[] = [root, leaf, other]
			let failNext = false
			vi.mocked(processTable).mockImplementation(async () => {
				if (failNext) {
					failNext = false
					throw new Error('fixture inspection failure')
				}
				return rows
			})
			const signals: string[] = []
			vi.mocked(signalVerified).mockImplementation(async (entries, signal) => {
				signals.push(signal)
				expect(entries).toEqual([leaf, root])
				if (signal === 'SIGTERM') {
					child.signalCode = signal
					child.emit('exit', null, signal)
					rows = [
						{ ...leaf, parent: 1 },
						other,
						{ ...root, started: 'new-root' },
						{ pid: 800004, parent: root.pid, started: 'new-child', state: '' },
					]
					if (failure === 'signal') throw new Error('fixture signal failure')
					failNext = true
				} else rows = [other]
			})
			const controller = new AbortController()
			const command = runOwnedCommand('fixture', { cwd: '/', timeout: 5000, signal: controller.signal })
			const rejected = expect(command).rejects.toThrow('fixture ' + failure + ' failure')
			await vi.advanceTimersByTimeAsync(10)
			controller.abort()
			await vi.advanceTimersByTimeAsync(1000)
			await rejected
			expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
			expect(child.kill).not.toHaveBeenCalled()
			expect(vi.getTimerCount()).toBe(0)
		},
	)
})
