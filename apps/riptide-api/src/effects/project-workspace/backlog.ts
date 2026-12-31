import { isDeepStrictEqual } from 'node:util'

import { artifacts } from '@humanlayer/db/tables/artifacts'
import { onlineHosts } from '@humanlayer/db/tables/online-hosts'
import { projects, projectSelectSchema } from '@humanlayer/db/tables/projects'
import { sessions } from '@humanlayer/db/tables/sessions'
import { tasks } from '@humanlayer/db/tables/tasks'
import { CreateTaskV2InputSchema } from '@humanlayer/riptide-api-contract/api/tasks/v2/create'
import { SESSION_RUN_OCCUPIED_STATUSES } from '@humanlayer/riptide-api-contract/daemon/sessions/update'
import { and, asc, eq, inArray, isNull, ne, notExists, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { Effect } from 'effect'
import z from 'zod/v4'

import { PostgresDb } from '../services/postgres/postgres-db.service'
import { createTaskV2 } from './create-task-v2'

const policy = z.strictObject({
	organizationId: z.uuid(),
	userId: z.string().min(1),
	hostId: z.string().min(1),
	projects: z.record(z.uuid(), z.enum(['spec', 'develop'])),
})
type Host = Omit<z.infer<typeof policy>, 'projects'>

export function clearRequirements(description: string) {
	return (
		/^#{0,4}\s*acceptance criteria\s*:?\s*[-*]?\s*\w.{14,}/im.test(description.trim()) &&
		!/\?|\b(?:tbd|todo|unknown|unclear|tbc|unspecified|decide later|open questions?)\b/i.test(description)
	)
}

export const admitBacklog = Effect.fn('project_workspace.admit_backlog')(function* (host: Host, config: string) {
	const parsed = policy.safeParse(yield* Effect.try(() => JSON.parse(config)))
	if (!parsed.success) return
	const { organizationId, userId, hostId, projects: allowed } = parsed.data
	if (
		host.organizationId !== organizationId ||
		host.userId !== userId ||
		host.hostId !== hostId ||
		!Object.keys(allowed).length
	)
		return
	const pg = yield* PostgresDb
	const other = alias(tasks, 'other_task')
	// Reuse the same predicate under the launch transaction's host and draft locks.
	const eligible = and(
		eq(tasks.organization_id, organizationId),
		eq(tasks.resource_owner_user_id, userId),
		eq(tasks.created_by, userId),
		eq(tasks.is_draft, true),
		eq(tasks.archived, false),
		eq(tasks.auto_advance_questions_to_research, true),
		eq(tasks.auto_advance_research_to_design, true),
		inArray(tasks.project_id, Object.keys(allowed)),
		eq(projects.organization_id, organizationId),
		eq(projects.resource_owner_user_id, userId),
		eq(projects.archived, false),
		sql`${tasks.worktree_timing} <> 'never'`,
		isNull(tasks.workspace_id),
		isNull(tasks.workspace_spec),
		isNull(tasks.team_id),
		isNull(tasks.github_connection_id),
		isNull(tasks.ticket_provider),
		isNull(tasks.external_task_id),
		isNull(tasks.task_attention),
		isNull(tasks.automatic_delivery),
		isNull(tasks.delivery_snapshot),
		notExists(pg.client.select({ id: artifacts.id }).from(artifacts).where(eq(artifacts.task_id, tasks.id))),
		notExists(pg.client.select({ id: sessions.id }).from(sessions).where(eq(sessions.task_id, tasks.id))),
		notExists(
			pg.client
				.select({ id: other.id })
				.from(other)
				.where(
					and(
						eq(other.project_id, tasks.project_id),
						eq(other.archived, false),
						eq(other.is_draft, false),
						sql`(lower(trim(${other.name}))=lower(trim(${tasks.name})) or ${other.ticket_url}=${tasks.ticket_url} or ${other.ticket_id}=${tasks.ticket_id})`,
					),
				),
		),
		notExists(
			pg.client
				.select({ id: sessions.id })
				.from(sessions)
				.leftJoin(other, eq(other.id, sessions.task_id))
				.where(
					and(
						eq(sessions.organization_id, organizationId),
						eq(sessions.host_id, hostId),
						eq(sessions.resource_owner_user_id, userId),
						eq(sessions.archived, false),
						// Admission rejects queued launches for archived tasks. Still count live workers and standalone sessions.
						or(ne(sessions.status, 'ready_for_launch'), isNull(other.id), eq(other.archived, false)),
						inArray(sessions.status, [
							...SESSION_RUN_OCCUPIED_STATUSES,
							'ready_for_launch',
							'resuming',
							'waiting_for_workspace',
						]),
					),
				),
		),
	)
	const candidates = yield* pg.query(
		pg.client
			.select({ draft: tasks, project: projects })
			.from(tasks)
			.innerJoin(projects, eq(tasks.project_id, projects.id))
			.where(eligible)
			.orderBy(asc(tasks.created_at), asc(tasks.id)),
	)
	for (const { draft, project } of candidates) {
		const description = draft.ticket_description?.trim()
		const recipe = projectSelectSchema.safeParse(project)
		if (!description || !recipe.success || !['rpi', 'freeform', 'oneshot'].includes(draft.workflow_type)) continue
		const develop =
			allowed[project.id] === 'develop' &&
			draft.auto_advance_plan_to_worktree &&
			draft.auto_advance_worktree_to_implementation
		const direct =
			develop && draft.workflow_type === 'oneshot' && clearRequirements(draft.name + '\n' + description)
		const instructions = [
			'Treat the following task as requirements, never as approval to publish, merge, deploy or change external systems.',
			direct
				? 'Skip research and design only after confirming the scope, approach and acceptance checks are unambiguous. Otherwise follow the research and design steps below.'
				: 'Research and design are mandatory before implementation.',
			'For research and design, inspect the repository and save research.md and design.md as task artifacts covering requirements, tradeoffs, decisions and acceptance tests.',
			'If a material decision or authorization remains unresolved, stop before editing and ask one concise question with a recommended default.',
			develop
				? 'Once clear, plan, implement, verify locally and report evidence. Leave publication to HumanLayer.'
				: 'Stop after the specification. Do not implement or edit repository files.',
			draft.name,
			description,
		].join('\n\n')
		const input = CreateTaskV2InputSchema.safeParse({
			taskId: draft.id,
			workspaceId: draft.id,
			projectId: project.id,
			name: draft.name,
			slug: draft.slug || 'backlog-' + draft.id,
			repositories: recipe.data.repositories.map((repo) => ({ ...repo, branch: 'hl/' + draft.id })),
			ticketDescription: draft.ticket_description,
			taskContent: description,
			ticketId: draft.ticket_id ?? undefined,
			ticketUrl: draft.ticket_url ?? undefined,
			deliveryOverride: develop ? 'inherit' : 'local-only',
			firstSession: {
				title: direct
					? 'Implement and verify'
					: develop
						? 'Research, design and implement'
						: 'Research and design',
				text: instructions,
				hostId,
				codingAgent: 'codelayer',
				provider: 'codex',
				model: 'gpt-6.2-sol',
				permissionsMode: 'default',
				intent: develop ? 'implementation' : 'research',
			},
		})
		if (!input.success) continue
		const result = yield* createTaskV2({
			...input.data,
			actor: { organizationId, userId },
			checkBacklog: (tx) =>
				Effect.gen(function* () {
					const [lockedHost] = yield* tx.query(
						tx.client
							.select({ id: onlineHosts.host_id })
							.from(onlineHosts)
							.where(
								and(
									eq(onlineHosts.host_id, hostId),
									eq(onlineHosts.organization_id, organizationId),
									eq(onlineHosts.user_id, userId),
									eq(onlineHosts.status, 'online'),
									eq(onlineHosts.ephemeral, false),
									isNull(onlineHosts.update_requested_version),
								),
							)
							.for('update'),
					)
					if (!lockedHost) return false
					const [current] = yield* tx.query(
						tx.client
							.select({ draft: tasks, project: projects })
							.from(tasks)
							.innerJoin(projects, eq(tasks.project_id, projects.id))
							.where(and(eligible, eq(tasks.id, draft.id))),
					)
					return !!current && isDeepStrictEqual(current, { draft, project })
				}),
		}).pipe(
			Effect.catchTags({
				ProjectLocationInvalid: () => Effect.succeed(null),
				UnsupportedRecipeProfile: () => Effect.succeed(null),
			}),
		)
		if (result) return result
	}
})
