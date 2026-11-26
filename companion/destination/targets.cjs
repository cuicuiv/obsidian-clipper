function listTargets(text) {
  const lines = text.split(/\r?\n/);
  const targets = [];
  let parents = [];
  let fence = '';
  let inProperties = lines[0].replace(/^\uFEFF/, '') === '---';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inProperties) {
      if (i > 0 && /^(---|\.\.\.)\s*$/.test(line)) inProperties = false;
      continue;
    }
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = '';
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/.exec(line);
    if (heading) {
      const depth = heading[1].length;
      const title = heading[2].replace(/\s+#+$/, '').trim();
      parents = parents.filter(parent => parent.depth < depth);
      const item = { kind: 'heading', title, depth, line: i, parents: parents.slice() };
      targets.push(item);
      parents.push(item);
      continue;
    }
    const block = /^( {0,3})> ?\[!([^\]]+)\][+-]?(?:[ \t]+(.*?))?\s*$/.exec(line);
    if (block) {
      const item = { kind: 'callout', title: block[3] || block[2], line: i, parents: parents.slice(), indent: block[1] };
      let end = i + 1;
      while (end < lines.length && /^ {0,3}>/.test(lines[end])) end++;
      item.end = end;
      targets.push(item);
      i = end - 1;
    }
  }
  return targets;
}

function todayTarget(text, date) {
  const [, month, day] = date.split('-').map(Number);
  const dateHeading = new RegExp('^0?' + month + '\\.0?' + day + '(?=\\s|[｜|]|$)');
  const targets = listTargets(text);
  const days = targets.filter(item => item.kind === 'heading' && dateHeading.test(item.title));
  if (days.length !== 1) throw Error('当天标题缺失或重名，请手动选择笔记和段落。');
  const blocks = targets.filter(item => item.kind === 'callout' && item.title === '临时记录' && item.parents.includes(days[0]));
  if (blocks.length !== 1) throw Error('当天的临时记录缺失或重名，请手动选择段落。');
  return blocks[0];
}

function insertAt(text, target, body) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const rows = text.split(/\r?\n/);
  const excerpt = body.trim().split(/\r?\n/);
  if (!body.trim()) throw Error('摘录内容为空。');
  let index;
  let addition;
  if (target.kind === 'callout') {
    index = target.end;
    addition = ['', ...excerpt].map(line => target.indent + '>' + (line ? ' ' + line : ''));
  } else {
    const next = listTargets(text).find(item => item.kind === 'heading' && item.line > target.line);
    index = next ? next.line : rows.length;
    while (index > target.line + 1 && !rows[index - 1].trim()) index--;
    addition = ['', ...excerpt];
    if (index < rows.length && rows[index].trim()) addition.push('');
  }
  // Insert at an original line boundary so unrelated mixed line endings survive unchanged.
  const offset = text.split(/(?<=\n)/).slice(0, index).join('').length;
  const before = text.slice(0, offset);
  const after = text.slice(offset);
  const separator = before && !before.endsWith('\n') ? eol : '';
  return before + separator + addition.join(eol) + (after || text.endsWith('\n') ? eol : '') + after;
}

function activeWeek(properties, date) {
  return properties?.type === 'weekly-plan-review' && properties.status === 'active' &&
    typeof properties.start === 'string' && typeof properties.end === 'string' &&
    properties.start <= date && date <= properties.end;
}

function newNotePath(value) {
  const path = value.trim();
  const parts = path.split('/');
  if (parts.some(part => !part || part.startsWith('.') || /[. ]$|[<>:"\\|?*\x00-\x1f]/.test(part) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw Error('请输入库内的文件夹和笔记名。');
  return /\.md$/i.test(path) ? path : path + '.md';
}
module.exports = { listTargets, todayTarget, insertAt, activeWeek, newNotePath };
