// @vitest-environment jsdom
import { expect, test } from 'vitest';
import { toggleHighlighterMenu, updateHighlighterMenu, highlights } from './highlighter';

test('pause and resume on the page without saving a selection made while reading', () => {
	document.body.innerHTML = '<p>Read this text.</p>';
	const select = () => {
		const range = document.createRange();
		range.selectNodeContents(document.querySelector('p')!);
		const selection = window.getSelection()!;
		selection.removeAllRanges();
		selection.addRange(range);
	};
	const button = () => document.querySelector<HTMLButtonElement>('#obsidian-switch-highlighter');
	try {
		toggleHighlighterMenu(true);
		expect(button()?.getAttribute('aria-pressed')).toBe('true');
		button()!.click();
		expect(document.body.classList.contains('obsidian-highlighter-active')).toBe(false);
		updateHighlighterMenu();
		expect(button()?.getAttribute('aria-pressed')).toBe('false');
		select();
		document.querySelector('p')!.dispatchEvent(new MouseEvent('mouseup', {bubbles: true}));
		expect(highlights).toHaveLength(0);
		expect(window.getSelection()?.toString()).toBe('Read this text.');
		button()!.click();
		expect(button()?.getAttribute('aria-pressed')).toBe('true');
		expect(highlights).toHaveLength(0);
		button()!.click();
		document.querySelector<HTMLButtonElement>('#obsidian-exit-highlighter')!.click();
		expect(button()).toBeNull();
	} finally {
		window.getSelection()?.removeAllRanges();
		toggleHighlighterMenu(false);
	}
});