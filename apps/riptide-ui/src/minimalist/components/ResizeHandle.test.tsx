import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ResizeHandle } from './ResizeHandle'

function pointer(handle: HTMLElement, type: string, x: number, y: number) {
	fireEvent(handle, new MouseEvent(type, { button: 0, clientX: x, clientY: y, bubbles: true }))
}

describe('ResizeHandle pointer bounds', () => {
	it('reverses immediately after the sessions content cap or minimum stops a drag', () => {
		render(
			<div className="minimalist-ui">
				<section>
					<ResizeHandle pane="task-sessions" edge="bottom" />
				</section>
			</div>,
		)
		const handle = screen.getByRole('separator')
		const root = handle.closest<HTMLElement>('.minimalist-ui')!
		handle.setPointerCapture = vi.fn()
		vi.spyOn(handle.parentElement!, 'getBoundingClientRect').mockImplementation(() => {
			const size = Number.parseFloat(root.style.getPropertyValue('--task-sessions-h'))
			return { height: Math.min(Number.isNaN(size) ? 100 : size, 140) } as DOMRect
		})
		pointer(handle, 'pointerdown', 0, 100)
		pointer(handle, 'pointermove', 0, 500)
		expect(root.style.getPropertyValue('--task-sessions-h')).toBe('140px')
		pointer(handle, 'pointermove', 0, 484)
		expect(root.style.getPropertyValue('--task-sessions-h')).toBe('124px')
		pointer(handle, 'pointermove', 0, -500)
		expect(root.style.getPropertyValue('--task-sessions-h')).toBe('60px')
		pointer(handle, 'pointermove', 0, -484)
		expect(root.style.getPropertyValue('--task-sessions-h')).toBe('76px')
		pointer(handle, 'pointerup', 0, -484)
		expect(localStorage.getItem('hl-min-width-task-sessions')).toBe('76')
		expect(root).not.toHaveClass('pane-resizing-rows')
		pointer(handle, 'pointermove', 0, -400)
		expect(root.style.getPropertyValue('--task-sessions-h')).toBe('76px')
	})

	it.each(['left', 'right'] as const)('keeps the %s width edge responsive at both bounds', (edge) => {
		render(
			<div className="minimalist-ui">
				<section>
					<ResizeHandle pane="task-nav" edge={edge} />
				</section>
			</div>,
		)
		const handle = screen.getByRole('separator')
		const root = handle.closest<HTMLElement>('.minimalist-ui')!
		handle.setPointerCapture = vi.fn()
		vi.spyOn(handle.parentElement!, 'getBoundingClientRect').mockReturnValue({ width: 220 } as DOMRect)
		const direction = edge === 'right' ? 1 : -1
		pointer(handle, 'pointerdown', 0, 0)
		pointer(handle, 'pointermove', 1000 * direction, 0)
		expect(root.style.getPropertyValue('--task-nav-w')).toBe('480px')
		pointer(handle, 'pointermove', 984 * direction, 0)
		expect(root.style.getPropertyValue('--task-nav-w')).toBe('464px')
		pointer(handle, 'pointermove', -1000 * direction, 0)
		expect(root.style.getPropertyValue('--task-nav-w')).toBe('180px')
		pointer(handle, 'pointermove', -984 * direction, 0)
		expect(root.style.getPropertyValue('--task-nav-w')).toBe('196px')
		pointer(handle, 'pointercancel', -984 * direction, 0)
		expect(root).not.toHaveClass('pane-resizing')
		expect(localStorage.getItem('hl-min-width-task-nav')).toBe('196')
	})
})
