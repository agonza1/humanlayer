import type { AutomaticDelivery } from '@humanlayer/schemas/zod/automatic-delivery'
import type { TaskAttention } from '@humanlayer/schemas/zod/task-attention'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { TaskAttentionPanel } from './TaskAttentionPanel'

const { auth, setAttention, decideManualMerge } = vi.hoisted(() => ({
	auth: { user: { id: 'owner' } },
	setAttention: vi.fn(),
	decideManualMerge: vi.fn(),
}))
vi.mock('@/hooks/use-browser-auth', () => ({ useBrowserAuth: () => auth }))
vi.mock('@/orpc/client', () => ({
	useRiptideApi: () => ({ client: { tasks: { attention: { set: setAttention }, delivery: { decideManualMerge } } } }),
}))

const projectDraft = {
	id: 'task',
	resource_owner_user_id: 'owner',
	archived: false,
	is_draft: true,
	project_id: 'project',
	task_attention: null,
}

beforeEach(() => {
	auth.user.id = 'owner'
	setAttention.mockReset()
	decideManualMerge.mockReset()
})

afterEach(cleanup)

function openPanel(task: Parameters<typeof TaskAttentionPanel>[0]['task'] = projectDraft) {
	return render(
		<QueryClientProvider client={new QueryClient()}>
			<TaskAttentionPanel task={task} attention={[]} delivery={null} />
		</QueryClientProvider>,
	)
}

test('lets the owner record an external wait on a project draft', async () => {
	setAttention.mockResolvedValue({ attention: null })
	openPanel()
	fireEvent.click(screen.getByRole('button', { name: 'Set attention' }))
	fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'external_wait' } })
	fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Carrier review is pending' } })
	fireEvent.change(screen.getByLabelText('Responsible'), { target: { value: 'Carrier support' } })
	fireEvent.change(screen.getByLabelText('Next action'), { target: { value: 'Confirm the counting period' } })
	fireEvent.click(screen.getByRole('button', { name: 'Save attention' }))
	await waitFor(() =>
		expect(setAttention).toHaveBeenCalledWith(
			{
				taskId: projectDraft.id,
				expected: null,
				attention: {
					kind: 'external_wait',
					reason: 'Carrier review is pending',
					responsible: 'Carrier support',
					nextAction: 'Confirm the counting period',
					evidence: undefined,
					followUpAt: undefined,
				},
			},
			{ context: { silent: true } },
		),
	)
})

test('retains resolved evidence and notice status in task detail without allowing a nonowner to edit', () => {
	auth.user.id = 'collaborator'
	const attention: TaskAttention = {
		id: '019abcde-1234-7abc-8abc-123456789abc',
		revision: 2,
		authorizedBy: 'owner',
		kind: 'external_wait',
		reason: 'Carrier review is pending',
		responsible: 'Carrier support',
		nextAction: 'Confirm the counting period',
		evidence: 'Carrier ticket 42',
		openedAt: 1,
		updatedAt: 3,
		resolvedAt: 3,
		notice: {
			id: '00000000-0000-4000-8000-000000000003',
			reservedAt: 2,
			slack: { status: 'unavailable' },
			origin: { status: 'delivered', receipt: 'origin-id' },
		},
	}
	openPanel({ ...projectDraft, task_attention: attention })
	expect(screen.getByText('Last resolved attention')).toBeInTheDocument()
	expect(screen.getByText('Carrier ticket 42')).toBeInTheDocument()
	expect(screen.getByText(/Slack alert unavailable/)).toBeInTheDocument()
	expect(screen.queryByRole('button', { name: 'Set attention' })).toBeNull()
})

const offerId = '019abcde-1234-7abc-8abc-123456789abb'
const reviewSessionId = '019abcde-1234-7abc-8abc-123456789abc'
const merged = {
	repository: 'test/delivery',
	branch: 'feature',
	base: 'main',
	directory: '/tmp/delivery',
	number: 12,
	sha: 'a'.repeat(40),
	merged: true,
	draft: false,
}
const gaps = ['Optional Windows smoke test pending']
const managedDelivery: AutomaticDelivery = {
	version: 1,
	mode: 'pr-only',
	authorizedBy: 'owner',
	authorizedAt: 1,
	hostId: 'host',
	sourceSessionId: reviewSessionId,
	targets: [merged],
	policyAcknowledgement: 'Owner approved review',
	phase: 'attention',
	passes: 1,
	recoveryAttempts: 1,
	managedSessionId: null,
	managedAt: 1,
	deliverySessionIds: [reviewSessionId],
	workRevision: '',
	heads: [merged],
	lease: null,
	attention: 'Test gap',
	attentionObservation: { checkedAt: 10, heads: [merged] },
	manualMergeOffer: { id: offerId, reviewSessionId, workHash: 'digest' },
	reviews: [
		{
			sessionId: reviewSessionId,
			source: 'local-qa',
			verdict: 'blocked',
			automaticMergeAllowed: false,
			humanCheckpointsSatisfied: true,
			findings: [],
			evidence: 'Optional check pending',
			heads: [merged],
			optionalTestGaps: gaps,
		},
	],
}

test('lets the owner complete an exact merged PR with a reason', async () => {
	decideManualMerge.mockResolvedValue({ decision: { status: 'verifying' } })
	openPanel({ ...projectDraft, is_draft: false, automatic_delivery: managedDelivery })
	expect(screen.getByRole('link', { name: /PR #12/ })).toHaveAttribute(
		'href',
		'https://github.com/test/delivery/pull/12',
	)
	fireEvent.click(screen.getByRole('button', { name: 'Complete after manual merge' }))
	expect(screen.getByRole('button', { name: 'Complete with gaps recorded' })).toBeDisabled()
	fireEvent.change(screen.getByLabelText('Reason for completing'), { target: { value: 'Verify Windows later' } })
	fireEvent.click(screen.getByRole('button', { name: 'Complete with gaps recorded' }))
	await waitFor(() =>
		expect(decideManualMerge).toHaveBeenCalledWith(
			{
				taskId: projectDraft.id,
				offerId,
				decisionId: expect.any(String),
				choice: { action: 'complete', rationale: 'Verify Windows later' },
			},
			{ context: { silent: true } },
		),
	)
	expect(await screen.findByText(/Waiting for the task host/)).toBeInTheDocument()
})

test('keeps the reason and test gap visible to readers on the archived card', () => {
	auth.user.id = 'collaborator'
	openPanel({
		...projectDraft,
		is_draft: false,
		archived: true,
		automatic_delivery: {
			...managedDelivery,
			phase: 'archived',
			manualMergeCompletion: {
				status: 'completed',
				id: offerId,
				ownerId: 'owner',
				reviewSessionId,
				decidedAt: 11,
				heads: [merged],
				gaps,
				rationale: 'Verify Windows later',
				verifiedAt: 12,
			},
		},
	})
	expect(screen.getByText('Completed with test gaps recorded')).toBeInTheDocument()
	expect(screen.getByText(gaps[0]!)).toBeInTheDocument()
	expect(screen.getByText(/Verify Windows later/)).toBeInTheDocument()
	expect(screen.queryByRole('button', { name: 'Complete after manual merge' })).not.toBeInTheDocument()
})
