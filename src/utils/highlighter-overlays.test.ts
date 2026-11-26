// @vitest-environment jsdom
import { describe, test, expect, beforeAll, beforeEach, vi } from 'vitest';
import browser from 'webextension-polyfill';
import { applyHighlights, loadHighlights, recoverMissingClipTextHighlights, repositionHighlights, updateHighlights, type TextHighlightData } from './highlighter';
import { renderTextHighlight, clearTextHighlights, recoverMissingTextHighlights } from './highlighter-overlays';
import { getElementXPath } from './dom-utils';
import { generalSettings } from './storage-utils';

// Capture ranges handed to the CSS Custom Highlight API (not implemented in
// jsdom), so we can assert what renderTextHighlight resolved.
const addedRanges: Range[] = [];

beforeAll(() => {
	class MockHighlight {
		priority = 0;
		private ranges = new Set<Range>();
		add(range: Range) { this.ranges.add(range); addedRanges.push(range); }
		has(range: Range) { return this.ranges.has(range); }
		delete(range: Range) { const i = addedRanges.indexOf(range); if (i >= 0) addedRanges.splice(i, 1); return this.ranges.delete(range); }
		clear() { this.ranges.clear(); addedRanges.length = 0; }
	}
	(window as unknown as { Highlight: unknown }).Highlight = MockHighlight;
	(globalThis as unknown as { Highlight: unknown }).Highlight = MockHighlight;
	(globalThis as unknown as { CSS: unknown }).CSS = { highlights: new Map() };
});

beforeEach(() => {
	clearTextHighlights();
	addedRanges.length = 0;
});

describe('original-page highlight notes', () => {
	test('only drags the editor by its handle, clamps it, and reopens at the highlight', () => {
		document.body.innerHTML = '<p>Selected text</p>';
		const paragraph = document.querySelector('p')!;
		const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
		Object.defineProperty(Range.prototype, 'getClientRects', {
			configurable: true, value: () => [{ left: 20, right: 200, top: 100, bottom: 120 }],
		});
		const open = () => {
			paragraph.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 50, clientY: 105 }));
			document.querySelector<HTMLButtonElement>('.obsidian-highlight-note-edit')!.click();
			return document.querySelector<HTMLFormElement>('.obsidian-highlight-note-editor')!;
		};
		const point = (element: Element, type: string, x: number, y: number, id = 1) => {
			element.dispatchEvent(new PointerEvent(type, {
				bubbles: true, cancelable: true, isPrimary: true, pointerId: id, clientX: x, clientY: y,
			}));
		};
		try {
			updateHighlights([{ id: 'drag-test', type: 'text', xpath: getElementXPath(paragraph),
				content: 'Selected text', startOffset: 0, endOffset: 13 }]);
			applyHighlights();
			const editor = open();
			const actions = editor.parentElement!;
			const position = () => [actions.style.left, actions.style.top];
			const anchor = position();
			const handle = editor.querySelector<HTMLElement>('.obsidian-highlight-note-drag-handle');
			expect(handle?.textContent).toBe('Highlight note');
			const capture = vi.fn();
			handle!.setPointerCapture = capture;
			const field = editor.querySelector('textarea')!;
			field.value = 'unsaved draft';
			vi.spyOn(editor, 'getBoundingClientRect').mockImplementation(() => new DOMRect(
				parseFloat(actions.style.left), parseFloat(actions.style.top), 300, 180,
			));
			point(field, 'pointerdown', 50, 100);
			point(field, 'pointermove', 150, 200);
			expect(position()).toEqual(anchor);
			point(handle!, 'pointerdown', 50, 85);
			expect(capture).toHaveBeenCalledWith(1);
			point(handle!, 'pointermove', 170, 145, 2);
			expect(position()).toEqual(anchor);
			point(handle!, 'pointermove', 170, 145);
			expect(position()).toEqual([`${parseFloat(anchor[0]) + 120}px`, `${parseFloat(anchor[1]) + 60}px`]);
			point(handle!, 'pointermove', -100, 9000);
			const boundary = ['4px', `${window.innerHeight - 180 - 4}px`];
			expect(position()).toEqual(boundary);
			point(handle!, 'pointerup', -100, 9000);
			point(handle!, 'pointermove', 180, 150);
			expect(position()).toEqual(boundary);
			expect(field.value).toBe('unsaved draft');
			editor.querySelector<HTMLButtonElement>('.obsidian-highlight-note-cancel')!.click();
			expect(open().querySelector('textarea')!.value).toBe('');
			expect(position()).toEqual(anchor);
		} finally {
			updateHighlights([]);
			applyHighlights();
			if (rangeRects) Object.defineProperty(Range.prototype, 'getClientRects', rangeRects);
			else Reflect.deleteProperty(Range.prototype, 'getClientRects');
		}
	});

	test('edits a group without dropping separate notes, then restores, cancels, and clears them', async () => {
		document.body.innerHTML = '<p>First selected text</p><p>Second selected text</p><a href="#source">Source link</a>';
		const [first, second] = Array.from(document.querySelectorAll('p'));
		const url = location.href;
		const link = document.querySelector('a')!;
		const getRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
		Object.defineProperty(Range.prototype, 'getClientRects', {
			configurable: true,
			value(this: Range) {
				const top = this.startContainer.parentElement === first ? 40 : 80;
				return [{ left: 10, right: 180, top, bottom: top + 18 }];
			},
		});
		let stored: Record<string, unknown> = {};
		const get = vi.spyOn(browser.storage.local, 'get').mockImplementation(async () => stored);
		const set = vi.spyOn(browser.storage.local, 'set').mockImplementation(async value => {
			stored = JSON.parse(JSON.stringify(value));
		});
		const records: TextHighlightData[] = [first, second].map((p, i) => ({
			id: `part-${i}`, type: 'text', groupId: 'group', xpath: getElementXPath(p),
			content: p.textContent!, startOffset: 0, endOffset: p.textContent!.length,
			textQuote: { prefix: '', suffix: '' },
			notes: i === 0 ? ['keep\nline break', 'also keep'] : ['edit me'],
		}));
		const click = (target: Element, y: number) => target.dispatchEvent(new MouseEvent('click', {
			bubbles: true, cancelable: true, clientX: 20, clientY: y,
		}));
		const editButton = () => document.querySelector<HTMLButtonElement>('.obsidian-highlight-note-edit');
		const fields = () => Array.from(document.querySelectorAll<HTMLTextAreaElement>('.obsidian-highlight-note-editor textarea'));
		const save = () => document.querySelector<HTMLButtonElement>('.obsidian-highlight-note-save')!.click();
		try {
			updateHighlights(records);
			applyHighlights();
			expect(click(link, 85)).toBe(true);
			expect(editButton()?.offsetParent ?? null).toBeNull();
			click(second, 85);
			expect(editButton()?.textContent).toBe('Edit note');
			editButton()!.click();
			expect(fields().map(field => field.value)).toEqual(['keep\nline break', 'also keep', 'edit me']);
			fields()[2].value = 'edited';
			save();
			await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(1));
			expect(stored).toMatchObject({ highlights: { [url]: { highlights: [
				{ id: 'part-0', notes: ['keep\nline break', 'also keep', 'edited'] }, { id: 'part-1' },
			] } } });
			updateHighlights([]);
			applyHighlights();
			await loadHighlights();
			click(first, 45);
			editButton()!.click();
			expect(fields().map(field => field.value)).toEqual(['keep\nline break', 'also keep', 'edited']);
			fields()[0].value = 'discard this';
			document.querySelector<HTMLButtonElement>('.obsidian-highlight-note-cancel')!.click();
			expect(set).toHaveBeenCalledTimes(1);
			click(second, 85);
			editButton()!.click();
			expect(fields()[0].value).toBe('keep\nline break');
			for (const field of fields()) field.value = '';
			save();
			await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(2));
			const byUrl = stored.highlights as Record<string, { highlights: TextHighlightData[] }>;
			expect(byUrl[url].highlights.flatMap(record => record.notes || [])).toEqual([]);
		} finally {
			updateHighlights([]);
			applyHighlights();
			get.mockRestore();
			set.mockRestore();
			if (getRects) Object.defineProperty(Range.prototype, 'getClientRects', getRects);
			else Reflect.deleteProperty(Range.prototype, 'getClientRects');
		}
	});
});

test('a repaint registers owned cached highlights after registry deletion or replacement', () => {
	document.body.innerHTML = '<p>One Two</p>';
	const xpath = getElementXPath(document.querySelector('p')!);
	const registry = globalThis.CSS.highlights as unknown as Map<string, { has(range: Range): boolean }>;
	const other = new Set<Range>();
	registry.set('page-owned', other);
	try {
		updateHighlights([
			{ id: 'one', type: 'text', xpath, content: 'One', startOffset: 0, endOffset: 3 },
			{ id: 'two', type: 'text', xpath, content: 'Two', startOffset: 4, endOffset: 7, notes: ['note'] },
		]);
		applyHighlights();
		const normal = registry.get('obsidian-highlight');
		const annotated = registry.get('obsidian-annotated-highlight');
		expect(normal?.has(addedRanges[0])).toBe(true);
		expect(annotated?.has(addedRanges[1])).toBe(true);
		registry.delete('obsidian-highlight');
		registry.set('obsidian-annotated-highlight', other);
		repositionHighlights();
		expect(registry.get('obsidian-highlight')).toBe(normal);
		expect(registry.get('obsidian-annotated-highlight')).toBe(annotated);
		expect(registry.get('page-owned')).toBe(other);
		expect(normal?.has(addedRanges[0])).toBe(true);
		expect(annotated?.has(addedRanges[1])).toBe(true);
	} finally {
		registry.delete('page-owned');
		updateHighlights([]);
		applyHighlights();
	}
});

describe('live-page text recovery', () => {
	test.each([
		{ name: 'without context', prefix: '', shouldLocate: false },
		{ name: 'with unique context', prefix: 'Second: ', shouldLocate: true },
	])('agrees on duplicate quotes $name during paint and recovery', ({ prefix, shouldLocate }) => {
		const article = document.createElement('article');
		const paragraphs = '<p>First: same phrase</p><p>Second: same phrase</p>';
		document.body.replaceChildren(article);
		const record: TextHighlightData = { id: 'duplicate', type: 'text', xpath: '/missing',
			startOffset: 0, endOffset: 11, content: 'same phrase', textQuote: { prefix, suffix: '' }, notes: ['original'] };
		const check = () => {
			expect(addedRanges).toHaveLength(shouldLocate ? 1 : 0);
			if (shouldLocate) expect(addedRanges[0].startContainer.parentElement).toBe(article.lastElementChild);
		};
		try {
			article.innerHTML = paragraphs;
			updateHighlights([record]);
			applyHighlights();
			check();

			article.replaceChildren();
			repositionHighlights();
			expect(addedRanges).toHaveLength(0);
			article.innerHTML = paragraphs;
			recoverMissingTextHighlights();
			check();
		} finally {
			updateHighlights([]);
			applyHighlights();
		}
	});

	test('clip recovery keeps healthy ranges and fills an exact missing anchor without saving', async () => {
		document.body.innerHTML = '<article><p>Healthy</p></article><article><p>Use <code>nested()</code></p></article>';
		const paragraphs = document.querySelectorAll('p');
		const set = vi.spyOn(browser.storage.local, 'set');
		const alwaysShow = generalSettings.alwaysShowHighlights;
		try {
			updateHighlights([
				{ id: 'healthy', type: 'text', xpath: getElementXPath(paragraphs[0]), content: 'Healthy', startOffset: 0, endOffset: 7 },
				{ id: 'missing', type: 'text', xpath: '//*[@id="ready"]', content: 'Use <code>nested()</code>', startOffset: 0, endOffset: 12 },
				{ id: 'wrong', type: 'text', xpath: '//*[@id="ready"]', content: 'Not the saved text', startOffset: 0, endOffset: 12 },
			]);
			applyHighlights();
			const original = addedRanges[0];
			expect(addedRanges).toHaveLength(1);
			paragraphs[1].id = 'ready';
			await Promise.resolve();
			expect(addedRanges).toHaveLength(1);
			generalSettings.alwaysShowHighlights = false;
			recoverMissingClipTextHighlights();
			expect(addedRanges).toEqual([original]);
			generalSettings.alwaysShowHighlights = true;
			recoverMissingClipTextHighlights();
			recoverMissingClipTextHighlights();
			expect(addedRanges.map(range => range.toString())).toEqual(['Healthy', 'Use nested()']);
			expect(addedRanges[0]).toBe(original);
			expect(set).not.toHaveBeenCalled();
		} finally {
			generalSettings.alwaysShowHighlights = alwaysShow;
			set.mockRestore();
			updateHighlights([]);
			applyHighlights();
		}
	});
	test('recovers a split quote with a stale XPath when its final fragment arrives', async () => {
		document.body.innerHTML = '<main><article>Earlier</article><article><div id="sentence"><span>Use </span><code></code></div></article></main>';
		const block = document.querySelector('#sentence')!;
		const save = vi.spyOn(browser.storage.local, 'set');
		try {
			updateHighlights([{ id: 'late-quote', type: 'text', xpath: '/missing', content: 'Use value here',
				startOffset: 0, endOffset: 14 }]);
			applyHighlights();
			block.querySelector('code')!.textContent = 'value';
			await Promise.resolve();
			block.append(' here');
			await vi.waitFor(() => expect(addedRanges.map(range => range.toString())).toEqual(['Use value here']));
			expect(block.contains(addedRanges[0].startContainer)).toBe(true);
			expect(save).not.toHaveBeenCalled();
		} finally {
			save.mockRestore();
			updateHighlights([]);
			applyHighlights();
		}
	});

	test('recovers an exact XPath when nested div fragments complete the quote', async () => {
		document.body.innerHTML = '<main><article><div id="selection"><span>One </span></div></article></main>';
		const block = document.querySelector('#selection')!;
		try {
			updateHighlights([{ id: 'incremental', type: 'text', xpath: getElementXPath(block),
				content: 'One <code>nested()</code> phrase', startOffset: 0, endOffset: 19 }]);
			applyHighlights();
			block.insertAdjacentHTML('beforeend', '<div><span><code>nested()</code></span></div>');
			await Promise.resolve();
			expect(addedRanges).toHaveLength(0);
			block.querySelector('div')!.insertAdjacentHTML('beforeend', '<span> phrase</span>');
			await vi.waitFor(() => expect(addedRanges[0]?.toString()).toBe('One nested() phrase'));
		} finally {
			updateHighlights([]);
			applyHighlights();
		}
	});

	test('continues observing when the page replaces its body before text hydration', async () => {
		document.body.innerHTML = '<main><article></article></main>';
		updateHighlights([{ id: 'body-recovery', type: 'text', xpath: '/html[1]/body[1]/main[1]/article[1]/p[1]',
			content: 'One <code>nested()</code> phrase', startOffset: 0, endOffset: 19 }]);
		applyHighlights();
		const oldBody = document.body;
		try {
			const newBody = document.createElement('body');
			newBody.innerHTML = '<main><article></article></main>';
			oldBody.replaceWith(newBody);
			await Promise.resolve();
			expect(addedRanges).toHaveLength(0);
			newBody.querySelector('article')!.innerHTML = '<p>One <span><code>nested()</code></span> phrase</p>';
			await vi.waitFor(() => expect(addedRanges[0]?.toString()).toBe('One nested() phrase'));
		} finally {
			document.body.replaceWith(oldBody);
			updateHighlights([]);
			applyHighlights();
		}
	});
	test('restores a saved selection when its content hydrates late or is remounted, but not after changing URL', async () => {
		const originalUrl = location.href;
		document.body.innerHTML = '<main><div id="message-root"></div></main>';
		const root = document.querySelector('#message-root')!;
		const content = '<article><p>Before <code><span>nested()</span></code> after</p></article>';
		const storage = vi.spyOn(browser.storage.local, 'get').mockResolvedValue({ highlights: {
			[new URL('/', originalUrl).href]: { highlights: [{ id: 'late', type: 'text', xpath: '/nonexistent',
				content: 'Before <code>nested()</code> after', startOffset: 0, endOffset: 21,
				textQuote: { prefix: '', suffix: '' } }] },
		} });
		try {
			history.replaceState(null, '', '/');
			await loadHighlights();
			expect(addedRanges).toHaveLength(0);
			const indexBuild = vi.spyOn(document, 'createTreeWalker');
			try {
				root.innerHTML = '<p>Unrelated streaming text</p>';
				await Promise.resolve();
				expect(indexBuild.mock.calls.some(([, mask]) => mask === NodeFilter.SHOW_TEXT)).toBe(false);
			} finally {
				indexBuild.mockRestore();
			}
			root.innerHTML = content;
			await vi.waitFor(() => expect(addedRanges[0]?.toString()).toBe('Before nested() after'));
			const firstParagraph = root.querySelector('p')!;
			root.innerHTML = content;
			await vi.waitFor(() => expect(root.querySelector('p')!.contains(addedRanges[0]?.startContainer)).toBe(true));
			expect(firstParagraph.isConnected).toBe(false);
			history.replaceState(null, '', '/other');
			root.innerHTML = content;
			await vi.waitFor(() => expect(addedRanges).toHaveLength(0));
		} finally {
			history.replaceState(null, '', originalUrl);
			storage.mockRestore();
			updateHighlights([]);
			applyHighlights();
		}
	});

	test('searches later sibling articles on a live page', () => {
		document.body.innerHTML = '<main><article><p>Different message</p></article>' +
			'<article><p>Use <code><span>nested()</span></code> twice</p></article></main>';
		renderTextHighlight({ id: 'later', xpath: '/nonexistent', startOffset: 0, endOffset: 0,
			content: 'Use <code>nested()</code> twice' });
		expect(addedRanges[0]?.toString()).toBe('Use nested() twice');
	});

	test('uses unique complete context across messages, and leaves ties unpainted', () => {
		document.body.innerHTML = '<main><article><p>Before one: same <code>quote()</code> here. First.</p></article>' +
			'<article><p>Before two: same <code>quote()</code> here. Second.</p></article></main>';
		const second = document.querySelectorAll('article')[1];
		const input = { id: 'duplicate', xpath: '/nonexistent', startOffset: 0, endOffset: 0,
			content: 'same <code>quote()</code> here.' };
		renderTextHighlight({ ...input, textQuote: { prefix: 'Before two: ', suffix: ' Second.' } });
		expect(second.contains(addedRanges[0]?.startContainer)).toBe(true);
		clearTextHighlights();
		renderTextHighlight(input);
		expect(addedRanges).toHaveLength(0);
	});
});

describe('renderTextHighlight', () => {
	test('resolves a highlight by its stored XPath + offsets', () => {
		document.body.innerHTML = '<p>Hello world.</p>';
		const p = document.querySelector('p')!;
		renderTextHighlight({ id: '1', xpath: getElementXPath(p), startOffset: 0, endOffset: 5 });
		expect(addedRanges).toHaveLength(1);
		expect(addedRanges[0].toString()).toBe('Hello');
	});

	// Regression: a highlight made in a different DOM (live vs reader, or a
	// regenerated reader view) has a stale XPath. It must still render by
	// falling back to locating its stored content text.
	test('falls back to content text when the XPath is stale', () => {
		document.body.innerHTML =
			'<article><p>A seismic shift is rocking the healthcare industry. Much like Uber once did.</p></article>';
		renderTextHighlight({
			id: '2',
			xpath: '/html[1]/body[1]/div[7]/p[42]', // does not resolve
			startOffset: 0,
			endOffset: 0,
			content: '<p>A seismic shift is rocking the healthcare industry.</p>',
		});
		expect(addedRanges).toHaveLength(1);
		expect(addedRanges[0].toString()).toBe('A seismic shift is rocking the healthcare industry.');
	});

	test('skips the highlighter UI chrome when searching by content', () => {
		// Same text appears in a reader settings panel; the fallback must match
		// the article copy, not the chrome.
		document.body.innerHTML =
			'<div class="obsidian-reader-settings">Reader settings</div>' +
			'<article><p>Reader settings make the page easier to read.</p></article>';
		renderTextHighlight({
			id: '3',
			xpath: '/nonexistent',
			startOffset: 0,
			endOffset: 0,
			content: '<p>Reader settings make the page easier to read.</p>',
		});
		expect(addedRanges).toHaveLength(1);
		const container = addedRanges[0].startContainer.parentElement;
		expect(container?.closest('article')).not.toBeNull();
	});

	// A highlight spanning an inline element (e.g. a link mid-sentence) is split
	// across multiple text nodes; the content fallback must still span them.
	test('falls back across inline elements within the highlighted text', () => {
		document.body.innerHTML = '<article><p>A <a href="#">seismic</a> shift is here.</p></article>';
		renderTextHighlight({
			id: '5',
			xpath: '/nonexistent',
			startOffset: 0,
			endOffset: 0,
			content: '<p>A seismic shift is here.</p>',
		});
		expect(addedRanges).toHaveLength(1);
		expect(addedRanges[0].toString()).toBe('A seismic shift is here.');
	});

	// A stale XPath can resolve to a *different* element with different text.
	// renderTextHighlight must reject that and re-anchor by content.
	test('rejects an XPath that resolves to the wrong text and falls back', () => {
		document.body.innerHTML =
			'<article><p>Wrong paragraph text.</p><p>Correct sentence to find.</p></article>';
		const wrongP = document.querySelector('p')!;
		renderTextHighlight({
			id: '6',
			xpath: getElementXPath(wrongP), // resolves, but to the wrong paragraph
			startOffset: 0,
			endOffset: 'Wrong paragraph text.'.length,
			content: '<p>Correct sentence to find.</p>',
		});
		expect(addedRanges).toHaveLength(1);
		expect(addedRanges[0].toString()).toBe('Correct sentence to find.');
	});

	// The same prose can be spaced differently across DOMs (raw textContent
	// keeps source newlines/indentation). Matching is whitespace-normalized.
	test('matches across differing whitespace', () => {
		document.body.innerHTML = '<article><p>the quick   brown\n      fox jumps over</p></article>';
		renderTextHighlight({
			id: '7',
			xpath: '/nonexistent',
			startOffset: 0,
			endOffset: 0,
			content: '<p>the quick brown fox jumps over</p>',
		});
		expect(addedRanges).toHaveLength(1);
		expect(addedRanges[0].toString().replace(/\s+/g, ' ').trim()).toBe('the quick brown fox jumps over');
	});

	// When the exact text occurs more than once, stored prefix/suffix context
	// selects the correct occurrence rather than always the first.
	test('uses prefix/suffix context to pick the right duplicate', () => {
		document.body.innerHTML =
			'<article>' +
			'<p>Intro paragraph. The term applies here. More intro text.</p>' +
			'<p>Second paragraph. The term applies here. Closing remarks.</p>' +
			'</article>';
		const secondP = document.querySelectorAll('p')[1];
		renderTextHighlight({
			id: '8',
			xpath: '/nonexistent',
			startOffset: 0,
			endOffset: 0,
			content: '<p>The term applies here.</p>',
			textQuote: { prefix: 'Second paragraph. ', suffix: ' Closing remarks.' },
		});
		expect(addedRanges).toHaveLength(1);
		expect(addedRanges[0].toString()).toBe('The term applies here.');
		// Must anchor inside the *second* paragraph, not the first.
		expect(secondP.contains(addedRanges[0].startContainer)).toBe(true);
	});

	test('renders nothing when neither XPath nor content matches', () => {
		document.body.innerHTML = '<article><p>Unrelated text.</p></article>';
		renderTextHighlight({
			id: '4',
			xpath: '/nonexistent',
			startOffset: 0,
			endOffset: 0,
			content: '<p>This sentence is not on the page.</p>',
		});
		expect(addedRanges).toHaveLength(0);
	});
});
