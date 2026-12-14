import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { conversationEvents } from '@humanlayer/db/tables/conversation-events'
import { onlineHosts } from '@humanlayer/db/tables/online-hosts'
import { organizations } from '@humanlayer/db/tables/organizations'
import { projects } from '@humanlayer/db/tables/projects'
import { pullRequests } from '@humanlayer/db/tables/pull-requests'
import { queuedMessages } from '@humanlayer/db/tables/queued-messages'
import { sessionRepositories } from '@humanlayer/db/tables/session-repositories'
import { sessions } from '@humanlayer/db/tables/sessions'
import { tasks } from '@humanlayer/db/tables/tasks'
import { describeBoardTask } from '@humanlayer/schemas/task-board'
import type { AutomaticDelivery, DeliveryInspectionIssue } from '@humanlayer/schemas/zod/automatic-delivery'
import {
	formatPostgresDatabaseUrl,
	getExternalTestServicesConfig,
} from '@humanlayer/test-fixtures/external-test-services'
import { call } from '@orpc/server'
import { eq } from 'drizzle-orm'
import postgres from 'postgres'
import { uuidv7 } from 'uuidv7'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { lockDeliveryTask, type DeliveryTransaction } from '../../src/db/automatic-delivery'
import {
	completeImplementationInspection,
	readTaskReconciliation,
	reconcileImplementation,
	saveTaskReconciliation,
} from '../../src/db/implementation-reconciliation'
import {
	catchUpImplementationTasks,
	reconcileImplementationTask,
	startImplementationReconciliation,
} from '../../src/lib/implementation-reconciliation-events'
import { clearTaskAttentionProcedure, setTaskAttentionProcedure } from '../../src/orpc/api/tasks/attention'
import { configureDeliveryAlertsProcedure } from '../../src/orpc/api/tasks/delivery'
import { claimDeliveryProcedure, completeDeliveryProcedure } from '../../src/orpc/daemon/delivery'
import { createMockApiAuth, createMockApiContext, createMockDaemonAuth, createMockDaemonContext } from '../mocks'
import { createRuntimeWithTestPostgresLayer } from '../utils/effect-procedure-test-runtime'
import { requireExternalTestServices } from '../utils/external-test-services'
import { createTestDb, type TestDb } from '../utils/test-db'

await requireExternalTestServices()

describe('Implementation reconciliation', () => {
	let testDb: TestDb
	let runtime: ReturnType<typeof createRuntimeWithTestPostgresLayer>
	const ownerId = 'implementation-reconciliation-owner'
	const organizationId = uuidv7()
	const projectId = uuidv7()
	const head = {
		repository: 'owner/repository',
		branch: 'feature',
		base: 'main',
		directory: '/repo/feature',
		number: 3,
		sha: '8'.repeat(40),
		merged: false,
		draft: false,
	}

	beforeAll(async () => {
		testDb = await createTestDb('implementation_reconciliation')
		const { db } = testDb
		runtime = createRuntimeWithTestPostgresLayer(db)
		await db
			.insert(organizations)
			.values({ id: organizationId, name: 'Reconciliation', workos_organization_id: uuidv7() })
		await db.insert(projects).values({
			id: projectId,
			name: 'Project',
			organization_id: organizationId,
			created_by: ownerId,
			resource_owner_user_id: ownerId,
			// A new project default must not enroll the existing fixture.
			delivery_mode: 'merge',
			repositories: [
				{
					remoteUrl: 'https://github.com/owner/repository.git',
					repositoryIdentity: 'github.com/owner/repository',
					defaultBranch: 'main',
					default: true,
					autoPushBranch: false,
					copyGlobs: [],
				},
			],
		})
	}, 30_000)
	afterAll(async () => testDb?.cleanup())

	async function fixture(
		options: {
			label?: 'rpi:implementation' | 'rpi:describe-pr'
			status?: typeof sessions.$inferSelect.status
			offline?: boolean
			untracked?: boolean
			off?: boolean
			age?: number
			autoPublish?: boolean
			draft?: boolean
			archived?: boolean
			projectId?: string
			hostId?: string
		} = {},
	) {
		const { db } = testDb
		const taskId = uuidv7()
		const hostId = options.hostId ?? uuidv7()
		const sessionId = uuidv7()
		const updated = BigInt(Date.now() - (options.age ?? 0))
		const label = options.label ?? 'rpi:implementation'
		const branch = `feature-${taskId}`
		const target = { ...head, branch }
		if (!options.hostId)
			await db.insert(onlineHosts).values({
				organization_id: organizationId,
				user_id: ownerId,
				host_id: hostId,
				status: options.offline ? 'offline' : 'online',
				last_seen: BigInt(Date.now()),
			})
		await db.insert(tasks).values({
			id: taskId,
			name: 'Existing task',
			organization_id: organizationId,
			created_by: ownerId,
			resource_owner_user_id: ownerId,
			project_id: options.projectId ?? projectId,
			created_at: updated,
			updated_at: updated,
			is_draft: options.draft,
			archived: options.archived,
			auto_advance_implementation_to_pr: options.autoPublish,
			delivery_snapshot: options.off ? { mode: 'off', authorizedBy: ownerId, authorizedAt: Date.now() } : null,
		})
		await db.insert(sessions).values({
			id: sessionId,
			task_id: taskId,
			organization_id: organizationId,
			host_id: hostId,
			created_by: ownerId,
			resource_owner_user_id: ownerId,
			working_directory: head.directory,
			labels: [{ name: label, title: label.slice(4) }],
			status: options.status ?? 'ready_for_input',
			coding_agent: 'claude',
			provider: 'anthropic',
			model: 'opus',
			created_at: updated,
			updated_at: updated,
			last_activity_at: updated,
			next_step_suggestions: options.autoPublish
				? [
						{
							parsedAt: Date.now(),
							extraction: {
								type: 'next_step_found',
								nextStepPrompt: 'Use rpi:describe-pr',
								nextStepSummary: 'Publish the work',
								nextStepType: 'describe-pr',
								taskReference: taskId,
								suggestedDirectory: head.directory,
							},
						},
					]
				: undefined,
		})
		if (!options.untracked)
			await db.insert(sessionRepositories).values({
				organization_id: organizationId,
				task_id: taskId,
				session_id: sessionId,
				host_id: hostId,
				local_path: head.directory,
				repo_full_name: head.repository,
				branch,
			})
		const read = async () => (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0]!
		const state = async () => readTaskReconciliation(await read())
		const history = () => db.select().from(sessions).where(eq(sessions.task_id, taskId))
		const board = async () => describeBoardTask(await read(), await history())
		const locked = <A>(fn: (tx: DeliveryTransaction, task: typeof tasks.$inferSelect) => Promise<A>) =>
			db.transaction(async (tx) => fn(tx, (await lockDeliveryTask(tx, taskId, organizationId))!))
		const plan = () => reconcileImplementationTask(db, runtime, { taskId, organizationId })
		const context = createMockDaemonContext({
			auth: createMockDaemonAuth({ organizationId, userId: ownerId, hostId }),
			services: { db, dbReadReplica: db, effectRuntime: runtime },
		})
		const claim = (supportsObservation?: boolean) =>
			call(claimDeliveryProcedure, { supportsObservation }, { context }).then((response) => response.action)
		const complete = (
			leaseId: string,
			changes?: {
				error: string
				inspectionIssue: DeliveryInspectionIssue
			},
		) =>
			call(
				completeDeliveryProcedure,
				changes
					? { taskId, leaseId, heads: [], ...changes }
					: { taskId, leaseId, heads: [target], error: null },
				{ context },
			)
		const setStatus = (status: typeof sessions.$inferSelect.status) =>
			db.update(sessions).set({ status }).where(eq(sessions.id, sessionId))
		return {
			taskId,
			sessionId,
			hostId,
			target,
			read,
			state,
			history,
			board,
			locked,
			plan,
			claim,
			complete,
			setStatus,
		}
	}

	it('updates a stale draft blocker after a fresh GitHub read confirms the merge', async () => {
		const f = await fixture()
		await f.plan()
		const inspection = await f.claim()
		expect(
			await f.locked((tx, task) =>
				completeImplementationInspection(tx, task, {
					hostId: f.hostId,
					leaseId: inspection!.leaseId,
					heads: [{ ...f.target, draft: true }],
					error: null,
				}),
			),
		).toBe(true)
		expect((await f.state()).decision).toMatchObject({ status: 'blocked', reason: 'pr-not-ready' })
		const observe = await f.claim(true)
		expect(observe?.kind).toBe('observe')
		expect(
			await f.locked((tx, task) =>
				completeImplementationInspection(tx, task, {
					hostId: f.hostId,
					leaseId: observe!.leaseId,
					heads: [{ ...f.target, merged: true, draft: false }],
					error: null,
				}),
			),
		).toBe(true)
		expect(await f.board()).toMatchObject({
			columnId: 'in-review',
			delivery: {
				status: 'blocked',
				reason: 'GitHub merge confirmed. Assign independent review for the merged changes.',
			},
		})
		expect((await f.read()).archived).toBe(false)
	})

	it('retains the recorded verification claim wait after the worker finishes', async () => {
		const f = await fixture()
		await f.plan()
		const queued = await f.state()
		await f.locked((tx, task) =>
			saveTaskReconciliation(tx, task, {
				...queued,
				verificationQueuedAt: Date.now() - 3_000,
			}),
		)
		const claim = await f.claim()
		expect(claim?.kind).toBe('inspect')
		expect(await f.complete(claim!.leaseId)).toMatchObject({ accepted: true })
		const metrics = (await f.board()).deliveryMetrics
		expect(metrics?.claimLatencyMs).toBeGreaterThanOrEqual(3_000)
		expect(metrics?.recoveryAttempts).toBe(0)
	})

	it('serves the earliest verification deadline first for a shared host', async () => {
		const first = await fixture()
		const second = await fixture({ hostId: first.hostId })
		await first.plan()
		await second.plan()
		const pending = await second.state()
		if (pending.decision?.status !== 'verifying') throw new Error('Expected pending verification')
		const deadlineAt = Date.now() + 60_000
		await second.locked((tx, task) =>
			saveTaskReconciliation(tx, task, {
				...pending,
				decision: { ...pending.decision!, status: 'verifying', hostId: second.hostId, deadlineAt },
				wakeAt: deadlineAt,
			}),
		)
		expect(await first.claim()).toMatchObject({ taskId: second.taskId, kind: 'inspect' })
		expect(await first.claim()).toMatchObject({ taskId: first.taskId, kind: 'inspect' })
	})

	it('observes a PR updated from another checkout while preserving the legacy write guard and alert receipt', async () => {
		const { db } = testDb
		const f = await fixture({ label: 'rpi:describe-pr', autoPublish: true })
		await call(
			configureDeliveryAlertsProcedure,
			{ taskId: f.taskId, routes: { origin: { kind: 'session', sessionId: f.sessionId } } },
			{
				context: createMockApiContext({
					auth: createMockApiAuth({ organizationId, userId: ownerId }),
					services: { db, dbReadReplica: db, effectRuntime: runtime },
				}),
			},
		)
		await f.plan()
		const strict = (await f.claim())!
		expect(strict.kind).toBe('inspect')
		await f.complete(strict.leaseId, { error: 'Old checkout is dirty', inspectionIssue: 'checkout' })
		const blocker = (await f.state()).blockerAlert
		expect(blocker).toMatchObject({ slack: { status: 'unavailable' }, origin: { status: 'delivered' } })

		expect(await f.claim()).toBeNull()
		const observation = (await f.claim(true))!
		expect(observation.kind).toBe('observe')
		expect((await f.board()).delivery).toMatchObject({ status: 'blocked', stage: 'implementation' })
		await f.complete(observation.leaseId, { error: 'GitHub unavailable', inspectionIssue: 'pr-missing' })
		expect((await f.state()).blockerAlert).toEqual(blocker)
		expect(await f.claim(true)).toBeNull()
		expect(await f.history()).toHaveLength(1)

		// Advance only the read-only refresh deadline, not the implementation retry budget.
		await f.locked((tx, task) =>
			saveTaskReconciliation(tx, task, { ...readTaskReconciliation(task), observeAfter: Date.now() - 1 }),
		)
		const refresh = (await f.claim(true))!
		expect(refresh.kind).toBe('observe')
		expect(refresh.leaseId).not.toBe(observation.leaseId)
		expect(await f.complete(observation.leaseId)).toEqual({ accepted: false })
		expect(await f.complete(refresh.leaseId)).toEqual({ accepted: true })
		expect((await f.state()).decision).toEqual({ status: 'blocked', reason: 'review-required', stage: 'in-review' })
		expect((await f.board()).columnId).toBe('in-review')
		expect((await f.read()).automatic_delivery).toBeNull()
		expect(await f.history()).toHaveLength(1)
	})

	it('uses a committed session event and existing daemon rather than a browser to verify a delivery-off task', async () => {
		const { db, databaseName } = testDb
		const f = await fixture({ status: 'running', off: true })
		const listener = postgres(formatPostgresDatabaseUrl(getExternalTestServicesConfig(), databaseName))
		const stop = await startImplementationReconciliation(db, runtime, listener.listen)
		try {
			await expect(
				db.transaction(async (tx) => {
					await tx.update(sessions).set({ status: 'ready_for_input' }).where(eq(sessions.id, f.sessionId))
					throw new Error('fixture rollback')
				}),
			).rejects.toThrow('fixture rollback')
			expect((await f.state()).decision).toBeNull()
			await f.setStatus('ready_for_input')
			await expect.poll(async () => (await f.state()).decision?.status).toBe('verifying')
			// Reconciliation may still hold the row lock, so keep the first successful claim.
			const lease = await vi.waitFor(async () => {
				const action = await f.claim()
				if (!action) throw new Error('The task has no available delivery claim')
				return action
			})
			expect(lease).toMatchObject({
				taskId: f.taskId,
				kind: 'inspect',
				targets: [{ repository: head.repository, branch: f.target.branch, directory: head.directory }],
			})
			expect(await f.complete(lease.leaseId)).toEqual({ accepted: true })
			expect(await f.board()).toMatchObject({
				columnId: 'in-review',
				status: 'ready_for_input',
				delivery: { status: 'blocked', alert: { slack: 'unavailable', origin: 'unavailable' } },
			})
			expect(await f.read()).toMatchObject({
				archived: false,
				automatic_delivery: null,
				delivery_snapshot: { mode: 'off' },
			})
			expect(await f.history()).toHaveLength(1)
		} finally {
			await stop()
			await listener.end()
		}
	})

	it('reconciles saved wait and heartbeat deadlines without another workflow event', async () => {
		const { db, databaseName } = testDb
		const live = await fixture({ status: 'running' })
		const queued = await fixture({ label: 'rpi:describe-pr', status: 'ready_for_launch', age: 30 * 60_000 - 1800 })
		await db
			.update(onlineHosts)
			.set({ last_seen: BigInt(Date.now() - 120_000 + 1800) })
			.where(eq(onlineHosts.host_id, live.hostId))
		const listener = postgres(formatPostgresDatabaseUrl(getExternalTestServicesConfig(), databaseName))
		const stop = await startImplementationReconciliation(db, runtime, listener.listen)
		try {
			await expect
				.poll(async () => (await queued.state()).decision?.status, { timeout: 1450 })
				.toBe('waiting-publication')
			expect(await queued.board()).toMatchObject({
				delivery: { status: 'queued', deadlineAt: expect.any(Number) },
			})
			await expect
				.poll(async () => (await queued.state()).decision, { timeout: 4000 })
				.toMatchObject({ status: 'blocked', reason: 'publication-unavailable' })
			await expect
				.poll(async () => (await live.state()).decision, { timeout: 4000 })
				.toMatchObject({ status: 'blocked', reason: 'writer-unknown' })
			expect((await live.board()).status).toBe('running')
			expect((await queued.board()).status).toBe('ready_for_launch')
			expect(await live.history()).toHaveLength(1)
			expect(await queued.history()).toHaveLength(1)
			await db
				.update(onlineHosts)
				.set({ last_seen: BigInt(Date.now()) })
				.where(eq(onlineHosts.host_id, live.hostId))
			await expect.poll(async () => (await live.state()).decision).toBeNull()
		} finally {
			await stop()
			await listener.end()
		}
	})

	it('wakes and verifies the same implementation when its owner clears an attention blocker', async () => {
		const { db, databaseName } = testDb
		const f = await fixture()
		const opts = {
			context: createMockApiContext({
				auth: createMockApiAuth({ organizationId, userId: ownerId }),
				services: { db, dbReadReplica: db, effectRuntime: runtime },
			}),
		}
		const { attention } = await call(
			setTaskAttentionProcedure,
			{
				taskId: f.taskId,
				expected: null,
				attention: {
					kind: 'owner_input',
					reason: 'The release account needs confirmation.',
					responsible: 'Task owner',
					nextAction: 'Confirm the release account.',
				},
			},
			opts,
		)
		assert.ok(attention)
		await f.plan()
		const before = await f.claim()
		expect(before?.kind).toBe('inspect')
		await f.complete(before!.leaseId, { error: 'No matching PR', inspectionIssue: 'pr-ambiguous' })
		expect((await f.state()).decision).toMatchObject({ status: 'blocked', reason: 'pr-ambiguous' })

		const listener = postgres(formatPostgresDatabaseUrl(getExternalTestServicesConfig(), databaseName))
		const stop = await startImplementationReconciliation(db, runtime, listener.listen)
		try {
			const { attention: cleared } = await call(
				clearTaskAttentionProcedure,
				{ taskId: f.taskId, id: attention.id, revision: attention.revision },
				opts,
			)
			await expect.poll(async () => (await f.state()).decision?.status).toBe('verifying')
			assert.ok(cleared)
			expect((await f.read()).updated_at).toBe(BigInt(cleared.updatedAt))
			let after: Awaited<ReturnType<typeof f.claim>> = null
			await expect
				.poll(async () => {
					after ??= await f.claim()
					return after
				})
				.toMatchObject({ taskId: f.taskId, kind: 'inspect' })
			const resumed = after as Awaited<ReturnType<typeof f.claim>>
			expect(resumed?.leaseId).not.toBe(before?.leaseId)
			expect(await f.complete(resumed!.leaseId)).toMatchObject({ accepted: true })
			expect(await f.history()).toHaveLength(1)
		} finally {
			await stop()
			await listener.end()
		}
	})

	it('clears decisions and wakes whose last session disappeared while the API observer was disconnected', async () => {
		const { db, databaseName } = testDb
		const live = await fixture({ status: 'running' })
		const blocked = await fixture({ untracked: true })
		await live.plan()
		await blocked.plan()
		expect((await live.state()).wakeAt).toEqual(expect.any(Number))
		expect((await blocked.state()).decision?.status).toBe('blocked')
		for (const f of [live, blocked]) await db.delete(sessions).where(eq(sessions.id, f.sessionId))
		const listener = postgres(formatPostgresDatabaseUrl(getExternalTestServicesConfig(), databaseName))
		const stop = await startImplementationReconciliation(db, runtime, listener.listen)
		try {
			await expect.poll(async () => (await live.state()).wakeAt).toBeUndefined()
			await expect.poll(async () => (await blocked.state()).decision).toBeNull()
		} finally {
			await stop()
			await listener.end()
		}
	})

	it('catches up old and recent unenrolled cards without age-driven decisions or fake review placement', async () => {
		const old = await fixture({ label: 'rpi:describe-pr', age: 10 * 24 * 60 * 60_000, untracked: true })
		const recent = await fixture({ untracked: true })
		const archived = await fixture({ archived: true, untracked: true })
		const draft = await fixture({ draft: true, untracked: true })
		const active = await fixture({ status: 'running', untracked: true })
		const updatedAt = (await old.read()).updated_at
		await catchUpImplementationTasks(testDb.db, runtime)
		for (const f of [recent, old]) {
			expect((await f.state()).decision).toEqual({
				status: 'blocked',
				reason: 'workspace-required',
				stage: 'implementation',
			})
			expect((await f.board()).columnId).toBe('implementation')
			expect((await f.read()).automatic_delivery).toBeNull()
			expect(await f.history()).toHaveLength(1)
		}
		expect((await old.read()).updated_at).toBe(updatedAt)
		for (const f of [archived, draft]) expect((await f.read()).implementation_reconciliation).toBeNull()
		expect((await active.state()).decision).toBeNull()
		expect((await active.board()).status).toBe('running')
	})

	it('shows the same blocker and native receipt across replays, and replaces a materially different blocker', async () => {
		const { db } = testDb
		const f = await fixture({ offline: true, untracked: true })
		const opts = {
			context: createMockApiContext({
				auth: createMockApiAuth({ organizationId, userId: ownerId }),
				services: { db, dbReadReplica: db, effectRuntime: runtime },
			}),
		}
		await call(
			configureDeliveryAlertsProcedure,
			{
				taskId: f.taskId,
				routes: { origin: { kind: 'session', sessionId: f.sessionId } },
			},
			opts,
		)
		await f.plan()
		const first = (await f.state()).blockerAlert
		expect(first).toMatchObject({ slack: { status: 'unavailable' }, origin: { status: 'delivered' } })
		await db.update(tasks).set({ name: 'Edited passive title' }).where(eq(tasks.id, f.taskId))
		await f.plan()
		expect((await f.state()).blockerAlert).toEqual(first)
		await db.update(onlineHosts).set({ status: 'online' }).where(eq(onlineHosts.host_id, f.hostId))
		await f.plan()
		expect((await f.state()).decision).toMatchObject({ status: 'blocked', reason: 'workspace-required' })
		expect((await f.state()).blockerAlert?.id).not.toBe(first?.id)
		const messages = await db
			.select()
			.from(conversationEvents)
			.where(eq(conversationEvents.session_id, f.sessionId))
		expect(messages.filter((event) => event.content?.includes('delivery_blocker'))).toHaveLength(2)
	})

	it('catches up legacy blockers through a standing private Slack route without replaying receipts', async () => {
		const { db } = testDb
		const standingProjectId = uuidv7()
		const routeId = uuidv7()
		const appOrigin = 'http://127.0.0.1:51969'
		const [sourceProject] = await db.select().from(projects).where(eq(projects.id, projectId))
		await db.insert(projects).values({
			id: standingProjectId,
			name: 'Standing route fixture',
			organization_id: organizationId,
			created_by: ownerId,
			resource_owner_user_id: ownerId,
			repositories: sourceProject!.repositories,
		})
		const eligible = { projectId: standingProjectId, off: true, untracked: true }
		const legacy = await fixture(eligible)
		const optedOut = await fixture(eligible)
		const muted = await fixture(eligible)
		const archived = await fixture({ ...eligible, archived: true })
		const excluded = await fixture({ off: true, untracked: true })
		await db.update(tasks).set({ slack_notifications_muted: true }).where(eq(tasks.id, muted.taskId))
		const opts = {
			context: createMockApiContext({
				auth: createMockApiAuth({ organizationId, userId: ownerId }),
				services: { db, dbReadReplica: db, effectRuntime: runtime },
			}),
		}
		const directory = mkdtempSync(join(tmpdir(), 'standing-slack-catch-up-'))
		const grant = join(directory, 'local-grant.json')
		const script = join(directory, 'fake-provider.mjs')
		const requests = join(directory, 'requests.jsonl')
		try {
			vi.stubEnv('APP_ORIGIN', appOrigin)
			vi.stubEnv('HUMANLAYER_LOCAL_STANDING_SLACK_ALERT_RELAY_FILE', grant)
			await call(
				configureDeliveryAlertsProcedure,
				{ taskId: legacy.taskId, routes: { origin: { kind: 'session', sessionId: legacy.sessionId } } },
				opts,
			)
			await call(
				configureDeliveryAlertsProcedure,
				{ taskId: legacy.taskId, routes: { slackMode: 'inherit' } },
				opts,
			)
			await call(
				configureDeliveryAlertsProcedure,
				{ taskId: optedOut.taskId, routes: { slackMode: 'off' } },
				opts,
			)
			await catchUpImplementationTasks(db, runtime)
			const first = (await legacy.state()).blockerAlert
			expect(first).toMatchObject({
				id: expect.any(String),
				slack: { status: 'unavailable' },
				origin: { status: 'delivered', receipt: expect.any(String) },
			})
			expect(existsSync(requests)).toBe(false)

			writeFileSync(
				script,
				[
					"import { appendFileSync, existsSync, readFileSync } from 'node:fs';",
					"const message = JSON.parse(readFileSync(0, 'utf8'));",
					"const previous = existsSync(process.argv[2]) ? readFileSync(process.argv[2], 'utf8') : '';",
					"appendFileSync(process.argv[2], JSON.stringify(message) + '\\n');",
					"if (message.blocker === 'verification-expired' && !previous.includes(message.alertId)) { console.log(JSON.stringify({ status: 'unavailable' })); process.exit(0); }",
					'const { schemaVersion, routeId, projectId, taskId, alertId, teamId, channelId, botUserId } = message;',
					"console.log(JSON.stringify({ status: 'delivered', schemaVersion, routeId, projectId, taskId, alertId, teamId, channelId, botUserId, messageTs: '1710000000.000001' }));",
				].join('\n'),
			)
			writeFileSync(
				grant,
				JSON.stringify({
					schemaVersion: 2,
					routeId,
					organizationId,
					ownerId,
					projectIds: [standingProjectId],
					appOrigin,
					teamId: 'TFIXTURE',
					channelId: 'DFIXTURE',
					botUserId: 'UBOT',
					recipientUserId: 'URECIPIENT',
					executable: process.execPath,
					script,
					providerConfigFile: requests,
				}),
				{ mode: 0o600 },
			)
			const ordinary = await fixture(eligible)
			await catchUpImplementationTasks(db, runtime)
			const settled = (await legacy.state()).blockerAlert
			expect(settled).toMatchObject({
				id: first?.id,
				slackRoute: 'standing',
				slack: { status: 'delivered', receipt: 'TFIXTURE/DFIXTURE/1710000000.000001' },
				origin: first?.origin,
			})
			expect(await legacy.board()).toMatchObject({
				delivery: {
					status: 'blocked',
					alert: { slack: 'delivered', origin: 'delivered', slackRoute: 'standing' },
				},
			})
			expect((await ordinary.state()).blockerAlert).toMatchObject({
				slackRoute: 'standing',
				slack: { status: 'delivered' },
				origin: { status: 'unavailable' },
			})
			for (const task of [legacy, ordinary])
				expect(await task.read()).toMatchObject({
					automatic_delivery: null,
					delivery_snapshot: { mode: 'off' },
				})
			for (const task of [optedOut, muted])
				expect((await task.state()).blockerAlert).toMatchObject({
					slackRoute: 'off',
					slack: { status: 'unavailable' },
				})
			expect((await excluded.state()).blockerAlert).toMatchObject({
				slackRoute: 'unavailable',
				slack: { status: 'unavailable' },
			})
			expect((await archived.read()).implementation_reconciliation).toBeNull()
			await catchUpImplementationTasks(db, runtime)
			expect((await legacy.state()).blockerAlert).toEqual(settled)
			const posts = readFileSync(requests, 'utf8')
				.trim()
				.split('\n')
				.map((line) => JSON.parse(line))
			expect(posts).toMatchObject([
				{
					schemaVersion: 2,
					routeId,
					projectId: standingProjectId,
					taskId: legacy.taskId,
					alertId: first?.id,
					taskLabel: 'Existing task',
					blocker: 'workspace-required',
				},
				{ taskId: ordinary.taskId, alertId: (await ordinary.state()).blockerAlert?.id },
			])
			const events = await db
				.select()
				.from(conversationEvents)
				.where(eq(conversationEvents.session_id, legacy.sessionId))
			expect(events.filter((event) => event.content?.includes('delivery_blocker'))).toHaveLength(1)

			const unclaimed = await fixture({ projectId: standingProjectId, off: true })
			await unclaimed.plan()
			const verifying = await unclaimed.state()
			expect(verifying.decision).toMatchObject({ status: 'verifying', hostId: unclaimed.hostId })
			const deadlineAt = Date.now() + 5_000
			await unclaimed.locked((tx, task) =>
				saveTaskReconciliation(tx, task, {
					...verifying,
					decision: { status: 'verifying', hostId: unclaimed.hostId, deadlineAt },
					wakeAt: deadlineAt,
				}),
			)
			await db.update(onlineHosts).set({ status: 'offline' }).where(eq(onlineHosts.host_id, unclaimed.hostId))
			await unclaimed.plan()
			expect((await unclaimed.state()).decision?.status).toBe('verifying')
			const disconnected = await unclaimed.state()
			const elapsed = Date.now() - 1
			await unclaimed.locked((tx, task) =>
				saveTaskReconciliation(tx, task, {
					...disconnected,
					decision: { status: 'verifying', hostId: unclaimed.hostId, deadlineAt: elapsed },
					wakeAt: elapsed,
				}),
			)
			await catchUpImplementationTasks(db, runtime, { scope: 'deadline', cutoff: Date.now() })
			const expired = await unclaimed.state()
			expect(expired).toMatchObject({
				decision: { status: 'blocked', reason: 'verification-expired' },
				inspectionAttempts: 0,
				wakeAt: expect.any(Number),
				blockerAlert: { slack: { status: 'unavailable' }, origin: { status: 'delivered' } },
			})
			expect(await unclaimed.board()).toMatchObject({
				delivery: { reason: expect.stringContaining('No worker claimed') },
			})
			await db.update(onlineHosts).set({ status: 'online' }).where(eq(onlineHosts.host_id, unclaimed.hostId))
			expect(await unclaimed.claim()).toBeNull()
			await unclaimed.locked((tx, task) =>
				saveTaskReconciliation(tx, task, { ...expired, wakeAt: Date.now() - 1 }),
			)
			await catchUpImplementationTasks(db, runtime, { scope: 'deadline', cutoff: Date.now() })
			await unclaimed.plan()
			expect((await unclaimed.state()).blockerAlert).toMatchObject({
				id: expired.blockerAlert?.id,
				slack: { status: 'delivered' },
				origin: expired.blockerAlert?.origin,
			})
			const expiryPosts = readFileSync(requests, 'utf8')
				.trim()
				.split('\n')
				.map((line) => JSON.parse(line))
				.filter((post) => post.taskId === unclaimed.taskId)
			expect(expiryPosts).toHaveLength(2)
			for (const post of expiryPosts)
				expect(post).toMatchObject({
					alertId: expired.blockerAlert?.id,
					blocker: 'verification-expired',
					guidance: expect.stringContaining('No worker claimed'),
				})
			expect(await unclaimed.claim()).toMatchObject({ taskId: unclaimed.taskId, kind: 'inspect' })
			expect(await unclaimed.history()).toHaveLength(1)
		} finally {
			vi.unstubAllEnvs()
			rmSync(directory, { recursive: true, force: true })
		}
	})

	it('serializes a non-mutating inspection, allows one expiry retry, and fences late responses and changed scope', async () => {
		const { db } = testDb
		const f = await fixture()
		await f.plan()
		const claimed = await Promise.all([f.claim(), f.claim()])
		const first = claimed.find(Boolean)!
		expect(claimed.filter(Boolean)).toHaveLength(1)
		const expiry = (await f.state()).lease!.expiresAt
		await db
			.update(onlineHosts)
			.set({ last_seen: BigInt(expiry) })
			.where(eq(onlineHosts.host_id, f.hostId))
		const second = (await f.locked((tx, row) =>
			reconcileImplementation(tx, row, { hostId: f.hostId, now: expiry }),
		))!
		expect(second?.leaseId).not.toBe(first.leaseId)
		expect(await f.complete(first.leaseId)).toEqual({ accepted: false })
		await db.update(tasks).set({ ticket_description: 'New scope' }).where(eq(tasks.id, f.taskId))
		expect(await f.complete(second.leaseId)).toEqual({ accepted: false })
		expect((await f.state()).heads).toBeUndefined()
		expect(await f.history()).toHaveLength(1)
	})

	it('honors a queued writer and revoked publication authority under the same task lock', async () => {
		const { db } = testDb
		const f = await fixture({ autoPublish: true })
		await f.plan()
		const first = (await f.claim())!
		await db.insert(queuedMessages).values({
			organization_id: organizationId,
			resource_owner_user_id: ownerId,
			user_id: ownerId,
			session_id: f.sessionId,
			task_id: f.taskId,
			content: 'Continue with my instructions',
		})
		expect(await f.complete(first.leaseId)).toEqual({ accepted: false })
		expect(await f.history()).toHaveLength(1)
		await db.update(queuedMessages).set({ status: 'delivered' }).where(eq(queuedMessages.task_id, f.taskId))
		await f.plan()
		const second = (await f.claim())!
		await db.update(tasks).set({ auto_advance_implementation_to_pr: false }).where(eq(tasks.id, f.taskId))
		expect(await f.complete(second.leaseId, { error: 'Missing', inspectionIssue: 'pr-missing' })).toEqual({
			accepted: false,
		})
		await f.plan()
		const final = (await f.claim())!
		expect(await f.complete(final.leaseId, { error: 'Missing', inspectionIssue: 'pr-missing' })).toEqual({
			accepted: true,
		})
		expect((await f.state()).decision).toMatchObject({ reason: 'pr-missing' })
		expect(await f.history()).toHaveLength(1)
	})

	it('recovers an authorized missed stock publication once through the existing Describe PR admission', async () => {
		const f = await fixture({ autoPublish: true })
		await f.plan()
		const action = (await f.claim())!
		expect(await f.complete(action.leaseId, { error: 'Missing', inspectionIssue: 'pr-missing' })).toEqual({
			accepted: true,
		})
		await Promise.all([f.plan(), f.plan()])
		expect(await f.history()).toHaveLength(2)
		expect(await f.board()).toMatchObject({ columnId: 'implementation', delivery: { status: 'queued' } })
		expect((await f.read()).automatic_delivery).toBeNull()
	})

	it('rejects conflicting heads and preserves independently reviewed exact merged evidence until a new head is seen', async () => {
		const { db } = testDb
		const conflicting = await fixture()
		await conflicting.plan()
		const wrong = (await conflicting.claim())!
		expect(
			await conflicting.complete(wrong.leaseId, { error: 'Mismatch', inspectionIssue: 'pr-head-mismatch' }),
		).toEqual({ accepted: true })
		expect((await conflicting.state()).decision).toMatchObject({ reason: 'head-mismatch' })
		expect((await conflicting.board()).columnId).toBe('implementation')

		const reviewed = await fixture({ off: true })
		const verified = { ...reviewed.target, merged: true }
		const delivery: AutomaticDelivery = {
			version: 1,
			authorizedBy: ownerId,
			authorizedAt: Date.now(),
			mode: 'archive-only',
			hostId: reviewed.hostId,
			sourceSessionId: reviewed.sessionId,
			targets: [reviewed.target],
			policyAcknowledgement: 'Read-only verification',
			phase: 'disabled',
			passes: 1,
			recoveryAttempts: 0,
			managedSessionId: null,
			managedAt: 0,
			deliverySessionIds: [],
			workRevision: '',
			heads: [verified],
			attention: null,
			lease: null,
			reviews: [
				{
					sessionId: uuidv7(),
					source: 'local-qa',
					verdict: 'clean',
					automaticMergeAllowed: false,
					humanCheckpointsSatisfied: true,
					heads: [verified],
					findings: [],
					evidence: 'Verified',
				},
			],
		}
		await db.update(tasks).set({ automatic_delivery: delivery }).where(eq(tasks.id, reviewed.taskId))
		await reviewed.plan()
		const check = (await reviewed.claim())!
		await reviewed.locked((tx, row) =>
			completeImplementationInspection(tx, row, {
				hostId: reviewed.hostId,
				leaseId: check.leaseId,
				heads: [verified],
				error: null,
			}),
		)
		expect(await reviewed.board()).toMatchObject({ columnId: 'in-review', delivery: { status: 'review' } })
		expect((await reviewed.read()).archived).toBe(false)
		await db.insert(pullRequests).values({
			organization_id: organizationId,
			task_id: reviewed.taskId,
			repo_full_name: head.repository,
			number: head.number,
			url: 'https://github.com/owner/repository/pull/3',
			title: 'New revision',
			head_ref: reviewed.target.branch,
			base_ref: head.base,
			head_sha: 'a'.repeat(40),
			state: 'open',
		})
		await reviewed.plan()
		expect((await reviewed.state()).decision).toMatchObject({ status: 'verifying' })
		expect((await reviewed.state()).heads).toBeUndefined()
	})
})
