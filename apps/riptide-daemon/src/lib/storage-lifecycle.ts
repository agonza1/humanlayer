import { createHash } from 'node:crypto'
import { lstat, mkdtemp, realpath, rmdir, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

import { decodeDelivery, deliveryReviewVerdict, sameDeliveryHeads } from '@humanlayer/schemas/zod/automatic-delivery'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const completion = () => ({ schema_version: 1, completed_at_epoch: Math.floor(Date.now() / 1000) })

/** Never recursively remove a child-controlled tree. Sentinel rechecks live references and age. */
export async function verificationScratch(root: string, task: string) {
	// Sandboxed hosts can inspect the root and resolve owned children without listing siblings.
	if (!isAbsolute(root) || !(await lstat(root)).isDirectory()) throw new Error('Invalid verification scratch root')
	const directory = await mkdtemp(join(root, `humanlayer-verify-${hash(task).slice(0, 16)}-`))
	const initial = await lstat(directory, { bigint: true })
	if (!initial.isDirectory() || (await realpath(directory)) !== directory)
		throw new Error('Invalid verification scratch directory')
	return {
		directory,
		async finish(success: boolean) {
			const current = await lstat(directory, { bigint: true })
			if (
				!current.isDirectory() ||
				current.dev !== initial.dev ||
				current.ino !== initial.ino ||
				current.birthtimeNs !== initial.birthtimeNs ||
				(await realpath(directory)) !== directory
			)
				throw new Error('Verification scratch identity changed')
			try {
				await rmdir(directory)
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error
				if (success)
					await writeFile(join(directory, '.humanlayer-complete.json'), JSON.stringify(completion()), {
						flag: 'wx',
						mode: 0o600,
					})
			}
		},
	}
}

/** A review hint only. Never infer authority to remove worktrees from a file. */
export async function recordArchivedWorktrees(taskId: string, value: unknown, hostId: string) {
	const root = process.env.HUMANLAYER_STORAGE_HANDOFF
	if (!root) return
	const delivery = decodeDelivery(value)
	if (delivery?.phase !== 'archived' || delivery.hostId !== hostId) return
	const { heads } = delivery
	const review = delivery.reviews.at(-1)
	if (
		!review ||
		deliveryReviewVerdict(review) !== 'clean' ||
		!sameDeliveryHeads(review.heads, heads) ||
		!heads.length ||
		!heads.every((head) => head.merged)
	)
		return
	if (!isAbsolute(root) || !(await lstat(root)).isDirectory()) throw new Error('Invalid storage handoff directory')
	const id = hash(JSON.stringify([taskId, hostId, heads]))
	try {
		await writeFile(
			join(root, `humanlayer-merged-${id}.json`),
			JSON.stringify({
				...completion(),
				task_id: taskId,
				host_id: hostId,
				heads,
			}),
			{ flag: 'wx', mode: 0o600 },
		)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
	}
}
