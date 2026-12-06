import {
	handleTextSelection,
	highlightElement,
	AnyHighlightData,
	BLOCK_HIGHLIGHT_TAGS,
	highlights,
	isApplyingHighlights,
	sortHighlights,
	applyHighlights,
	saveHighlights,
	updateHighlights,
	updateHighlighterMenu,
	getHighlightNotes,
	saveHighlightNotes,
	isHighlightPaintCurrent,
	repositionHighlights,
} from './highlighter';
import { throttle } from './throttle';
import { getElementByXPath, isDarkColor, setElementHTML } from './dom-utils';
import { getMessage } from './i18n';
import { debugLog } from './debug';

let touchStartX: number = 0;
let touchStartY: number = 0;
let isTouchMoved: boolean = false;

const IGNORED_BOUNDARY_SELECTOR =
	'.obsidian-highlighter-menu, .obsidian-reader-settings, .transcript-segment > strong, .obsidian-highlight-actions, .obsidian-selection-action';

// --- Custom Highlight API (for type: 'text' highlights) ---
//
// Text highlights render via CSS.highlights instead of absolutely-positioned
// overlay divs. No DOM mutation, no position math on scroll/resize — the
// browser lays out decorations against the live text. Element/complex
// highlights still use overlays (they cover non-text regions).
//
// Requires CSS Custom Highlight API: Chrome 105+, Safari 17.2+, Firefox 140+.
// If unavailable the renderer silently no-ops.

const USER_HIGHLIGHT_NAME = 'obsidian-highlight';
const ANNOTATED_HIGHLIGHT_NAME = 'obsidian-annotated-highlight';
// Priority below transcript-playback (default 0) so audio playback highlights
// paint on top inside transcripts.
const USER_HIGHLIGHT_PRIORITY = -1;

interface CSSHighlightsRegistry {
	set(name: string, value: unknown): void;
	get(name: string): HighlightInstance | undefined;
	delete(name: string): void;
}
interface HighlightInstance {
	add(range: Range): void;
	has(range: Range): boolean;
	delete(range: Range): boolean;
	clear(): void;
	priority: number;
}

const userHighlights = new Map<string, HighlightInstance>();
// Map of highlight id → list of Ranges. One stored highlight may produce
// multiple ranges in edge cases (future-proofing); today it's always one.
const textHighlightRanges = new Map<string, Range[]>();
const rangeEndpoints = new WeakMap<Range, [Node, Node]>();
let textPaintAttempted = false;

function getHighlightRegistry(): CSSHighlightsRegistry | null {
	const registry = (globalThis.CSS as unknown as { highlights?: CSSHighlightsRegistry } | undefined)?.highlights;
	return registry ?? null;
}

let highlightApiWarned = false;
function ensureUserHighlight(name: string): HighlightInstance | null {
	const registry = getHighlightRegistry();
	const existing = userHighlights.get(name);
	if (registry && existing) {
		// The page shares this registry and may clear or replace our named entry.
		// Re-register our own object only when an existing render is requested.
		if (registry.get(name) !== existing) registry.set(name, existing);
		return existing;
	}
	const HighlightCtor = (window as unknown as { Highlight?: new () => HighlightInstance }).Highlight;
	if (!registry || !HighlightCtor) {
		if (!highlightApiWarned) {
			debugLog('Clipper', 'CSS Custom Highlight API not available — text highlights will not render. Requires Chrome 105+, Safari 17.2+, or Firefox 140+.');
			highlightApiWarned = true;
		}
		return null;
	}
	const highlight = new HighlightCtor();
	highlight.priority = USER_HIGHLIGHT_PRIORITY;
	registry.set(name, highlight);
	userHighlights.set(name, highlight);
	return highlight;
}

// Locate the text node containing a given character offset within an element.
// Offsets are natural character positions in the element's concatenated text.
// Returns null only if the element has no text descendants; otherwise clamps
// to the last text node's end when the offset overruns.
function findTextNodeAtOffset(element: Element, offset: number): { node: Node, offset: number } | null {
	// Skip the root — TreeWalker.currentNode starts there and the loop would
	// otherwise treat the whole element as a single text node (see the
	// mirror-image comment on getTextOffset in highlighter.ts).
	const treeWalker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
	let currentOffset = 0;
	let lastTextNode: Node | null = null;
	let node: Node | null = treeWalker.nextNode();
	while (node) {
		const nodeLength = node.textContent?.length || 0;
		if (currentOffset + nodeLength >= offset) {
			return { node, offset: Math.max(0, offset - currentOffset) };
		}
		lastTextNode = node;
		currentOffset += nodeLength;
		node = treeWalker.nextNode();
	}
	if (lastTextNode) {
		return { node: lastTextNode, offset: lastTextNode.textContent?.length ?? 0 };
	}
	return null;
}

interface TextQuoteAnchor {
	prefix?: string;
	suffix?: string;
}

type RenderableTextHighlight = {
	id: string;
	xpath: string;
	startOffset: number;
	endOffset: number;
	content?: string;
	textQuote?: TextQuoteAnchor;
};

export function renderTextHighlight(highlight: RenderableTextHighlight, hasNotes = false): void {
	const hl = ensureUserHighlight(hasNotes ? ANNOTATED_HIGHLIGHT_NAME : USER_HIGHLIGHT_NAME);
	if (!hl) return;

	const range = locateTextHighlight(highlight, getNormalizedTextIndex);
	if (range) trackTextHighlight(highlight.id, hl, range);
}

function trackTextHighlight(id: string, hl: HighlightInstance, range: Range): void {
	hl.add(range);
	rangeEndpoints.set(range, [range.startContainer, range.endContainer]);
	const existing = textHighlightRanges.get(id);
	if (existing) existing.push(range);
	else textHighlightRanges.set(id, [range]);
}

function buildTextRangeFromXPath(highlight: RenderableTextHighlight, expected = highlightExactText(highlight), logError = true,
	container = getElementByXPath(highlight.xpath)): Range | null {
	if (!container) return null;
	const start = findTextNodeAtOffset(container, highlight.startOffset);
	const end = findTextNodeAtOffset(container, highlight.endOffset);
	if (!start || !end) return null;
	try {
		const range = document.createRange();
		range.setStart(start.node, start.offset);
		range.setEnd(end.node, end.offset);
		if (range.collapsed) return null;
		// Guard against a stale XPath that resolves to a *different* element in
		// the current DOM: if the resolved text doesn't match the stored
		// content, reject it so the quote fallback can re-anchor by text.
		if (expected && normalizeText(range.toString()) !== expected) return null;
		return range;
	} catch (e) {
		if (logError) console.warn('Failed to build Range from XPath for text highlight', highlight.xpath, e);
		return null;
	}
}

// A verified XPath can identify a duplicate. Without one, only accept a
// unique quote or a single match with complete saved context.
function locateTextHighlight(highlight: RenderableTextHighlight, getIndex: () => NormalizedTextIndex): Range | null {
	const exact = highlightExactText(highlight);
	const xpathRange = highlight.xpath ? buildTextRangeFromXPath(highlight, exact) : null;
	if (!exact || xpathRange) return xpathRange;

	const index = getIndex();
	const match = matchTextQuote(index, exact, collapseWhitespace(highlight.textQuote?.prefix ?? ''),
		collapseWhitespace(highlight.textQuote?.suffix ?? ''));
	if (match.bestStart < 0 || match.ambiguous) return null;
	return createQuoteRange(index, match.bestStart, exact.length);
}

function freshTextIndex() {
	let index: NormalizedTextIndex | undefined;
	return () => index ??= buildNormalizedTextIndex(getTextSearchRoot());
}

function createQuoteRange(index: NormalizedTextIndex, bestStart: number, length: number, logError = true): Range | null {
	const start = domPositionForNormalizedOffset(index, bestStart);
	const end = domPositionForNormalizedOffset(index, bestStart + length - 1);
	if (!start || !end) return null;
	try {
		const range = document.createRange();
		range.setStart(start.node, start.offset);
		range.setEnd(end.node, end.offset + 1); // end is the last matched char; range ends after it
		return range.collapsed ? null : range;
	} catch (e) {
		if (logError) console.warn('Failed to build Range from text quote', e);
		return null;
	}
}

function matchTextQuote(index: NormalizedTextIndex, exact: string, prefix: string, suffix: string) {
	let bestStart = -1;
	let bestScore = -1;
	let bestTies = 0;
	let occurrences = 0;
	for (let from = 0; from <= index.text.length;) {
		const start = index.text.indexOf(exact, from);
		if (start === -1) break;
		occurrences++;
		const before = index.text.slice(Math.max(0, start - prefix.length), start);
		const after = index.text.slice(start + exact.length, start + exact.length + suffix.length);
		const score = commonSuffixLength(before, prefix) + commonPrefixLength(after, suffix);
		if (score > bestScore) {
			bestScore = score;
			bestStart = start;
			bestTies = 1;
		} else if (score === bestScore) {
			bestTies++;
		}
		from = start + 1;
	}
	// A repeated quote is reliably identified only by a unique full context match.
	const ambiguous = occurrences > 1 && (bestTies !== 1 || bestScore !== prefix.length + suffix.length);
	return { bestStart, ambiguous };
}

// The highlighted text, derived from content (which is HTML). Cached by content
// — it's immutable, so this never goes stale — to avoid re-parsing on every
// render: applyHighlights re-runs on each resize/scroll reposition.
const exactTextCache = new Map<string, string>();
function highlightExactText(highlight: { content?: string }): string {
	if (!highlight.content) return '';
	let exact = exactTextCache.get(highlight.content);
	if (exact === undefined) {
		exact = normalizeText(htmlToText(highlight.content));
		exactTextCache.set(highlight.content, exact);
	}
	return exact;
}

// Prefer the article body so the fallback search ignores nav/chrome/furniture.
const MESSAGE_SCOPE = 'main, [role="main"]';

function getTextSearchRoot(): Element {
	const readerArticle = document.querySelector('.obsidian-reader-content article');
	if (readerArticle) return readerArticle;
	const main = document.querySelector(MESSAGE_SCOPE);
	if (main && main.querySelectorAll('article').length > 1) return main;
	return document.querySelector('article') ?? document.body;
}

function htmlToText(html: string): string {
	const doc = new DOMParser().parseFromString(html, 'text/html');
	return (doc.body.textContent || '').trim();
}

function normalizeText(text: string): string {
	return collapseWhitespace(text).trim();
}

function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, ' ');
}

function commonPrefixLength(a: string, b: string): number {
	const max = Math.min(a.length, b.length);
	let i = 0;
	while (i < max && a[i] === b[i]) i++;
	return i;
}

function commonSuffixLength(a: string, b: string): number {
	const max = Math.min(a.length, b.length);
	let i = 0;
	while (i < max && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
	return i;
}

// A whitespace-normalized view of the search root's text, plus per-text-node
// segments so a normalized offset can be mapped back to a live (node, offset).
// Node-granular (not per-character) to keep memory small; the raw offset within
// the matched node is recomputed on demand. Built lazily and cached for the
// duration of one render pass (cleared by clearTextHighlights).
interface TextNodeSegment {
	node: Text;
	normStart: number;
	normEnd: number;
	prevWasSpace: boolean;
}
interface NormalizedTextIndex {
	text: string;
	segments: TextNodeSegment[];
}

let normalizedTextIndexCache: NormalizedTextIndex | null = null;
let normalizedTextIndexRoot: Element | null = null;

function getNormalizedTextIndex(): NormalizedTextIndex {
	const root = getTextSearchRoot();
	if (normalizedTextIndexCache && normalizedTextIndexRoot === root && root.isConnected) {
		return normalizedTextIndexCache;
	}
	normalizedTextIndexRoot = root;
	normalizedTextIndexCache = buildNormalizedTextIndex(root);
	return normalizedTextIndexCache;
}

function buildNormalizedTextIndex(root: Element): NormalizedTextIndex {
	const segments: TextNodeSegment[] = [];
	const multiArticle = root.matches(MESSAGE_SCOPE);
	let previousArticle: Element | null = null;
	let text = '';
	let prevWasSpace = true; // treat the start as preceded by space so leading whitespace collapses away
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
		acceptNode: (node) =>
			node.parentElement?.closest('script, style, noscript, ' + IGNORED_BOUNDARY_SELECTOR)
				? NodeFilter.FILTER_REJECT
				: NodeFilter.FILTER_ACCEPT,
	});
	let node: Node | null;
	while ((node = walker.nextNode())) {
		if (multiArticle) {
			const article = node.parentElement?.closest('article');
			if (!article || !root.contains(article)) continue;
			if (article !== previousArticle) {
				// Quotes never cross message boundaries.
				if (previousArticle) text += '\u0000';
				previousArticle = article;
				prevWasSpace = true;
			}
		}
		const normStart = text.length;
		const segPrevWasSpace = prevWasSpace;
		const raw = node.textContent || '';
		for (let i = 0; i < raw.length; i++) {
			if (/\s/.test(raw[i])) {
				if (!prevWasSpace) { text += ' '; prevWasSpace = true; }
			} else {
				text += raw[i];
				prevWasSpace = false;
			}
		}
		segments.push({ node: node as Text, normStart, normEnd: text.length, prevWasSpace: segPrevWasSpace });
	}
	return { text, segments };
}

// Segments are contiguous and sorted by normStart, so binary-search for the one
// whose [normStart, normEnd) range owns the offset. Empty segments (no emitted
// chars) are skipped naturally since offset >= normEnd moves the search right.
function findSegmentForOffset(segments: TextNodeSegment[], offset: number): TextNodeSegment | null {
	let lo = 0;
	let hi = segments.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const seg = segments[mid];
		if (offset < seg.normStart) hi = mid - 1;
		else if (offset >= seg.normEnd) lo = mid + 1;
		else return seg;
	}
	return null;
}

// Map an offset in the normalized text back to a live (node, raw offset) by
// finding the owning text-node segment and replaying its whitespace collapse.
function domPositionForNormalizedOffset(index: NormalizedTextIndex, offset: number): { node: Text; offset: number } | null {
	const seg = findSegmentForOffset(index.segments, offset);
	if (!seg) return null;
	const target = offset - seg.normStart;
	const raw = seg.node.textContent || '';
	let emitted = 0;
	let prevWasSpace = seg.prevWasSpace;
	for (let i = 0; i < raw.length; i++) {
		const isSpace = /\s/.test(raw[i]);
		if (isSpace) {
			if (!prevWasSpace) {
				if (emitted === target) return { node: seg.node, offset: i };
				emitted++;
				prevWasSpace = true;
			}
		} else {
			if (emitted === target) return { node: seg.node, offset: i };
			emitted++;
			prevWasSpace = false;
		}
	}
	return null;
}

export function clearTextHighlights(): void {
	for (const highlight of userHighlights.values()) highlight.clear();
	textHighlightRanges.clear();
	textPaintAttempted = false;
	normalizedTextIndexCache = null;
	normalizedTextIndexRoot = null;
}

function findOverlayAtPoint(x: number, y: number): HTMLElement | null {
	const overlays = document.querySelectorAll<HTMLElement>('.obsidian-highlight-overlay');
	for (let i = 0; i < overlays.length; i++) {
		const el = overlays[i];
		const r = el.getBoundingClientRect();
		if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return el;
	}
	return null;
}

// TODO: O(N × rects) per call. For pages with 50+ highlights, consider
// spatial indexing (e.g., a grid or interval tree) to reduce hit-test cost.
function findTextHighlightAtPoint(x: number, y: number): string | null {
	// Expand rects vertically to cover inter-line gaps (line-height spacing
	// between adjacent line rects). Without this, clicking between lines
	// of the same highlight wouldn't register.
	// NOTE: 4px padding could merge hover zones of highlights <8px apart
	// vertically. Unlikely in practice (line-height is usually 20px+).
	const PAD = 4;
	for (const [id, ranges] of textHighlightRanges) {
		for (const range of ranges) {
			const rects = range.getClientRects();
			for (let i = 0; i < rects.length; i++) {
				const rect = rects[i];
				if (x >= rect.left && x <= rect.right && y >= rect.top - PAD && y <= rect.bottom + PAD) {
					return id;
				}
			}
		}
	}
	return null;
}

// --- Floating remove button ---
//
// Shown on click/tap on any highlight, or on Alt+hover (desktop shortcut).
// Positioned center-top above the highlight's bounding box.

let highlightActions: HTMLElement | null = null;
let currentDeleteTargetId: string | null = null;
let deleteButtonShownViaAlt = false;

function actionButton(className: string, message: string): HTMLButtonElement {
	const button = document.createElement('button');
	button.type = 'button';
	button.className = className;
	button.textContent = getMessage(message);
	return button;
}

function positionNoteEditor(actions: HTMLElement, rect: DOMRect, left: number, top: number): void {
	const margin = 4;
	const x = Math.max(margin, Math.min(left, window.innerWidth - rect.width - margin));
	const y = Math.max(margin, Math.min(top, window.innerHeight - rect.height - margin));
	// Apply viewport deltas to the existing document-relative position.
	actions.style.left = `${parseFloat(actions.style.left) + x - rect.left}px`;
	actions.style.top = `${parseFloat(actions.style.top) + y - rect.top}px`;
}

function createNoteDragHandle(actions: HTMLElement, editor: HTMLElement): HTMLElement {
	const handle = document.createElement('header');
	handle.className = 'obsidian-highlight-note-drag-handle';
	handle.textContent = getMessage('highlightNote');
	let drag: { pointerId: number; offsetX: number; offsetY: number } | undefined;
	handle.addEventListener('pointerdown', event => {
		if (drag || !event.isPrimary || event.button !== 0) return;
		const rect = editor.getBoundingClientRect();
		handle.setPointerCapture(event.pointerId);
		drag = { pointerId: event.pointerId, offsetX: event.clientX - rect.left, offsetY: event.clientY - rect.top };
		// Do not start a page selection or emit compatibility mouse events.
		event.preventDefault();
	});
	handle.addEventListener('pointermove', event => {
		if (!drag || event.pointerId !== drag.pointerId) return;
		positionNoteEditor(actions, editor.getBoundingClientRect(), event.clientX - drag.offsetX, event.clientY - drag.offsetY);
	});
	const endDrag = (event: PointerEvent) => {
		if (event.pointerId === drag?.pointerId) drag = undefined;
	};
	handle.addEventListener('pointerup', endDrag);
	handle.addEventListener('pointercancel', endDrag);
	handle.addEventListener('lostpointercapture', endDrag);
	return handle;
}

function openNoteEditor(actions: HTMLElement, id: string): void {
	const editor = document.createElement('form');
	editor.className = 'obsidian-highlight-note-editor';
	editor.appendChild(createNoteDragHandle(actions, editor));
	const notes = getHighlightNotes(id);
	const fields = (notes.length ? notes : ['']).map((note, index) => {
		const field = document.createElement('textarea');
		field.setAttribute('aria-label', `${getMessage('highlightNote')} ${index + 1}`);
		field.value = note;
		editor.appendChild(field);
		return field;
	});
	const save = actionButton('obsidian-highlight-note-save', 'save');
	save.type = 'submit';
	const cancel = actionButton('obsidian-highlight-note-cancel', 'cancel');
	cancel.addEventListener('click', hideHighlightDeleteButton);
	const footer = document.createElement('div');
	footer.append(save, cancel);
	editor.appendChild(footer);
	editor.addEventListener('submit', event => {
		event.preventDefault();
		event.stopPropagation();
		saveHighlightNotes(id, fields.map(field => field.value));
		hideHighlightDeleteButton();
	});
	editor.addEventListener('keydown', event => {
		// Keep Escape and text undo local, even while highlighter mode is active.
		event.stopPropagation();
		if (event.key === 'Escape') hideHighlightDeleteButton();
	});
	actions.appendChild(editor);
	actions.classList.add('is-editing');
	const rect = editor.getBoundingClientRect();
	positionNoteEditor(actions, rect, rect.left, rect.top);
	fields[0].focus({ preventScroll: true });
}

function ensureHighlightActions(): HTMLElement {
	if (highlightActions?.isConnected) return highlightActions;
	const actions = document.createElement('div');
	actions.className = 'obsidian-highlight-actions';
	actions.id = 'obsidian-highlight-actions';
	actions.hidden = true;
	const edit = actionButton('obsidian-highlight-note-edit', 'addHighlightNote');
	edit.addEventListener('click', () => {
		if (currentDeleteTargetId) openNoteEditor(actions, currentDeleteTargetId);
	});
	const btn = document.createElement('button');
	btn.type = 'button';
	btn.className = 'obsidian-highlight-delete';
	btn.setAttribute('aria-label', getMessage('remove'));
	setElementHTML(btn, `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg><span>${getMessage('remove')}</span>`);
	btn.addEventListener('mousedown', e => e.stopPropagation());
	btn.addEventListener('click', (e) => {
		e.stopPropagation();
		e.preventDefault();
		if (currentDeleteTargetId) {
			void deleteHighlightById(currentDeleteTargetId);
		}
	});
	actions.append(edit, btn);
	document.body.appendChild(actions);
	highlightActions = actions;
	return actions;
}

function showHighlightDeleteButtonForText(id: string): void {
	const ranges = textHighlightRanges.get(id);
	if (!ranges || ranges.length === 0) return;
	const rects = ranges[0].getClientRects();
	if (rects.length === 0) return;
	// Compute bounding box across all line rects for center-top positioning.
	let left = Infinity, right = -Infinity, top = Infinity;
	for (let i = 0; i < rects.length; i++) {
		if (rects[i].left < left) left = rects[i].left;
		if (rects[i].right > right) right = rects[i].right;
		if (rects[i].top < top) top = rects[i].top;
	}
	positionDeleteButton(id, (left + right) / 2, top);
}

function showHighlightDeleteButtonForOverlay(overlay: HTMLElement): void {
	const id = overlay.dataset.highlightId;
	if (!id) return;
	const rect = overlay.getBoundingClientRect();
	positionDeleteButton(id, (rect.left + rect.right) / 2, rect.top);
}

function positionDeleteButton(id: string, centerX: number, top: number): void {
	const actions = ensureHighlightActions();
	currentDeleteTargetId = id;
	const edit = actions.querySelector<HTMLButtonElement>('.obsidian-highlight-note-edit')!;
	edit.textContent = getMessage(getHighlightNotes(id).length ? 'editHighlightNote' : 'addHighlightNote');
	actions.hidden = false;
	const width = actions.offsetWidth || 160;
	const left = Math.max(4, Math.min(centerX - width / 2, window.innerWidth - width - 4));
	actions.style.left = `${left + window.scrollX}px`;
	actions.style.top = `${Math.max(4, top - 28) + window.scrollY}px`;
}

export function hideHighlightDeleteButton(): void {
	if (highlightActions) {
		highlightActions.hidden = true;
		highlightActions.classList.remove('is-editing');
		highlightActions.querySelector('.obsidian-highlight-note-editor')?.remove();
	}
	currentDeleteTargetId = null;
}

async function deleteHighlightById(id: string): Promise<void> {
	const target = highlights.find((h: AnyHighlightData) => h.id === id);
	if (!target) return;
	// If the highlight is part of a group (multi-block selection), remove the
	// whole group so the user's single selection acts as one logical delete.
	const next = target.groupId
		? highlights.filter((h: AnyHighlightData) => h.groupId !== target.groupId)
		: highlights.filter((h: AnyHighlightData) => h.id !== id);
	if (next.length === highlights.length) return;
	updateHighlights(next);
	hideHighlightDeleteButton();
	sortHighlights();
	applyHighlights();
	saveHighlights();
	updateHighlighterMenu();
}

// Nearest ancestor that's a block-whitelist element (figure, picture, img,
// table, pre), or null. Used for one-click block highlighting. FIGURE wraps
// PICTURE/IMG semantically, so it's preferred when both exist in the chain.
function findBlockToHighlight(target: Element | null): Element | null {
	if (!target || target.closest(IGNORED_BOUNDARY_SELECTOR)) return null;
	return target.closest('figure') as Element | null
		?? target.closest('table') as Element | null
		?? target.closest('pre') as Element | null
		?? target.closest('picture') as Element | null
		?? target.closest('img') as Element | null;
}

// Show/hide the remove button on click/tap rather than hover, so it works
// on mobile (no hover). Clicking highlighted text shows the button;
// clicking elsewhere (or a different highlight) hides/repositions it.
let lastHighlightCreatedAt = 0;
export function markHighlightJustCreated(): void {
	lastHighlightCreatedAt = Date.now();
}

function handleHighlightClick(event: MouseEvent) {
	const target = event.target as Element | null;

	// Clicking the remove button, selection button, or a link — let native behavior run.
	if (target?.closest('.obsidian-highlight-actions, .obsidian-selection-action')) return;
	if (target?.closest('a[href]')) {
		hideHighlightDeleteButton();
		return;
	}

	// Don't show the remove button immediately after creating a highlight —
	// the click that ends a drag-selection shouldn't also surface "Remove".
	if (Date.now() - lastHighlightCreatedAt < 300) return;

	const { clientX, clientY } = event;
	hideHighlightDeleteButton();
	deleteButtonShownViaAlt = false;

	// Text highlight: hit-test stored Ranges.
	const textId = findTextHighlightAtPoint(clientX, clientY);
	if (textId) {
		showHighlightDeleteButtonForText(textId);
		return;
	}

	// Element highlight overlay.
	const overlay = findOverlayAtPoint(clientX, clientY);
	if (overlay) {
		showHighlightDeleteButtonForOverlay(overlay);
		return;
	}

	hideHighlightDeleteButton();
}

// Handle mouse up — create highlight from selection, or from block click.
// Fires only while highlighter is active (attached via toggleHighlighterMenu).
export function handleMouseUp(event: MouseEvent | TouchEvent) {
	let target: Element;
	if (event instanceof MouseEvent) {
		target = event.target as Element;
	} else {
		if (isTouchMoved) {
			isTouchMoved = false;
			return;
		}
		const touch = event.changedTouches[0];
		target = document.elementFromPoint(touch.clientX, touch.clientY) as Element;
	}

	if (target?.closest('.obsidian-highlighter-menu, .obsidian-highlight-actions, .obsidian-selection-action')) return;

	const selection = window.getSelection();
	if (selection && !selection.isCollapsed) {
		// When the user drags past the left/right edge of the content area,
		// browsers extend the selection vertically (up for left, down for
		// right), often selecting the entire article. Detect this by checking
		// whether mouseup landed outside the text column — if so, discard.
		// NOTE: only works in reader mode (.obsidian-reader-content). On live
		// pages the content container isn't known, so this guard is a no-op.
		if (event instanceof MouseEvent) {
			const readerContent = document.querySelector('.obsidian-reader-content');
			if (readerContent) {
				const bounds = readerContent.getBoundingClientRect();
				if (event.clientX < bounds.left || event.clientX > bounds.right) {
					selection.removeAllRanges();
					return;
				}
			}
		}
		handleTextSelection(selection);
		return;
	}

	// Block-level one-click highlight (figure, img, table, pre, picture).
	const block = findBlockToHighlight(target);
	if (block) highlightElement(block);
}

// Add touch start handler
export function handleTouchStart(event: TouchEvent) {
	const touch = event.touches[0];
	touchStartX = touch.clientX;
	touchStartY = touch.clientY;
	isTouchMoved = false;
}

export function handleTouchMove(event: TouchEvent) {
	const touch = event.touches[0];
	const moveThreshold = 10;
	if (Math.abs(touch.clientX - touchStartX) > moveThreshold ||
		Math.abs(touch.clientY - touchStartY) > moveThreshold) {
		isTouchMoved = true;
	}
}

// Render one highlight. Text highlights go through the CSS Custom Highlight
// API; element highlights (figure, img, table, pre, picture) get one overlay
// div positioned over the target element.
export function planHighlightOverlayRects(target: Element | null, highlight: AnyHighlightData) {
	const hasNotes = getHighlightNotes(highlight.id).some(note => note.trim());
	if (highlight.type === 'text') {
		// Text highlights re-anchor themselves (XPath, then content fallback),
		// so they don't need a resolved target element.
		textPaintAttempted = true;
		renderTextHighlight(highlight, hasNotes);
		return;
	}
	// Element highlights position an overlay over the target, so a stale XPath
	// (null target) means there's nothing to draw.
	if (!target) return;
	const rect = target.getBoundingClientRect();
	const overlay = document.createElement('div');
	overlay.className = 'obsidian-highlight-overlay';
	overlay.dataset.highlightId = highlight.id;
	overlay.style.position = 'absolute';
	overlay.style.left = `${rect.left + window.scrollX - 2}px`;
	overlay.style.top = `${rect.top + window.scrollY - 2}px`;
	overlay.style.width = `${rect.width + 4}px`;
	overlay.style.height = `${rect.height + 4}px`;
	if (hasNotes) overlay.classList.add('obsidian-highlight-overlay-annotated');
	const atPoint = document.elementFromPoint(rect.left, rect.top);
	if (atPoint && isDarkColor(getEffectiveBackgroundColor(atPoint as HTMLElement))) {
		overlay.classList.add('obsidian-highlight-overlay-dark');
	}
	document.body.appendChild(overlay);
}

function getEffectiveBackgroundColor(element: HTMLElement): string {
	let current: HTMLElement | null = element;
	while (current) {
		const bg = window.getComputedStyle(current).backgroundColor;
		if (bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') return bg;
		current = current.parentElement;
	}
	return 'rgb(255, 255, 255)';
}

// Reposition element overlays after layout changes. Text highlights paint
// against the live text via CSS.highlights and reposition natively.
function updateHighlightOverlayPositions() {
	highlights.forEach((highlight) => {
		if (highlight.type === 'text') return;
		const target = getElementByXPath(highlight.xpath);
		if (!target) return;
		document.querySelectorAll(`.obsidian-highlight-overlay[data-highlight-id="${highlight.id}"]`)
			.forEach(el => el.remove());
		planHighlightOverlayRects(target, highlight);
	});
}

const throttledUpdateHighlights = throttle(() => {
	if (!isApplyingHighlights && isHighlightPaintCurrent()) updateHighlightOverlayPositions();
}, 100);

window.addEventListener('resize', () => { throttledUpdateHighlights(); hideHighlightDeleteButton(); });
window.addEventListener('scroll', throttledUpdateHighlights);

function isHighlightUi(node: Node): boolean {
	const element = node instanceof Element ? node : node.parentElement;
	return !!element?.closest(`${IGNORED_BOUNDARY_SELECTOR}, .obsidian-highlight-overlay, script, style, noscript`);
}

function needsTextRange(record: AnyHighlightData): boolean {
	if (record.type !== 'text') return false;
	const ranges = textHighlightRanges.get(record.id);
	return !ranges?.some(range => {
		const endpoints = rangeEndpoints.get(range);
		return !range.collapsed && range.startContainer === endpoints?.[0] && range.endContainer === endpoints[1];
	});
}

// Preserve healthy ranges and their click targets.
export function recoverMissingTextHighlights(): void {
	if (!isHighlightPaintCurrent()) return;
	const getIndex = freshTextIndex();
	for (const record of highlights) {
		if (record.type !== 'text' || !needsTextRange(record)) continue;
		const range = locateTextHighlight(record, getIndex);
		if (!range) continue;
		const hasNotes = getHighlightNotes(record.id).some(note => note.trim());
		const group = ensureUserHighlight(hasNotes ? ANNOTATED_HIGHLIGHT_NAME : USER_HIGHLIGHT_NAME);
		if (!group) continue;
		for (const stale of textHighlightRanges.get(record.id) ?? []) group.delete(stale);
		textHighlightRanges.delete(record.id);
		trackTextHighlight(record.id, group, range);
	}
}

let pendingTextRecovery: number | undefined;
function recoverTextHighlights(mutations: MutationRecord[]): void {
	if (!textPaintAttempted || pendingTextRecovery !== undefined || !highlights.some(needsTextRange)) return;
	if (!mutations.some(mutation => mutation.type !== 'attributes')) return;
	// A quote can span sibling nodes inserted in separate render passes.
	// Batch changes and search the assembled text, once for all missing rows.
	pendingTextRecovery = window.setTimeout(() => {
		pendingTextRecovery = undefined;
		if (textPaintAttempted) recoverMissingTextHighlights();
	}, 200);
}

// Mutation observer re-positions element overlays when the page reflows.
// Lazily connected — observing document.body on every page the extension
// runs on (before any highlights exist) is wasted work, especially on busy
// SPAs. syncHoverListener connects/disconnects based on need.
const observer = new MutationObserver((mutations) => {
	if (isApplyingHighlights || !document.body) return;
	if (observedBody !== document.body) syncHoverListener();
	if (!isHighlightPaintCurrent()) {
		if (textPaintAttempted || document.querySelector('.obsidian-highlight-overlay')) removeExistingHighlights();
		return;
	}
	const pageMutations = mutations.filter(mutation => {
		if (isHighlightUi(mutation.target)) return false;
		if (mutation.type !== 'childList') return true;
		return [...Array.from(mutation.addedNodes), ...Array.from(mutation.removedNodes)].some(node => !isHighlightUi(node));
	});
	if (!pageMutations.length) return;
	recoverTextHighlights(pageMutations);
	if (pageMutations.some(mutation => mutation.type !== 'characterData')) throttledUpdateHighlights();
});

// cursor:pointer on highlight hover + Alt+hover to surface the Remove
// button. Gated by rAF to avoid redundant hit-tests within the same frame.
let hoverRafPending = false;
let lastCursor = '';
function handleHighlightHover(event: MouseEvent) {
	if (hoverRafPending) return;
	// Capture values synchronously — the event object is reused.
	const { clientX, clientY, altKey } = event;
	const target = event.target as Element | null;
	hoverRafPending = true;
	requestAnimationFrame(() => {
		hoverRafPending = false;
		const textId = findTextHighlightAtPoint(clientX, clientY);
		const overlay = !textId ? findOverlayAtPoint(clientX, clientY) : null;
		const onHighlight = !!textId || !!overlay;
		const cursor = onHighlight ? 'pointer' : '';
		if (cursor !== lastCursor) { document.body.style.cursor = cursor; lastCursor = cursor; }

		const onButton = !!target?.closest('.obsidian-highlight-delete');

		if (altKey && (onHighlight || onButton)) {
			if (textId) showHighlightDeleteButtonForText(textId);
			else if (overlay) showHighlightDeleteButtonForOverlay(overlay);
			deleteButtonShownViaAlt = true;
		} else if (deleteButtonShownViaAlt) {
			hideHighlightDeleteButton();
			deleteButtonShownViaAlt = false;
		}
	});
}

// Click + mousemove + mutation observer attached lazily — only when
// highlights exist on this page OR highlighter is active.
let listenersAttached = false;
let observedBody: HTMLElement | null = null;
export function syncHoverListener(): void {
	const isActive = document.body.classList.contains('obsidian-highlighter-active');
	const needed = highlights.length > 0 || isActive;
	if (needed && !listenersAttached) {
		// Capture phase so the click fires before disableLinkClicks()'s
		// stopPropagation on <a> elements — otherwise clicking highlighted
		// text inside or near a link never reaches a bubbling handler.
		document.addEventListener('click', handleHighlightClick, true);
		document.addEventListener('mousemove', handleHighlightHover);
		listenersAttached = true;
	} else if (!needed && listenersAttached) {
		document.removeEventListener('click', handleHighlightClick, true);
		document.removeEventListener('mousemove', handleHighlightHover);
		document.body.style.cursor = '';
		listenersAttached = false;
		hideHighlightDeleteButton();
	}
	if (needed && observedBody !== document.body) {
		observer.disconnect();
		// Observe only direct children of html so a replaced body is rebound.
		observer.observe(document.documentElement, { childList: true });
		observer.observe(document.body, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: ['style', 'class'],
			characterData: true,
		});
		observedBody = document.body;
	} else if (!needed && observedBody) {
		observer.disconnect();
		observedBody = null;
	}
}

// Remove all existing highlight overlays from the page
export function removeExistingHighlights() {
	document.querySelectorAll('.obsidian-highlight-overlay').forEach(el => el.remove());
	clearTextHighlights();
	hideHighlightDeleteButton();
}