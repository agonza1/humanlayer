import { conversationEvents } from '@humanlayer/db/tables/conversation-events'
import { sessions } from '@humanlayer/db/tables/sessions'
import { tasks } from '@humanlayer/db/tables/tasks'
import {
	workspaceRepositoryStatusForUserForHost,
	workspaceRepositoryStatusSelectSchema,
} from '@humanlayer/db/tables/workspace-repository-status-for-user-for-host'
import { workspaces, workspaceSelectSchema } from '@humanlayer/db/tables/workspaces'
import {
	TaskDeliverySnapshotSchema,
	type AutomaticDelivery,
	type DeliveryTarget,
} from '@humanlayer/schemas/zod/automatic-delivery'
import { and, desc, eq, isNotNull } from 'drizzle-orm'

import { latestDeliveryMessage, saveDelivery, type DeliveryTransaction } from './automatic-delivery'
import { hasLabel, readTaskReconciliation } from './implementation-reconciliation'
import { activeTaskAttention } from './task-attention'

function hasSavedDescribePrFooter(content: string | null) {
	const blocks = content?.trimEnd().replaceAll('\r\n', '\n').split('\n\n') ?? []
	const outlineLink = /^You can view the structure outline here: \[[^\]\n]+\]\([^\n]+\)$/
	const last = blocks.at(-1)
	const command = last && outlineLink.test(last) && blocks.at(-2) === '---' ? blocks.at(-3) : last
	return command === '```\n/rpi:describe-pr\n```' || command === '```text\n/rpi:describe-pr\n```'
}

async function ownerOutlineHandoff(
	tx: DeliveryTransaction,
	source: typeof sessions.$inferSelect,
	organizationId: string,
	owner: string,
) {
	if (source.status !== 'ready_for_input' || !hasLabel(source, 'rpi:structure')) return

	const latest = await latestDeliveryMessage(tx, organizationId, source.id)
	if (latest?.role !== 'assistant') return

	// The worker message is durable before the asynchronous next-step extractor runs.
	const step = latest.nextStep?.extraction
	const describePr = step
		? step.type === 'next_step_found' && step.nextStepType === 'describe-pr'
		: hasSavedDescribePrFooter(latest.content)
	if (!describePr) return

	// The session-level extraction can outlive a later turn. Require a current
	// completion message and an attributed continuation. CodeLayer may echo the
	// prompt on resume without recording an author on that event.
	const [continuation, kickoff] = await tx
		.select({ userId: conversationEvents.user_id })
		.from(conversationEvents)
		.where(
			and(
				eq(conversationEvents.organization_id, organizationId),
				eq(conversationEvents.session_id, source.id),
				eq(conversationEvents.event_type, 'message'),
				eq(conversationEvents.role, 'user'),
				isNotNull(conversationEvents.user_id),
			),
		)
		.orderBy(desc(conversationEvents.created_at), desc(conversationEvents.id))
		.limit(2)
	return kickoff && continuation?.userId === owner ? latest.id : undefined
}

export async function enrollProjectDelivery(tx: DeliveryTransaction, task: typeof tasks.$inferSelect, hostId: string) {
	if (
		task.automatic_delivery !== null ||
		!task.delivery_snapshot ||
		!task.workspace_id ||
		!task.project_id ||
		task.archived ||
		task.is_draft
	)
		return
	const raw = task.delivery_snapshot
	const snapshot = TaskDeliverySnapshotSchema.parse(typeof raw === 'string' ? JSON.parse(raw) : raw)
	if (snapshot.localOnly || snapshot.mode === 'off' || snapshot.authorizedBy !== task.resource_owner_user_id) return
	const history = await tx
		.select()
		.from(sessions)
		.where(and(eq(sessions.task_id, task.id), eq(sessions.organization_id, task.organization_id)))
		.orderBy(desc(sessions.created_at))
	const implementation = history.find((session) => hasLabel(session, 'rpi:implementation'))
	const source = implementation ?? history.find((session) => !session.archived && session.status !== 'draft')
	if (
		!source ||
		source.host_id !== hostId ||
		source.created_by !== snapshot.authorizedBy ||
		source.resource_owner_user_id !== snapshot.authorizedBy ||
		source.archived
	)
		return
	const outlineHandoffEventId =
		!implementation && !activeTaskAttention(task)
			? await ownerOutlineHandoff(tx, source, task.organization_id, snapshot.authorizedBy)
			: undefined
	if (!implementation && !outlineHandoffEventId) return
	const [row] = await tx
		.select()
		.from(workspaces)
		.where(
			and(
				eq(workspaces.id, task.workspace_id),
				eq(workspaces.project_id, task.project_id),
				eq(workspaces.organization_id, task.organization_id),
			),
		)
	if (!row || row.resource_owner_user_id !== snapshot.authorizedBy || row.archived) return
	const workspace = workspaceSelectSchema.parse(row)
	const reports = await tx
		.select()
		.from(workspaceRepositoryStatusForUserForHost)
		.where(
			and(
				eq(workspaceRepositoryStatusForUserForHost.workspace_id, workspace.id),
				eq(workspaceRepositoryStatusForUserForHost.project_id, task.project_id),
				eq(workspaceRepositoryStatusForUserForHost.organization_id, task.organization_id),
				eq(workspaceRepositoryStatusForUserForHost.user_id, snapshot.authorizedBy),
				eq(workspaceRepositoryStatusForUserForHost.host_id, hostId),
			),
		)
	if (reports.length !== workspace.repositories.length) return
	const targets: DeliveryTarget[] = []
	for (const reportRow of reports) {
		const report = workspaceRepositoryStatusSelectSchema.parse(reportRow)
		const recipe = workspace.repositories.find((repo) => repo.repositoryIdentity === report.repository_identity)
		const materialized = report.materialization
		if (
			!recipe ||
			report.repository_remote_url !== recipe.remoteUrl ||
			report.status !== 'done' ||
			!report.repo_available ||
			report.error ||
			!materialized ||
			!materialized.path.startsWith('/') ||
			materialized.branch !== recipe.branch ||
			recipe.branch === recipe.defaultBranch ||
			!recipe.repositoryIdentity.startsWith('github.com/')
		)
			return
		targets.push({
			repository: recipe.repositoryIdentity.slice('github.com/'.length),
			branch: materialized.branch,
			base: recipe.defaultBranch,
			directory: materialized.path,
		})
	}
	const delivery: AutomaticDelivery = {
		version: 1,
		...snapshot,
		mode: snapshot.mode,
		hostId,
		sourceSessionId: source.id,
		targets,
		policyAcknowledgement:
			'Task-owner project delivery selection. Repository policy, explicit task limits and later human vetoes remain binding.',
		phase: 'implementation',
		passes: 0,
		recoveryAttempts: 0,
		managedSessionId: null,
		managedAt: 0,
		deliverySessionIds: [],
		workRevision: '',
		heads: [],
		reviews: [],
		attention: null,
		outlineHandoffEventId,
		alertRoutes:
			readTaskReconciliation(task).alertRoutes ??
			(outlineHandoffEventId ? { origin: { kind: 'session', sessionId: source.id } } : undefined),
		lease: null,
	}
	await saveDelivery(tx, task, delivery)
	task.automatic_delivery = delivery
}
