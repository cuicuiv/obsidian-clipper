const { Plugin, Modal, FuzzySuggestModal, Notice, TFolder } = require('obsidian');
const { activeWeek, listTargets, todayTarget, insertAt, newNotePath } = require('./targets.cjs');

const modes = { new: '新建笔记', existing: '已有笔记和段落', today: '今日临时记录' };
function localDate() {
  const date = new Date();
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-');
}
function findWeek(app, date) {
  const files = app.vault.getMarkdownFiles().filter(file => activeWeek(app.metadataCache.getFileCache(file)?.frontmatter, date));
  if (files.length !== 1) throw Error('找到 ' + files.length + ' 份覆盖今天的活动周计划。请改选「已有笔记和段落」。');
  return files[0];
}
function label(target) {
  return [...target.parents.map(p => p.title), target.title].join(' → ') + '（第 ' + (target.line + 1) + ' 行）';
}
class NotePicker extends FuzzySuggestModal {
  constructor(app, select) { super(app); this.select = select; this.setPlaceholder('搜索已有笔记的名称或路径'); }
  getItems() { return this.app.vault.getMarkdownFiles(); }
  getItemText(file) { return file.path; }
  onChooseItem(file) { this.select(file); }
}

class DestinationModal extends Modal {
  constructor(plugin, draft) {
    super(plugin.app);
    this.plugin = plugin;
    this.draft = draft;
    this.mode = draft.mode;
    this.path = draft.path;
    this.revision = 0;
  }

  async loadFile(file, revision) {
    const path = file.path;
    const text = await this.app.vault.read(file);
    if (revision !== this.revision) return;
    this.file = file;
    this.filePath = path;
    this.snapshot = text;
    this.position = undefined;
    const root = this.location;
    root.empty();
    root.createEl('div', { text: path });
    if (this.mode === 'today') {
      this.position = todayTarget(text, this.date);
      root.createEl('p', { text: label(this.position) });
    } else {
      const options = listTargets(text);
      const select = root.createEl('select', { attr: { 'aria-label': '插入段落' } });
      select.createEl('option', { value: '', text: '请选择插入位置' });
      select.createEl('option', { value: 'end', text: '笔记末尾' });
      options.forEach((target, i) => select.createEl('option', { value: String(i), text: label(target) }));
      select.onchange = () => {
        this.position = select.value === 'end' ? 'end' : options[Number.parseInt(select.value, 10)];
        this.submit.disabled = !this.position;
      };
    }
    this.submit.disabled = !this.position;
  }

  onOpen() { this.render(); }
  onClose() { this.revision++; this.contentEl.empty(); }

  render() {
    const revision = ++this.revision;
    const root = this.contentEl;
    root.empty();
    this.file = undefined;
    this.position = undefined;
    this.setTitle('导出到 ' + this.app.vault.getName());
    const select = root.createEl('select', { attr: { 'aria-label': '导出目的地' } });
    Object.entries(modes).forEach(([value, text]) => select.createEl('option', { value, text }));
    select.value = this.mode;
    select.onchange = () => { this.mode = select.value; this.render(); };
    this.location = root.createDiv();
    this.date = localDate();
    if (this.mode === 'new') {
      const row = this.location.createEl('label', { text: '库内路径和笔记名 ' });
      const input = row.createEl('input', { type: 'text', value: this.path, attr: { placeholder: '文件夹/笔记名.md' } });
      input.style.width = '100%';
      input.oninput = () => { this.path = input.value; };
    } else if (this.mode === 'existing') {
      const choose = root.createEl('button', { text: '选择已有笔记' });
      choose.onclick = () => new NotePicker(this.app, file => {
        const token = ++this.revision;
        this.submit.disabled = true;
        this.file = undefined;
        this.position = undefined;
        this.loadFile(file, token).catch(error => this.report(error, token));
      }).open();
    }
    root.createEl('p', { text: '待写入内容' });
    const preview = root.createEl('pre', { text: this.mode === 'new' ? this.draft.note : this.draft.excerpt });
    preview.style.cssText = 'max-height:32vh;overflow:auto;white-space:pre-wrap';
    this.status = root.createEl('p', { attr: { role: 'status' } });
    this.submit = root.createEl('button', { text: '确认写入', cls: 'mod-cta' });
    this.submit.disabled = this.mode !== 'new';
    this.submit.onclick = async () => {
      if (this.busy || this.submit.disabled) return;
      this.busy = true;
      this.submit.disabled = true;
      select.disabled = true;
      const controls = [...this.location.querySelectorAll('input,select'), ...root.querySelectorAll('button')];
      controls.forEach(el => { el.disabled = true; });
      try {
        const saved = await this.save();
        new Notice('已写入 ' + saved.path);
        this.close();
      } catch (error) {
        this.status.setText(error.message);
        controls.forEach(el => { el.disabled = false; });
        this.submit.disabled = this.mode !== 'new' && !this.position;
      } finally { this.busy = false; select.disabled = false; }
    };
    if (this.mode === 'today') {
      try { this.loadFile(findWeek(this.app, this.date), revision).catch(error => this.report(error, revision)); }
      catch (error) { this.report(error, revision); }
    }
  }

  report(error, revision) {
    if (revision === this.revision) { this.status.setText(error.message); this.submit.disabled = true; }
  }

  async save() {
    const vault = this.app.vault;
    if (this.mode === 'new') {
      const path = newNotePath(this.path);
      if (vault.getAbstractFileByPath(path)) throw Error('已有同名笔记。请改名，或切换到「已有笔记和段落」。');
      const parent = path.split('/').slice(0, -1).join('/');
      if (parent && !vault.getAbstractFileByPath(parent)) await vault.createFolder(parent);
      if (parent && !(vault.getAbstractFileByPath(parent) instanceof TFolder)) throw Error('指定的上级路径不是文件夹。');
      return vault.create(path, this.draft.note);
    }
    if (this.mode === 'today' && (localDate() !== this.date || findWeek(this.app, this.date) !== this.file)) {
      throw Error('今日目的地已变化，请重新选择。');
    }
    const file = this.file;
    if (vault.getAbstractFileByPath(this.filePath) !== file) throw Error('目标笔记已移动，请重新选择。');
    await vault.process(file, text => {
      if (text !== this.snapshot) throw Error('笔记已更新，请重新选择位置以刷新预览。');
      if (this.position === 'end') {
        const eol = text.includes('\r\n') ? '\r\n' : '\n';
        return text + (text && !text.endsWith('\n') ? eol : '') + (text ? eol : '') + this.draft.excerpt.trim().replace(/\r?\n/g, eol) + eol;
      }
      return insertAt(text, this.position, this.draft.excerpt);
    });
    return file;
  }
}

module.exports = class extends Plugin {
  onload() {
    const open = async id => {
      try {
        const draft = JSON.parse(await navigator.clipboard.readText());
        if (draft.format !== 'clip-destination-v1' || typeof draft.id !== 'string' || (id && draft.id !== id) ||
            !Object.hasOwn(modes, draft.mode) || !['path','note','excerpt'].every(key => typeof draft[key] === 'string') ||
            !draft.excerpt.trim()) throw Error();
        new DestinationModal(this, draft).open();
      } catch { new Notice('无法读取这次剪藏。请在 Chrome 中重新导出。'); }
    };
    this.registerObsidianProtocolHandler('clip-destination', params => { if (params.id) open(params.id); });
    this.addCommand({ id: 'open-draft', name: '打开剪贴板中的剪藏', callback: () => open() });
  }
};
