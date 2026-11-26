import { expect, test } from 'vitest';
const { listTargets, todayTarget, insertAt, activeWeek, newNotePath } = require('../../companion/destination/targets.cjs');
const week = [
  '---', 'status: active', '---', '### 11.25 周三', '> [!abstract]- 临时记录', '> 昨日',
  '### 11.26 周四｜按前置续办', '#### 偏差与调整', '> [!abstract]- 临时记录', '> 原记录',
  '', '#### 下一步', '保留', '~~~md', '### 11.26 示例', '> [!abstract]- 临时记录', '~~~', ''
].join('\r\n');
const date = '2026-11-26';
test('today appends twice inside the correct callout, preserving CRLF and surrounding bytes', () => {
  const target = todayTarget(week, date);
  const once = insertAt(week, target, '摘录\n\n想法');
  const twice = insertAt(once, todayTarget(once, date), '第二条');
  expect(twice).toBe(week.replace('> 原记录', '> 原记录\r\n>\r\n> 摘录\r\n>\r\n> 想法\r\n>\r\n> 第二条'));
});
test('ambiguous or missing dates and repeated callouts never resolve automatically', () => {
  for (const source of [week.replace('### 11.26 周四', '### 11.27 周五'), week + '\n### 11.26 周四',
    week + '\n> [!abstract]- 临时记录', week.replace('> 原记录', '> 原记录\n\n> [!note]- 临时记录')]) {
    expect(() => todayTarget(source, date)).toThrow();
  }
});
test('selected heading excludes code and frontmatter and inserts above its first child', () => {
  const doc = '---\n# properties\n---\n# A\ntext\n\n## B\nbody\n```\n# fake\n```';
  const targets = listTargets(doc);
  expect(targets.map((t: {title:string}) => t.title)).toEqual(['A', 'B']);
  expect(insertAt(doc, targets[0], 'clip')).toBe(doc.replace('text','text\n\nclip'));
});
test('only current active weekly plans qualify; new note paths stay inside the vault', () => {
  const fm = {type:'weekly-plan-review', status:'active', start:'2026-11-23', end:'2026-11-29'};
  expect(activeWeek(fm,date)).toBe(true);
  expect(activeWeek({...fm,status:'archive'},date)).toBe(false);
  expect(activeWeek(fm,'2026-11-30')).toBe(false);
  expect(newNotePath('摘录/今日')).toBe('摘录/今日.md');
  for (const path of ['../x','/x','C:/x','.obsidian/config','a//x','a.md/..','']) expect(() => newNotePath(path)).toThrow();
});
