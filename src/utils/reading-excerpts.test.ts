// @vitest-environment jsdom
import { afterEach, expect, test } from 'vitest';
import * as templateManager from '../managers/template-manager';
import * as highlighter from './highlighter';
import { initializePageContent } from './content-extractor';
import { compileTemplate } from './template-compiler';

const url = 'https://example.com/reading';

function highlight(id: string, content: string, groupId?: string, notes?: string[]): highlighter.TextHighlightData {
	return { type: 'text', content, id, xpath: '', startOffset: 0, endOffset: 0, groupId, notes };
}

async function renderReadingExcerpts(highlights: highlighter.AnyHighlightData[]) {
	const original = templateManager.createDefaultTemplate();
	const [first, reading] = templateManager.withReadingExcerptsTemplate([original]);
	expect(first).toBe(original);
	expect(first.noteContentFormat).toBe('{{content}}');
	expect(reading).toMatchObject({ id: 'builtin-reading-excerpts', name: '阅读摘录与想法', triggers: [] });
	const { currentVariables } = await initializePageContent(
		'<p>Full article</p>', '', {}, url, null, '', highlights,
		'Reading', '', '', '', '', '', '', 0, '', [],
	);
	return compileTemplate(0, reading.noteContentFormat, currentVariables, url);
}

afterEach(() => highlighter.updateHighlights([]));

test('clipping records preserve notes, grouping and the legacy string getter', () => {
	const records = [highlight('1712345000000', '<p>A quote</p>', 'group', ['A thought'])];
	highlighter.updateHighlights(records);
	expect(highlighter.getHighlights()).toEqual(['<p>A quote</p>']);
	expect(highlighter.getHighlightRecords()).toEqual(records);
});

test('reading template pairs grouped quotes with their thoughts and retains quotes without notes', async () => {
	const markdown = await renderReadingExcerpts([
		highlight('1712345000000', '<p>First excerpt</p>', 'group', ['First thought\nSecond line', 'Another thought']),
		highlight('1712345000001', '<p>Continuation</p>', 'group'),
		highlight('1712345000002', '<p>Unannotated excerpt</p>'),
	]);
	expect(markdown.trim()).toBe([
		`来源：<${url}>`, '',
		'> First excerpt', '> ', '> Continuation', '',
		'想法：', '', 'First thought', 'Second line', '', 'Another thought', '',
		'> Unannotated excerpt',
	].join('\n'));
});

test('reading template keeps the source without fabricating a quote or thought when empty', async () => {
	expect((await renderReadingExcerpts([])).trim()).toBe(`来源：<${url}>`);
});
