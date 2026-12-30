import type { DaemonServices } from '@/agents/claudecode/types'

// A daemon's launch and continuation fibers share a single admission order.
// Only the claim handshake is serialized. Execution still runs in parallel
// under the API's transactional capacity and workspace checks.
export const retryAdmission = Symbol('retry-admission')
export const capacityFull = Symbol('capacity-full')
type Retry = typeof retryAdmission | typeof capacityFull
type Waiter = (full: boolean) => Promise<boolean>

export class AdmissionQueue {
	private readonly pending = new Set<Waiter>()
	private running = false
	private timer?: ReturnType<typeof setTimeout>

	enqueue<T>(signal: AbortSignal, probe: (full: boolean) => Promise<T | Retry>): Promise<T | undefined> {
		return new Promise((resolve, reject) => {
			let probing = false
			const remove = () => {
				this.pending.delete(waiter)
				signal.removeEventListener('abort', cancel)
				if (!this.pending.size && this.timer) {
					clearTimeout(this.timer)
					this.timer = undefined
				}
			}
			const cancel = () => {
				// An in-flight claim owns its release, even after cancellation.
				if (probing) return
				remove()
				resolve(undefined)
			}
			const waiter: Waiter = async (full) => {
				probing = true
				try {
					const result = await probe(full)
					if (result === retryAdmission || result === capacityFull) return result === capacityFull
					remove()
					resolve(result as T)
				} catch (error) {
					remove()
					reject(error)
				} finally {
					probing = false
					if (signal.aborted) cancel()
				}
				return false
			}
			if (signal.aborted) return resolve(undefined)
			this.pending.add(waiter)
			signal.addEventListener('abort', cancel, { once: true })
			if (!this.running && !this.timer) void this.drain()
		})
	}

	private async drain() {
		this.running = true
		let full = false
		// Older blocked sessions retain their position. After a worker-limit
		// response, service only cancellation/stale checks until the next pass.
		for (const waiter of this.pending) {
			const saturated = await waiter(full)
			full ||= saturated
		}
		this.running = false
		if (this.pending.size) {
			this.timer = setTimeout(() => {
				this.timer = undefined
				void this.drain()
			}, 5_000)
		}
	}
}

type Sessions = DaemonServices['collections']['sessions']
const queues = new WeakMap<Sessions, AdmissionQueue>()

export function admissionQueue(sessions: Sessions) {
	let queue = queues.get(sessions)
	if (!queue) {
		queue = new AdmissionQueue()
		queues.set(sessions, queue)
	}
	return queue
}
