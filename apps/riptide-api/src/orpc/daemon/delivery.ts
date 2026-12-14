import { sessions } from '@humanlayer/db/tables/sessions'
import { tasks } from '@humanlayer/db/tables/tasks'
import type { DeliveryAction } from '@humanlayer/riptide-api-contract/daemon/delivery'
import { decodeDelivery, deliveryReviewVerdict, sameDeliveryHeads } from '@humanlayer/schemas/zod/automatic-delivery'
import { and, asc, eq, exists, inArray, isNotNull, or, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { claimTaskDelivery, completeTaskDelivery, deliveryContext, lockDeliveryTask } from '../../db/automatic-delivery'
import {
	reserveDeliveryBlockerAlerts,
	reserveTaskAttentionAlert,
	type SlackBlockerDispatch,
} from '../../db/delivery-blocker-alerts'
import {
	CHECKOUT_OBSERVATION_BLOCKERS,
	completeImplementationInspection,
	readTaskReconciliation,
	reconcileImplementation,
} from '../../db/implementation-reconciliation'
import { enrollProjectDelivery } from '../../db/project-delivery'
import { activeTaskAttention } from '../../db/task-attention'
import { lockDueTaskAttention } from '../../db/task-attention'
import { TaskDiffService } from '../../effects/services/task-diff-durable-streams/task-diff-durable-streams.service'
import { dispatchDeliveryAlerts } from '../../lib/dispatch-delivery-alerts'
import { reconcileImplementationTask } from '../../lib/implementation-reconciliation-events'
import { daemonBase, requiresDaemonBillingMiddleware } from '../base'

export const claimDeliveryProcedure = daemonBase.delivery.claim
	.use(requiresDaemonBillingMiddleware)
	.handler(async ({ input, context }) => {
		const { organizationId, userId, hostId } = context.auth
		const { db, effectRuntime } = context.services
		const { action, alerts } = await db.transaction(async (tx) => {
			const withTaskAttention = async (action: DeliveryAction | null, alerts: SlackBlockerDispatch[] = []) => {
				const now = Date.now()
				const due = await lockDueTaskAttention(tx, { organizationId, userId, hostId }, now)
				const authored = due ? await reserveTaskAttentionAlert(tx, due, hostId, now) : []
				return { action, alerts: [...alerts, ...authored] }
			}
			const candidates = await tx
				.select()
				.from(tasks)
				.where(
					and(
						eq(tasks.organization_id, organizationId),
						eq(tasks.resource_owner_user_id, userId),
						eq(tasks.archived, false),
						or(isNotNull(tasks.automatic_delivery), isNotNull(tasks.delivery_snapshot)),
					),
				)
				.for('no key update', { skipLocked: true })
			// Rotate waiting/manual-merge tasks behind less recently serviced tasks.
			candidates.sort(
				(a, b) =>
					(decodeDelivery(a.automatic_delivery)?.managedAt ?? 0) -
					(decodeDelivery(b.automatic_delivery)?.managedAt ?? 0),
			)
			for (const task of candidates) {
				await enrollProjectDelivery(tx, task, hostId)
				if (decodeDelivery(task.automatic_delivery)?.hostId !== hostId) continue
				const action = await claimTaskDelivery(
					tx,
					task,
					input.supportsObservation === true,
					input.supportsMergedPublicationRecovery === true,
					input.supportsGithubCheckRetry === true,
				)
				if (action && action.kind !== 'observe') return withTaskAttention(action)
				const updated = await lockDeliveryTask(tx, task.id, organizationId)
				if (!updated) continue
				const alerts = await reserveDeliveryBlockerAlerts(tx, updated, { checkReminder: !action })
				if (action || alerts.length) return withTaskAttention(action, alerts)
			}
			const legacy = await tx
				.select()
				.from(tasks)
				.where(
					and(
						eq(tasks.organization_id, organizationId),
						eq(tasks.resource_owner_user_id, userId),
						eq(tasks.archived, false),
						eq(tasks.is_draft, false),
						or(
							and(
								sql`${tasks.implementation_reconciliation} -> 'decision' ->> 'status' = 'verifying'`,
								sql`${tasks.implementation_reconciliation} -> 'decision' ->> 'hostId' = ${hostId}`,
							),
							and(
								sql`${tasks.implementation_reconciliation} #>> '{decision,reason}' = 'verification-expired'`,
								sql`${tasks.implementation_reconciliation} ->> 'inspectionAttempts' = '0'`,
								sql`${tasks.implementation_reconciliation} ->> 'wakeAt' is null`,
							),
							input.supportsObservation
								? and(
										sql`${tasks.implementation_reconciliation} -> 'decision' ->> 'status' = 'blocked'`,
										inArray(
											sql<string>`${tasks.implementation_reconciliation} -> 'decision' ->> 'reason'`,
											CHECKOUT_OBSERVATION_BLOCKERS,
										),
										sql`coalesce((${tasks.implementation_reconciliation} ->> 'observeAfter')::bigint, 0) <= ${Date.now()}`,
									)
								: undefined,
						),
						sql`(${tasks.implementation_reconciliation} -> 'lease' is null or
						(${tasks.implementation_reconciliation} -> 'lease' ->> 'expiresAt')::bigint <= ${Date.now()})`,
						exists(
							tx
								.select({ id: sessions.id })
								.from(sessions)
								.where(
									and(
										eq(sessions.task_id, tasks.id),
										eq(sessions.organization_id, organizationId),
										eq(sessions.resource_owner_user_id, userId),
										eq(sessions.host_id, hostId),
										eq(sessions.archived, false),
									),
								),
						),
					),
				)
				.orderBy(asc(tasks.id))
				.limit(24)
				.for('no key update', { skipLocked: true })
			for (const task of legacy) {
				const action = await reconcileImplementation(tx, task, { hostId })
				const alerts = await reserveDeliveryBlockerAlerts(tx, task)
				if (action || alerts.length) return withTaskAttention(action, alerts)
			}
			return withTaskAttention(null)
		})
		await dispatchDeliveryAlerts(db, effectRuntime, alerts)
		return { action }
	})

export const completeDeliveryProcedure = daemonBase.delivery.complete
	.use(requiresDaemonBillingMiddleware)
	.handler(async ({ input, context, errors }) => {
		const { organizationId, userId, hostId } = context.auth
		const result = await context.services.db.transaction(async (tx) => {
			const task = await lockDeliveryTask(tx, input.taskId, organizationId)
			if (!task) throw errors.NOT_FOUND()
			if (task.resource_owner_user_id !== userId) throw errors.FORBIDDEN()
			const reconciliation = readTaskReconciliation(task)
			if (reconciliation.lease?.id === input.leaseId) {
				if (reconciliation.lease.hostId !== hostId) throw errors.FORBIDDEN()
				const accepted = await completeImplementationInspection(tx, task, { ...input, hostId })
				const recoverPublication =
					accepted &&
					reconciliation.lease.kind !== 'observe' &&
					input.inspectionIssue === 'pr-missing' &&
					task.auto_advance_implementation_to_pr
				return {
					accepted,
					archived: false,
					alerts: recoverPublication ? [] : await reserveDeliveryBlockerAlerts(tx, task),
					recoverPublication,
				}
			}
			const delivery = decodeDelivery(task.automatic_delivery)
			if (!delivery) return { accepted: false, archived: false, alerts: [] }
			if (delivery.hostId !== hostId) throw errors.FORBIDDEN()
			const observation = delivery.lease?.kind === 'observe' && delivery.lease.id === input.leaseId
			const accepted = await completeTaskDelivery(
				tx,
				task,
				input.leaseId,
				input.heads,
				input.error,
				input.recoveredCommits,
			)
			const updated = await lockDeliveryTask(tx, task.id, organizationId)
			const alerts =
				accepted && updated && (observation || decodeDelivery(updated.automatic_delivery)?.manualMergeNotice)
					? await reserveDeliveryBlockerAlerts(tx, updated, { checkReminder: true })
					: []
			return { accepted, archived: updated?.archived === true, alerts }
		})
		await dispatchDeliveryAlerts(context.services.db, context.services.effectRuntime, result.alerts)
		if (result.recoverPublication)
			await reconcileImplementationTask(context.services.db, context.services.effectRuntime, {
				taskId: input.taskId,
				organizationId,
			})
		if (result.archived)
			context.services.effectRuntime.runFork(
				Effect.gen(function* () {
					const taskDiff = yield* TaskDiffService
					yield* taskDiff.deleteTaskDiffStreams({ organizationId, taskId: input.taskId })
				}),
			)
		return { accepted: result.accepted }
	})
export const validateDeliveryProcedure = daemonBase.delivery.validate
	.use(requiresDaemonBillingMiddleware)
	.handler(async ({ input, context }) => {
		return context.services.db.transaction(async (tx) => {
			const task = await lockDeliveryTask(tx, input.taskId, context.auth.organizationId)
			if (!task || task.archived || task.resource_owner_user_id !== context.auth.userId)
				return { authorized: false }
			const delivery = decodeDelivery(task.automatic_delivery)
			if (
				!delivery ||
				delivery.authorizedBy !== task.resource_owner_user_id ||
				delivery.hostId !== context.auth.hostId ||
				delivery.mode !== 'merge' ||
				delivery.phase !== 'merge' ||
				delivery.lease?.id !== input.leaseId ||
				delivery.lease.kind !== 'merge' ||
				(delivery.githubCheckRetryStarted && (!delivery.lease.githubCheckRetry || activeTaskAttention(task))) ||
				delivery.lease.expiresAt < Date.now()
			)
				return { authorized: false }
			const snapshot = await deliveryContext(tx, task, delivery)
			const review = delivery.reviews.at(-1)
			return {
				authorized:
					snapshot.allIdle &&
					!snapshot.untracked &&
					snapshot.revision === delivery.lease.revision &&
					review !== undefined &&
					deliveryReviewVerdict(review) === 'clean' &&
					sameDeliveryHeads(review.heads, delivery.heads),
			}
		})
	})
