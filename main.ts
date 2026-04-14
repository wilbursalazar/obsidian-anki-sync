import {
  App,
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  normalizePath,
  requestUrl,
} from 'obsidian';

type CardType = 'basic' | 'cloze';
type SyncStatus = 'new' | 'changed' | 'unchanged' | 'invalid';

interface PluginSettings {
  deckName: string;
  ankiUrl: string;
  modelBasic: string;
  modelCloze: string;
  appendSourceLink: boolean;
  sourceLinkLabel: string;
  sourceFieldBasic: 'Back';
  sourceFieldCloze: 'Back Extra';
  useFrontmatterTags: boolean;
  folderToTag: boolean;
  excludedFolders: string[];
  previewLimit: number;
}

const DEFAULT_SETTINGS: PluginSettings = {
  deckName: 'Obsidian',
  ankiUrl: 'http://localhost:8765',
  modelBasic: 'Basic',
  modelCloze: 'Cloze',
  appendSourceLink: true,
  sourceLinkLabel: 'Open in Obsidian',
  sourceFieldBasic: 'Back',
  sourceFieldCloze: 'Back Extra',
  useFrontmatterTags: true,
  folderToTag: true,
  excludedFolders: ['.obsidian', 'Templates', 'Archive', 'Trash'],
  previewLimit: 100,
};

interface StoredCardIndexEntry {
  noteId: number;
  modelName: string;
  updatedAt: number;
}

interface StoredData {
  settings?: Partial<PluginSettings>;
  cardIndex?: Record<string, StoredCardIndexEntry>;
}

interface ParsedCardBase {
  id: string;
  type: CardType;
  filePath: string;
  lineNumber: number;
  tags: string[];
  sourceUrl: string;
  legacyId?: string;
}

interface BasicCard extends ParsedCardBase {
  type: 'basic';
  front: string;
  back: string;
}

interface ClozeCard extends ParsedCardBase {
  type: 'cloze';
  text: string;
}

type ParsedCard = BasicCard | ClozeCard;

interface InvalidCard {
  filePath: string;
  lineNumber: number;
  reason: string;
}

interface ParseResult {
  cards: ParsedCard[];
  invalid: InvalidCard[];
}

interface SyncPlanEntry {
  card: ParsedCard;
  status: SyncStatus;
  existingNoteId?: number;
  reason?: string;
}

interface AnkiNoteInfo {
  noteId: number;
  fields: Record<string, { value: string; order: number }>;
  tags: string[];
  modelName: string;
}

export default class ObsidianAnkiSyncPlugin extends Plugin {
  settings!: PluginSettings;
  cardIndex: Record<string, StoredCardIndexEntry> = {};

  async onload(): Promise<void> {
    await this.loadSettings();

    this.addSettingTab(new ObsidianAnkiSyncSettingTab(this.app, this));

    this.addCommand({
      id: 'preview-current-note',
      name: 'Preview cards in current note',
      callback: async () => {
        const file = this.app.workspace.getActiveFile();
        if (!file) {
          new Notice('No active note.');
          return;
        }
        const result = await this.parseFiles([file]);
        const plan = await this.buildSyncPlan(result.cards, result.invalid);
        new PreviewModal(this.app, plan, result.invalid, this.settings.previewLimit).open();
      },
    });

    this.addCommand({
      id: 'sync-current-note',
      name: 'Sync cards in current note to Anki',
      callback: async () => {
        const file = this.app.workspace.getActiveFile();
        if (!file) {
          new Notice('No active note.');
          return;
        }
        await this.syncFiles([file]);
      },
    });

    this.addCommand({
      id: 'preview-vault-cards',
      name: 'Preview cards in vault',
      callback: async () => {
        const files = this.getMarkdownFiles();
        const result = await this.parseFiles(files);
        const plan = await this.buildSyncPlan(result.cards, result.invalid);
        new PreviewModal(this.app, plan, result.invalid, this.settings.previewLimit).open();
      },
    });

    this.addCommand({
      id: 'sync-vault-cards',
      name: 'Sync cards in vault to Anki',
      callback: async () => {
        await this.syncFiles(this.getMarkdownFiles());
      },
    });

    this.addRibbonIcon('brain-circuit', 'Sync Obsidian cards to Anki', async () => {
      await this.syncFiles(this.getMarkdownFiles());
    });
  }

  async loadSettings(): Promise<void> {
    const raw = (await this.loadData()) as StoredData | Partial<PluginSettings> | null;

    if (raw && ('settings' in raw || 'cardIndex' in raw)) {
      const stored = raw as StoredData;
      this.settings = Object.assign({}, DEFAULT_SETTINGS, stored.settings ?? {});
      this.cardIndex = stored.cardIndex ?? {};
      return;
    }

    this.settings = Object.assign({}, DEFAULT_SETTINGS, raw ?? {});
    this.cardIndex = {};
  }

  async savePluginData(): Promise<void> {
    await this.saveData({
      settings: this.settings,
      cardIndex: this.cardIndex,
    } satisfies StoredData);
  }

  async saveSettings(): Promise<void> {
    await this.savePluginData();
  }

  getMarkdownFiles(): TFile[] {
    return this.app.vault.getMarkdownFiles().filter((file) => !this.isExcluded(file.path));
  }

  isExcluded(path: string): boolean {
    const normalized = normalizePath(path);
    return this.settings.excludedFolders.some((folder) => {
      const prefix = normalizePath(folder).replace(/\/$/, '');
      return normalized === prefix || normalized.startsWith(`${prefix}/`) || normalized.includes(`/${prefix}/`);
    });
  }

  async parseFiles(files: TFile[]): Promise<ParseResult> {
    const aggregate: ParseResult = { cards: [], invalid: [] };

    for (const file of files) {
      const content = await this.app.vault.cachedRead(file);
      const result = this.parseFile(file, content);
      aggregate.cards.push(...result.cards);
      aggregate.invalid.push(...result.invalid);
    }

    return aggregate;
  }

  parseFile(file: TFile, content: string): ParseResult {
    const lines = content.split(/\r?\n/);
    const cards: ParsedCard[] = [];
    const invalid: InvalidCard[] = [];
    const tags = this.extractTags(file, content);
    const sourceUrl = this.buildSourceUrl(file.path);

    let basicIndex = 0;
    let clozeIndex = 0;

    for (let i = 0; i < lines.length; i++) {
      if (isAnkiIdComment(lines[i])) continue;

      const questionMatch = lines[i].match(/^Q\.\s+(.*)$/);
      if (!questionMatch) continue;

      const lineNumber = i + 1;
      const front = questionMatch[1].trim();
      const answerLine = lines[i + 1] ?? '';
      const answerMatch = answerLine.match(/^A\.\s+(.*)$/);
      if (!answerMatch) {
        invalid.push({ filePath: file.path, lineNumber, reason: 'Q. line is not followed by an A. line.' });
        continue;
      }

      const back = answerMatch[1].trim();
      if (!front || !back) {
        invalid.push({ filePath: file.path, lineNumber, reason: 'Q. or A. is empty.' });
        continue;
      }

      basicIndex += 1;
      const legacyId = `${file.path}#basic-${String(basicIndex).padStart(3, '0')}`;
      const explicitId = readAnkiIdAbove(lines, i);
      cards.push({
        id: explicitId ?? legacyId,
        legacyId,
        type: 'basic',
        filePath: file.path,
        lineNumber,
        front,
        back,
        tags,
        sourceUrl,
      });
      i += 1;
    }

    let paragraph: string[] = [];
    let paragraphStart = 1;

    const flushParagraph = () => {
      const raw = paragraph.join('\n').trim();
      if (!raw || !raw.includes('{')) {
        paragraph = [];
        return;
      }
      if (raw.match(/^Q\.\s+/m) || raw.match(/^A\.\s+/m)) {
        paragraph = [];
        return;
      }
      const validationError = validateClozeRaw(raw);
      if (validationError) {
        invalid.push({ filePath: file.path, lineNumber: paragraphStart, reason: validationError });
        paragraph = [];
        return;
      }

      clozeIndex += 1;
      const startIndex = Math.max(0, paragraphStart - 1);
      const legacyId = `${file.path}#cloze-${String(clozeIndex).padStart(3, '0')}`;
      const explicitId = readAnkiIdAbove(lines, startIndex);
      cards.push({
        id: explicitId ?? legacyId,
        legacyId,
        type: 'cloze',
        filePath: file.path,
        lineNumber: paragraphStart,
        text: convertCloze(raw),
        tags,
        sourceUrl,
      });
      paragraph = [];
    };

    for (let i = 0; i <= lines.length; i++) {
      const line = lines[i] ?? '';
      const isBoundary =
        i === lines.length ||
        /^\s*$/.test(line) ||
        /^#{1,6}\s/.test(line) ||
        /^```/.test(line) ||
        isAnkiIdComment(line);
      if (isBoundary) {
        flushParagraph();
        paragraphStart = i + 2;
        continue;
      }
      if (paragraph.length === 0) paragraphStart = i + 1;
      paragraph.push(line);
    }

    return { cards, invalid };
  }

  extractTags(file: TFile, content: string): string[] {
    const tags = new Set<string>(['obsidian', 'obsidian-import']);

    if (this.settings.folderToTag) {
      const parts = file.path.split('/').slice(0, -1);
      for (const part of parts) {
        if (part) tags.add(sanitizeTag(part));
      }
    }

    if (this.settings.useFrontmatterTags) {
      const cache = this.app.metadataCache.getFileCache(file);
      const frontmatterTags = cache?.frontmatter?.tags;
      if (Array.isArray(frontmatterTags)) {
        for (const tag of frontmatterTags) tags.add(sanitizeTag(String(tag)));
      } else if (typeof frontmatterTags === 'string') {
        tags.add(sanitizeTag(frontmatterTags));
      }
    }

    const inlineTags = content.match(/(^|\s)#([\p{L}\p{N}_\/-]+)/gu) ?? [];
    for (const match of inlineTags) {
      const tag = match.trim().replace(/^#/, '');
      if (tag) tags.add(sanitizeTag(tag));
    }

    tags.add(`obsidian-id-source::${sanitizeTag(file.path)}`);
    return [...tags].filter(Boolean);
  }

  buildSourceUrl(filePath: string): string {
    const vaultName = encodeURIComponent(this.app.vault.getName());
    const path = encodeURIComponent(filePath);
    return `obsidian://open?vault=${vaultName}&file=${path}`;
  }

  async buildSyncPlan(cards: ParsedCard[], invalid: InvalidCard[]): Promise<SyncPlanEntry[]> {
    const plan: SyncPlanEntry[] = [];

    for (const card of cards) {
      try {
        const existing = await this.findExistingNote(card);
        if (!existing) {
          plan.push({ card, status: 'new' });
          continue;
        }

        const changed = this.noteDiffers(existing, card);
        plan.push({ card, status: changed ? 'changed' : 'unchanged', existingNoteId: existing.noteId });
      } catch (error) {
        plan.push({
          card,
          status: 'invalid',
          reason: error instanceof Error ? error.message : 'Unknown error while planning sync.',
        });
      }
    }

    for (const issue of invalid) {
      void issue;
    }

    return plan;
  }

  noteDiffers(note: AnkiNoteInfo, card: ParsedCard): boolean {
    if (card.type === 'basic') {
      const existingFront = note.fields.Front?.value ?? '';
      const existingBack = note.fields.Back?.value ?? '';
      return normalizeHtml(existingFront) !== normalizeHtml(card.front) || normalizeHtml(existingBack) !== normalizeHtml(this.buildBasicBack(card));
    }

    const existingText = note.fields.Text?.value ?? '';
    const existingExtra = note.fields['Back Extra']?.value ?? '';
    return normalizeHtml(existingText) !== normalizeHtml(card.text) || normalizeHtml(existingExtra) !== normalizeHtml(this.buildClozeExtra(card));
  }

  buildBasicBack(card: BasicCard): string {
    if (!this.settings.appendSourceLink) return card.back;
    return `${card.back}<br><br><a href="${escapeHtml(card.sourceUrl)}">${escapeHtml(this.settings.sourceLinkLabel)}</a>`;
  }

  buildClozeExtra(card: ClozeCard): string {
    if (!this.settings.appendSourceLink) return '';
    return `<a href="${escapeHtml(card.sourceUrl)}">${escapeHtml(this.settings.sourceLinkLabel)}</a>`;
  }

  async syncFiles(files: TFile[]): Promise<void> {
    const assigned = await this.ensureIdsInFiles(files);
    const result = await this.parseFiles(files);
    const plan = await this.buildSyncPlan(result.cards, result.invalid);

    let added = 0;
    let updated = 0;
    let unchanged = 0;
    let invalid = result.invalid.length;
    let failed = 0;
    const failures: string[] = [];

    for (const entry of plan) {
      try {
        if (entry.status === 'invalid') {
          invalid += 1;
          continue;
        }

        if (entry.status === 'unchanged') {
          unchanged += 1;
          continue;
        }

        if (entry.status === 'new') {
          await this.addNote(entry.card);
          added += 1;
          continue;
        }

        if (entry.status === 'changed' && entry.existingNoteId != null) {
          await this.updateNote(entry.existingNoteId, entry.card);
          updated += 1;
          continue;
        }
      } catch (error) {
        failed += 1;
        failures.push(
          `${entry.card.filePath}:${entry.card.lineNumber} — ${error instanceof Error ? error.message : 'Unknown error'}`,
        );
      }
    }

    if (assigned > 0) {
      new Notice(`Assigned ${assigned} new card ID${assigned === 1 ? '' : 's'} in Obsidian before sync.`);
    }

    if (failed > 0) {
      console.error('Obsidian Anki Sync failures:', failures);
    }

    new Notice(
      `Anki sync complete. Added: ${added}, Updated: ${updated}, Unchanged: ${unchanged}, Issues: ${invalid}, Failed: ${failed}`,
    );
  }

  async ensureIdsInFiles(files: TFile[]): Promise<number> {
    let assignedTotal = 0;

    for (const file of files) {
      const content = await this.app.vault.cachedRead(file);
      const { content: updatedContent, assigned } = this.insertMissingIds(content);
      if (assigned > 0 && updatedContent !== content) {
        await this.app.vault.modify(file, updatedContent);
        assignedTotal += assigned;
      }
    }

    return assignedTotal;
  }

  insertMissingIds(content: string): { content: string; assigned: number } {
    const lines = content.split(/\r?\n/);
    const insertions: Array<{ index: number; id: string }> = [];
    let assigned = 0;

    for (let i = 0; i < lines.length; i++) {
      if (isAnkiIdComment(lines[i])) continue;

      const questionMatch = lines[i].match(/^Q\.\s+(.+)$/);
      if (questionMatch) {
        const answerLine = lines[i + 1] ?? '';
        if (/^A\.\s+(.+)$/.test(answerLine) && !readAnkiIdAbove(lines, i)) {
          insertions.push({ index: i, id: generateCardId() });
          assigned += 1;
        }
        i += 1;
        continue;
      }
    }

    let paragraph: string[] = [];
    let paragraphStart = 0;

    const flushParagraph = () => {
      const raw = paragraph.join('\n').trim();
      if (!raw || !raw.includes('{')) {
        paragraph = [];
        return;
      }
      if (raw.match(/^Q\.\s+/m) || raw.match(/^A\.\s+/m)) {
        paragraph = [];
        return;
      }
      if (validateClozeRaw(raw)) {
        paragraph = [];
        return;
      }
      if (!readAnkiIdAbove(lines, paragraphStart)) {
        insertions.push({ index: paragraphStart, id: generateCardId() });
        assigned += 1;
      }
      paragraph = [];
    };

    for (let i = 0; i <= lines.length; i++) {
      const line = lines[i] ?? '';
      const isBoundary =
        i === lines.length ||
        /^\s*$/.test(line) ||
        /^#{1,6}\s/.test(line) ||
        /^```/.test(line) ||
        isAnkiIdComment(line);
      if (isBoundary) {
        flushParagraph();
        continue;
      }
      if (paragraph.length === 0) paragraphStart = i;
      paragraph.push(line);
    }

    const uniqueInsertions = dedupeInsertions(insertions);
    if (uniqueInsertions.length === 0) {
      return { content, assigned: 0 };
    }

    uniqueInsertions.sort((a, b) => b.index - a.index);
    for (const insertion of uniqueInsertions) {
      lines.splice(insertion.index, 0, `<!-- anki-id: ${insertion.id} -->`);
    }

    return {
      content: lines.join('\n'),
      assigned,
    };
  }

  async addNote(card: ParsedCard): Promise<number> {
    const note = this.toAnkiNote(card);
    const noteId = (await this.ankiInvoke('addNote', { note })) as number;

    this.cardIndex[card.id] = {
      noteId,
      modelName: card.type === 'basic' ? this.settings.modelBasic : this.settings.modelCloze,
      updatedAt: Date.now(),
    };
    await this.savePluginData();

    return noteId;
  }

  async updateNote(noteId: number, card: ParsedCard): Promise<void> {
    const fields =
      card.type === 'basic'
        ? { Front: card.front, Back: this.buildBasicBack(card) }
        : { Text: card.text, 'Back Extra': this.buildClozeExtra(card) };

    await this.ankiInvoke('updateNoteFields', {
      note: {
        id: noteId,
        fields,
      },
    });

    await this.ankiInvoke('updateNoteTags', {
      note: noteId,
      tags: [...card.tags, obsidianIdTag(card.id)].join(' '),
    });

    this.cardIndex[card.id] = {
      noteId,
      modelName: card.type === 'basic' ? this.settings.modelBasic : this.settings.modelCloze,
      updatedAt: Date.now(),
    };
    await this.savePluginData();
  }

  toAnkiNote(card: ParsedCard): Record<string, unknown> {
    if (card.type === 'basic') {
      return {
        deckName: this.settings.deckName,
        modelName: this.settings.modelBasic,
        fields: {
          Front: card.front,
          Back: this.buildBasicBack(card),
        },
        tags: [...card.tags, obsidianIdTag(card.id)],
      };
    }

    return {
      deckName: this.settings.deckName,
      modelName: this.settings.modelCloze,
      fields: {
        Text: card.text,
        'Back Extra': this.buildClozeExtra(card),
      },
      tags: [...card.tags, obsidianIdTag(card.id)],
    };
  }

  async findExistingNote(card: ParsedCard): Promise<AnkiNoteInfo | null> {
    const indexed = this.cardIndex[card.id];
    if (indexed?.noteId != null) {
      try {
        const notes = (await this.ankiInvoke('notesInfo', { notes: [indexed.noteId] })) as AnkiNoteInfo[];
        const found = notes?.[0] ?? null;
        if (found) return found;
      } catch {
        // stale index; fall through
      }
    }

    const primary = await this.findNoteByTag(obsidianIdTag(card.id));
    if (primary) {
      this.cardIndex[card.id] = {
        noteId: primary.noteId,
        modelName: primary.modelName,
        updatedAt: Date.now(),
      };
      await this.savePluginData();
      return primary;
    }

    if (card.legacyId) {
      const legacy = await this.findNoteByTag(legacyObsidianIdTag(card.legacyId));
      if (legacy) {
        this.cardIndex[card.id] = {
          noteId: legacy.noteId,
          modelName: legacy.modelName,
          updatedAt: Date.now(),
        };
        await this.updateNote(legacy.noteId, card);
        return legacy;
      }
    }

    return null;
  }

  async findNoteByTag(tag: string): Promise<AnkiNoteInfo | null> {
    const query = `tag:${tag}`;
    const noteIds = (await this.ankiInvoke('findNotes', { query })) as number[];
    if (!Array.isArray(noteIds) || noteIds.length === 0) return null;

    const notes = (await this.ankiInvoke('notesInfo', { notes: noteIds })) as AnkiNoteInfo[];
    return notes[0] ?? null;
  }

  async ankiInvoke(action: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const response = await requestUrl({
      url: this.settings.ankiUrl,
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ action, version: 6, params }),
    });

    const json = response.json;
    if (!json || typeof json !== 'object') {
      throw new Error('Invalid AnkiConnect response.');
    }
    if ((json as { error?: unknown }).error) {
      throw new Error(String((json as { error?: unknown }).error));
    }
    return (json as { result: unknown }).result;
  }
}

class PreviewModal extends Modal {
  constructor(
    app: App,
    private readonly plan: SyncPlanEntry[],
    private readonly invalid: InvalidCard[],
    private readonly previewLimit: number,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('obsidian-anki-sync-preview');

    contentEl.createEl('h2', { text: 'Obsidian Anki Sync Preview' });

    const visiblePlan = this.plan.slice(0, this.previewLimit);

    contentEl.createEl('p', {
      text: `Cards: ${this.plan.length} · Issues: ${this.invalid.length} · Showing: ${visiblePlan.length}`,
    });

    for (const entry of visiblePlan) {
      const wrapper = contentEl.createDiv();
      wrapper.createEl('h4', {
        text: `[${entry.status.toUpperCase()}] [${entry.card.type.toUpperCase()}] ${entry.card.filePath}:${entry.card.lineNumber}`,
      });

      if (entry.card.type === 'basic') {
        wrapper.createEl('div', { text: `Front: ${entry.card.front}` });
        wrapper.createEl('div', { text: `Back: ${entry.card.back}` });
      } else {
        wrapper.createEl('pre', { text: entry.card.text });
      }
      wrapper.createEl('div', { text: `ID: ${entry.card.id}` });
      if (entry.reason) wrapper.createEl('div', { text: `Reason: ${entry.reason}` });
    }

    if (this.invalid.length > 0) {
      contentEl.createEl('h3', { text: 'Issues' });
      for (const issue of this.invalid) {
        contentEl.createEl('div', { text: `${issue.filePath}:${issue.lineNumber} — ${issue.reason}` });
      }
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class ObsidianAnkiSyncSettingTab extends PluginSettingTab {
  plugin: ObsidianAnkiSyncPlugin;

  constructor(app: App, plugin: ObsidianAnkiSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl('h2', { text: 'Obsidian Anki Sync' });

    new Setting(containerEl)
      .setName('Deck name')
      .setDesc('All cards sync into this Anki deck.')
      .addText((text) =>
        text
          .setPlaceholder('Obsidian')
          .setValue(this.plugin.settings.deckName)
          .onChange(async (value) => {
            this.plugin.settings.deckName = value.trim() || 'Obsidian';
            await this.plugin.saveSettings();
          }));

    new Setting(containerEl)
      .setName('AnkiConnect URL')
      .setDesc('Usually http://localhost:8765')
      .addText((text) =>
        text
          .setPlaceholder('http://localhost:8765')
          .setValue(this.plugin.settings.ankiUrl)
          .onChange(async (value) => {
            this.plugin.settings.ankiUrl = value.trim() || DEFAULT_SETTINGS.ankiUrl;
            await this.plugin.saveSettings();
          }));

    new Setting(containerEl)
      .setName('Append source link')
      .setDesc('Add an Obsidian link back to the source note.')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.appendSourceLink).onChange(async (value) => {
          this.plugin.settings.appendSourceLink = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Source link label')
      .setDesc('Text shown on the Anki card for the note link.')
      .addText((text) =>
        text
          .setPlaceholder('Open in Obsidian')
          .setValue(this.plugin.settings.sourceLinkLabel)
          .onChange(async (value) => {
            this.plugin.settings.sourceLinkLabel = value.trim() || DEFAULT_SETTINGS.sourceLinkLabel;
            await this.plugin.saveSettings();
          }));

    new Setting(containerEl)
      .setName('Excluded folders')
      .setDesc('Comma-separated folder names or relative paths to skip during vault sync.')
      .addTextArea((text) =>
        text
          .setPlaceholder('.obsidian, Templates, Archive, Trash')
          .setValue(this.plugin.settings.excludedFolders.join(', '))
          .onChange(async (value) => {
            this.plugin.settings.excludedFolders = value
              .split(',')
              .map((part) => part.trim())
              .filter(Boolean);
            await this.plugin.saveSettings();
          }));

    new Setting(containerEl)
      .setName('Use frontmatter tags')
      .setDesc('Copy note tags from frontmatter into the Anki note.')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.useFrontmatterTags).onChange(async (value) => {
          this.plugin.settings.useFrontmatterTags = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Use folder names as tags')
      .setDesc('Add each parent folder name as an Anki tag.')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.folderToTag).onChange(async (value) => {
          this.plugin.settings.folderToTag = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Preview limit')
      .setDesc('Maximum number of entries shown in the preview modal.')
      .addText((text) =>
        text
          .setPlaceholder('100')
          .setValue(String(this.plugin.settings.previewLimit))
          .onChange(async (value) => {
            const parsed = Number(value);
            this.plugin.settings.previewLimit = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SETTINGS.previewLimit;
            await this.plugin.saveSettings();
          }));
  }
}

function validateClozeRaw(text: string): string | null {
  let depth = 0;
  let hasEmpty = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') {
      depth += 1;
      if (depth > 1) return 'Nested cloze braces are not supported.';
      if (text[i + 1] === '}') hasEmpty = true;
    }
    if (ch === '}') {
      depth -= 1;
      if (depth < 0) return 'Unmatched closing brace in cloze.';
    }
  }

  if (depth !== 0) return 'Unmatched opening brace in cloze.';
  if (hasEmpty) return 'Empty cloze braces are not allowed.';
  if (!/{[^{}]+}/.test(text)) return 'No valid cloze content found.';
  return null;
}

function convertCloze(text: string): string {
  let index = 0;
  return text.replace(/\{([^{}]+)\}/g, (_match, inner: string) => {
    index += 1;
    return `{{c${index}::${inner.trim()}}}`;
  });
}

function sanitizeTag(tag: string): string {
  return tag.replace(/^#+/, '').replace(/\s+/g, '-').replace(/[^\p{L}\p{N}_:\/-]+/gu, '').trim();
}

function obsidianIdTag(cardId: string): string {
  return `obsidian_id__${cardId.replace(/[^A-Za-z0-9]+/g, '_')}`;
}

function legacyObsidianIdTag(cardId: string): string {
  return `obsidian-id::${sanitizeTag(cardId)}`;
}

function isAnkiIdComment(line: string): boolean {
  return /^\s*<!--\s*anki-id:\s*[A-Za-z0-9_-]+\s*-->\s*$/.test(line);
}

function readAnkiIdAbove(lines: string[], startIndex: number): string | null {
  if (startIndex <= 0) return null;
  const match = lines[startIndex - 1]?.match(/^\s*<!--\s*anki-id:\s*([A-Za-z0-9_-]+)\s*-->\s*$/);
  return match?.[1] ?? null;
}

function generateCardId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 12);
}

function dedupeInsertions(insertions: Array<{ index: number; id: string }>): Array<{ index: number; id: string }> {
  const seen = new Set<number>();
  const result: Array<{ index: number; id: string }> = [];
  for (const insertion of insertions) {
    if (seen.has(insertion.index)) continue;
    seen.add(insertion.index);
    result.push(insertion);
  }
  return result;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function normalizeHtml(text: string): string {
  return text.replace(/<br\s*\/?>(\n)?/gi, '\n').replace(/\s+/g, ' ').trim();
}
