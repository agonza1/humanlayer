import { afterEach, expect, test, vi } from 'vitest'

import type { DaemonServices, ORPCClient } from '@/agents/claudecode/types'
import { AdmissionQueue, capacityFull, retryAdmission } from '@/handlers/sessions/admission-queue'
import { claimSessionRun } from '@/handlers/sessions/claim-session-run'

import { createMockDaemonServices } from '../helpers/create-mock-daemon-services'
import { makeSessionChange } from '../helpers/session-fixtures'

vi.mock('@/lib/memory-pressure', () => ({ sessionCapacity: async () => 1 }))

afterEach(() => vi.useRealTimers())

test('a waiting continuation gets the next free slot ahead of a fresh launch', async () => {
	vi.useFakeTimers()
	const old = makeSessionChange({
		type: 'update',
		value: { id: 'old', status: 'resuming', coding_agent: 'codelayer' },
	}).value
	const fresh = makeSessionChange({
		type: 'insert',
		value: { id: 'new', status: 'ready_for_launch', coding_agent: 'codelayer' },
	}).value
	const calls: string[] = []
	const ids: string[] = []
	let free = false
	const update: ORPCClient['sessions']['update'] = async (input) => {
		if (input.runClaim) {
			calls.push(input.sessionId)
			if (input.sessionId === old.id) ids.push(input.runClaim.attemptId)
			if (!free) return { success: false, transactionId: 'test', runClaim: 'worker-limit' }
			free = false
		}
		return { success: true, transactionId: 'test', runClaim: 'claimed' }
	}
	const services = createMockDaemonServices({ orpc: { sessions: { update } } as unknown as ORPCClient })
	services.collections.sessions = {
		get: (id: string) => (id === old.id ? old : fresh),
		toArray: [old, fresh],
	} as unknown as DaemonServices['collections']['sessions']
	try {
		const first = claimSessionRun({ session: old, services })
		await vi.advanceTimersByTimeAsync(100)
		expect(calls).toEqual(['old'])
		free = true
		const second = claimSessionRun({ session: fresh, services })
		await vi.advanceTimersByTimeAsync(4900)
		expect(calls).toEqual(['old', 'old', 'new'])
		expect((await first)?.session.id).toBe(old.id)
		expect(ids[0]).toBe(ids[1])
		free = true
		await vi.advanceTimersByTimeAsync(5000)
		expect((await second)?.session.id).toBe(fresh.id)
		expect(calls).toEqual(['old', 'old', 'new', 'new'])
	} finally {
		await services.daemonRuntime.dispose()
	}
})

test('a scope conflict yields to independent work and retains its place next pass', async () => {
	vi.useFakeTimers()
	const queue = new AdmissionQueue()
	const { signal } = new AbortController()
	const calls: string[] = []
	let blocked = true
	const first = queue.enqueue(signal, async () => {
		calls.push('old')
		return blocked ? retryAdmission : 'first'
	})
	const other = queue.enqueue(signal, async () => {
		calls.push('other')
		return 'other'
	})
	expect(await other).toBe('other')
	await vi.advanceTimersByTimeAsync(0)
	blocked = false
	const later = queue.enqueue(signal, async () => {
		calls.push('late')
		return 'later'
	})
	await vi.advanceTimersByTimeAsync(5000)
	expect(await Promise.all([first, later])).toEqual(['first', 'later'])
	expect(calls).toEqual(['old', 'other', 'old', 'late'])
})

test('cancelled and failed probes leave no slot or timer behind', async () => {
	vi.useFakeTimers()
	const queue = new AdmissionQueue()
	const controller = new AbortController()
	const failure = queue.enqueue(controller.signal, async () => {
		throw new Error('offline')
	})
	const pending = queue.enqueue(controller.signal, async () => capacityFull)
	await expect(failure).rejects.toThrow('offline')
	await vi.advanceTimersByTimeAsync(0)
	controller.abort()
	expect(await pending).toBeUndefined()
	expect(vi.getTimerCount()).toBe(0)
	expect(await queue.enqueue(new AbortController().signal, async () => 'fresh')).toBe('fresh')
})

test('a free host admits independent requests without waiting for the first run to finish', async () => {
	const queue = new AdmissionQueue()
	const { signal } = new AbortController()
	const order: number[] = []
	const requests = [1, 2, 3].map((id) =>
		queue.enqueue(signal, async (full) => {
			expect(full).toBe(false)
			order.push(id)
			return id
		}),
	)
	expect(await Promise.all(requests)).toEqual([1, 2, 3])
	expect(order).toEqual([1, 2, 3])
})

test('a cancelled queued request does not claim when an earlier probe finishes', async () => {
	const queue = new AdmissionQueue()
	const gate = Promise.withResolvers<string>()
	const cancelled = new AbortController()
	const probe = vi.fn(async () => 'unexpected')
	const first = queue.enqueue(new AbortController().signal, async () => gate.promise)
	const next = queue.enqueue(cancelled.signal, probe)
	cancelled.abort()
	expect(await next).toBeUndefined()
	gate.resolve('ok')
	expect(await first).toBe('ok')
	expect(probe).not.toHaveBeenCalled()
})
