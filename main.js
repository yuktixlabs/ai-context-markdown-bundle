/*
 * AI Context and Markdown Bundle Exporter
 * Zero-server Obsidian Community Plugin by Yuktix Labs (yuktixlabs@gmail.com)
 * 100% local vault bundling for ChatGPT, Claude & Gemini prompts.
 */

'use strict';

const {
  Plugin,
  Modal,
  Notice,
  PluginSettingTab,
  Setting,
  TFolder,
  TFile,
  requestUrl
} = require('obsidian');

const CONFIG = {
  FREE_MAX_NOTES: 15,
  MAX_GRAPH_NOTES: 250,
  PRICE_LABEL: '$15 once',
  DODO_API_BASE: 'https://live.dodopayments.com',
  DODO_PRODUCT_ID: 'pdt_0Nuqw15g3GzSZyzWXkB15',
  DODO_CHECKOUT_URL: 'https://checkout.dodopayments.com/buy/pdt_0Nuqw15g3GzSZyzWXkB15?quantity=1',
  FEEDBACK_URL: 'https://github.com/yuktixlabs/ai-context-markdown-bundle'
};

const DEFAULT_SETTINGS = {
  stripFrontmatter: true,
  outputFormat: 'markdown', // 'markdown' | 'xml'
  includeLinkedNotes: false,
  linkDepth: 1, // 1 | 2 | 3 hops
  includeBacklinks: false,
  redactSecrets: false,
  exportFolder: 'AI Bundles',
  licenseKey: '',
  instanceId: '',
  proActive: false,
  hasSeenReviewNudge: false
};

const SECRET_PATTERNS = [
  { name: 'OpenAI Key', regex: /\bsk-[a-zA-Z0-9_-]{20,}\b/g },
  { name: 'Anthropic Key', regex: /\bsk-ant-[a-zA-Z0-9_-]{20,}\b/g },
  { name: 'GitHub Token', regex: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g },
  { name: 'AWS Access Key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'Slack Token', regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  { name: 'Google API Key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'Stripe Key', regex: /\b[rs]k_(?:live|test)_[0-9a-zA-Z]{16,}\b/g }
];

function stripYamlFrontmatter(content) {
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
}

function redactText(text) {
  let out = text;
  let count = 0;
  for (const pat of SECRET_PATTERNS) {
    out = out.replace(pat.regex, () => {
      count += 1;
      return `[REDACTED_${pat.name.toUpperCase().replace(/\s+/g, '_')}]`;
    });
  }
  return { text: out, count };
}

function countSecrets(text) {
  let count = 0;
  for (const pat of SECRET_PATTERNS) {
    const matches = text.match(pat.regex);
    if (matches) count += matches.length;
  }
  return count;
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

function formatCompactTokens(tokens) {
  if (tokens >= 1000) return `~${(tokens / 1000).toFixed(1)}kt`;
  return `~${tokens}t`;
}

function escapeXmlAttr(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function maskKey(key) {
  if (!key || key.length < 8) return '';
  return `${key.slice(0, 4)}****${key.slice(-4)}`;
}

class BundleModal extends Modal {
  constructor(app, plugin, initialScope, initialFolder) {
    super(app);
    this.plugin = plugin;
    this.scope = initialScope || 'folder'; // 'active' | 'folder' | 'vault'
    this.folderPath = initialFolder || '';
    this.bundleText = '';
    this.noteCount = 0;
    this.expandedCount = 0;
    this.secretCount = 0;
    this.truncated = false;
    this.graphCapped = false;
    this.allCandidates = [];
    this.fileMeta = new Map(); // path -> { reason: 'selected'|'link'|'backlink', depth: number }
    this.fileStats = new Map(); // path -> { tokens: number, secrets: number, body: string }
    this.excludedPaths = new Set();
    this.filterQuery = '';
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('acmb-modal');

    const isPro = this.plugin.settings.proActive;

    const header = contentEl.createDiv({ cls: 'acmb-stats' });
    header.createSpan({ text: 'AI Context and Markdown Bundle' });
    const badge = header.createSpan({ text: isPro ? 'PRO' : 'FREE', cls: isPro ? 'acmb-badge pro' : 'acmb-badge' });
    badge.setAttr('aria-label', isPro ? 'Pro Lifetime active' : 'Free tier');

    new Setting(contentEl)
      .setName('Source scope')
      .setDesc(isPro ? 'Choose what to bundle.' : 'Free tier bundles active note or folder (up to 15 notes).')
      .addDropdown((dd) => {
        dd.addOption('active', 'Active note');
        dd.addOption('folder', 'Active note folder');
        if (isPro) dd.addOption('vault', 'Entire vault (Pro)');
        dd.setValue(this.scope);
        dd.onChange(async (val) => {
          this.scope = val;
          this.excludedPaths.clear();
          await this.rebuild();
        });
      });

    new Setting(contentEl)
      .setName('Strip YAML frontmatter')
      .addToggle((t) => {
        t.setValue(this.plugin.settings.stripFrontmatter);
        t.onChange(async (val) => {
          this.plugin.settings.stripFrontmatter = val;
          await this.plugin.saveSettings();
          await this.rebuild();
        });
      });

    new Setting(contentEl)
      .setName('Output format')
      .setDesc(isPro ? 'Markdown or XML tags for Claude/ChatGPT/Gemini.' : 'XML prompt tags require Pro ($15 once).')
      .addDropdown((dd) => {
        dd.addOption('markdown', 'Clean Markdown');
        dd.addOption('xml', isPro ? 'XML <context> tags' : 'XML <context> tags (Pro)');
        dd.setValue(isPro ? this.plugin.settings.outputFormat : 'markdown');
        dd.onChange(async (val) => {
          if (val === 'xml' && !isPro) {
            new Notice('XML <context> format is a Pro feature ($15 once).');
            dd.setValue('markdown');
            return;
          }
          this.plugin.settings.outputFormat = val;
          await this.plugin.saveSettings();
          await this.rebuild();
        });
      });

    let depthSetting = null;
    let backlinksSetting = null;

    new Setting(contentEl)
      .setName('Expand [[wikilinks]] (Pro)')
      .setDesc('Follow linked notes using BFS graph expansion with cycle protection.')
      .addToggle((t) => {
        t.setValue(isPro && this.plugin.settings.includeLinkedNotes);
        t.onChange(async (val) => {
          if (val && !isPro) {
            new Notice('Linked-note graph expansion is a Pro feature ($15 once).');
            t.setValue(false);
            return;
          }
          this.plugin.settings.includeLinkedNotes = val;
          await this.plugin.saveSettings();
          if (depthSetting) depthSetting.settingEl.toggle(val);
          if (backlinksSetting) backlinksSetting.settingEl.toggle(val);
          await this.rebuild();
        });
      });

    depthSetting = new Setting(contentEl)
      .setName('Wikilink hop depth (Pro)')
      .setDesc('How many levels deep to follow [[wikilinks]] from your starting notes (capped at 250 notes).')
      .addDropdown((dd) => {
        dd.addOption('1', '1 level (direct links only)');
        dd.addOption('2', '2 levels (links of links)');
        dd.addOption('3', '3 levels (deep graph)');
        const currentDepth = Math.min(3, Math.max(1, Number(this.plugin.settings.linkDepth) || 1));
        dd.setValue(String(currentDepth));
        dd.onChange(async (val) => {
          this.plugin.settings.linkDepth = Math.min(3, Math.max(1, Number(val) || 1));
          await this.plugin.saveSettings();
          await this.rebuild();
        });
      });

    backlinksSetting = new Setting(contentEl)
      .setName('Include backlinks (Pro)')
      .setDesc('Also pull older notes that link into your selected notes at each hop.')
      .addToggle((t) => {
        t.setValue(isPro && this.plugin.settings.includeBacklinks);
        t.onChange(async (val) => {
          if (val && !isPro) {
            new Notice('Backlink expansion is a Pro feature ($15 once).');
            t.setValue(false);
            return;
          }
          this.plugin.settings.includeBacklinks = val;
          await this.plugin.saveSettings();
          await this.rebuild();
        });
      });

    const showGraphOpts = isPro && this.plugin.settings.includeLinkedNotes;
    depthSetting.settingEl.toggle(showGraphOpts);
    backlinksSetting.settingEl.toggle(showGraphOpts);

    new Setting(contentEl)
      .setName('Redact API keys and secrets (Pro)')
      .setDesc('Masks OpenAI, Anthropic, AWS, GitHub, Slack, Google, and Stripe keys.')
      .addToggle((t) => {
        t.setValue(isPro && this.plugin.settings.redactSecrets);
        t.onChange(async (val) => {
          if (val && !isPro) {
            new Notice('Auto secret redaction is a Pro feature ($15 once).');
            t.setValue(false);
            return;
          }
          this.plugin.settings.redactSecrets = val;
          await this.plugin.saveSettings();
          await this.rebuild();
        });
      });

    this.statsEl = contentEl.createDiv({ cls: 'acmb-stats' });

    // Interactive note checklist panel (untick, filter, spot per-note tokens & secrets)
    this.notePanelEl = contentEl.createDiv({ cls: 'acmb-note-panel' });
    const panelHead = this.notePanelEl.createDiv({ cls: 'acmb-note-panel-head' });
    this.notePanelTitleEl = panelHead.createSpan({ text: 'Included notes' });
    const actions = panelHead.createDiv({ cls: 'acmb-note-actions' });
    const allBtn = actions.createEl('button', { text: 'Select all', cls: 'acmb-link-btn' });
    allBtn.addEventListener('click', () => {
      this.excludedPaths.clear();
      this.renderBundleFromCache();
    });
    const noneBtn = actions.createEl('button', { text: 'Clear all', cls: 'acmb-link-btn' });
    noneBtn.addEventListener('click', () => {
      for (const f of this.allCandidates) this.excludedPaths.add(f.path);
      this.renderBundleFromCache();
    });

    this.filterInputEl = this.notePanelEl.createEl('input', {
      type: 'search',
      cls: 'acmb-note-filter',
      placeholder: 'Filter notes by name or folder...'
    });
    this.filterInputEl.addEventListener('input', () => {
      this.filterQuery = this.filterInputEl.value.trim().toLowerCase();
      this.renderNoteChecklist(this.noteCount);
    });

    this.noteListEl = this.notePanelEl.createDiv({ cls: 'acmb-note-list' });

    this.previewEl = contentEl.createEl('textarea', { cls: 'acmb-preview' });
    this.previewEl.setAttr('readonly', 'true');

    const btnRow = contentEl.createDiv({ cls: 'acmb-btn-row' });
    const copyBtn = btnRow.createEl('button', { text: 'Copy to Clipboard', cls: 'mod-cta' });
    copyBtn.addEventListener('click', async () => {
      if (!this.bundleText) {
        new Notice('Nothing to copy yet.');
        return;
      }
      await navigator.clipboard.writeText(this.bundleText);
      new Notice(`Copied ${this.noteCount} note(s) (~${estimateTokens(this.bundleText).toLocaleString()} tokens)!`);
      await this.maybeShowReviewNudge();
    });

    const saveBtn = btnRow.createEl('button', { text: isPro ? 'Save .md to Vault' : 'Save .md (Pro)' });
    saveBtn.addEventListener('click', async () => {
      if (!isPro) {
        new Notice('Saving bundle .md files to your vault is a Pro feature ($15 once).');
        return;
      }
      await this.saveBundleToVault();
    });

    this.hintEl = contentEl.createDiv({ cls: 'acmb-pro-hint' });

    this.rebuild();
  }

  async maybeShowReviewNudge() {
    if (this.plugin.settings.hasSeenReviewNudge) return;
    this.plugin.settings.hasSeenReviewNudge = true;
    await this.plugin.saveSettings();
    const frag = document.createDocumentFragment();
    frag.appendText('Bundle exported! If this saved you time, feel free to share feedback or a quick rating at ');
    const link = frag.createEl('a', { text: 'github.com/yuktixlabs', href: CONFIG.FEEDBACK_URL });
    link.setAttr('target', '_blank');
    new Notice(frag, 8000);
  }

  buildReverseLinkMap() {
    const reverse = new Map();
    const resolved = this.app.metadataCache.resolvedLinks || {};
    for (const [srcPath, targets] of Object.entries(resolved)) {
      if (!targets) continue;
      for (const destPath of Object.keys(targets)) {
        if (!reverse.has(destPath)) reverse.set(destPath, []);
        reverse.get(destPath).push(srcPath);
      }
    }
    return reverse;
  }

  collectFiles() {
    const activeFile = this.app.workspace.getActiveFile();
    const allMd = this.app.vault.getMarkdownFiles();
    const isPro = this.plugin.settings.proActive;
    let files = [];
    this.fileMeta = new Map();

    if (this.scope === 'active') {
      if (activeFile) files = [activeFile];
    } else if (this.scope === 'folder') {
      const targetFolder = this.folderPath || (activeFile && activeFile.parent ? activeFile.parent.path : '');
      files = allMd.filter((f) => {
        if (!targetFolder || targetFolder === '/') return true;
        return f.path.startsWith(targetFolder + '/');
      });
    } else if (this.scope === 'vault' && isPro) {
      files = allMd.slice();
    }

    for (const f of files) {
      this.fileMeta.set(f.path, { reason: 'selected', depth: 0 });
    }

    this.graphCapped = false;

    // Multi-hop BFS wikilink + optional backlink expansion (Pro)
    if (isPro && this.plugin.settings.includeLinkedNotes && this.scope !== 'vault') {
      const maxDepth = Math.min(3, Math.max(1, Number(this.plugin.settings.linkDepth) || 1));
      const useBacklinks = Boolean(this.plugin.settings.includeBacklinks);
      const cache = this.app.metadataCache;
      const reverseMap = useBacklinks ? this.buildReverseLinkMap() : null;
      const seen = new Set(files.map((f) => f.path));
      const queue = files.map((f) => ({ file: f, depth: 0 }));

      while (queue.length > 0) {
        if (files.length >= CONFIG.MAX_GRAPH_NOTES) {
          this.graphCapped = true;
          break;
        }
        const { file: current, depth } = queue.shift();
        if (depth >= maxDepth) continue;

        // Forward [[wikilinks]]
        const meta = cache.getFileCache(current);
        if (meta && meta.links) {
          for (const link of meta.links) {
            if (files.length >= CONFIG.MAX_GRAPH_NOTES) {
              this.graphCapped = true;
              break;
            }
            const dest = cache.getFirstLinkpathDest(link.link, current.path);
            if (dest instanceof TFile && dest.extension === 'md' && !seen.has(dest.path)) {
              seen.add(dest.path);
              files.push(dest);
              this.fileMeta.set(dest.path, { reason: 'link', depth: depth + 1 });
              queue.push({ file: dest, depth: depth + 1 });
            }
          }
        }

        // Incoming backlinks
        if (useBacklinks && reverseMap && !this.graphCapped) {
          const sources = reverseMap.get(current.path) || [];
          for (const srcPath of sources) {
            if (files.length >= CONFIG.MAX_GRAPH_NOTES) {
              this.graphCapped = true;
              break;
            }
            if (seen.has(srcPath)) continue;
            const srcFile = this.app.vault.getAbstractFileByPath(srcPath);
            if (srcFile instanceof TFile && srcFile.extension === 'md') {
              seen.add(srcFile.path);
              files.push(srcFile);
              this.fileMeta.set(srcFile.path, { reason: 'backlink', depth: depth + 1 });
              queue.push({ file: srcFile, depth: depth + 1 });
            }
          }
        }
      }
    }

    this.truncated = false;
    if (!isPro && files.length > CONFIG.FREE_MAX_NOTES) {
      files = files.slice(0, CONFIG.FREE_MAX_NOTES);
      this.truncated = true;
    }

    files.sort((a, b) => a.path.localeCompare(b.path));
    return files;
  }

  renderNoteChecklist(includedCount) {
    this.noteListEl.empty();
    const total = this.allCandidates.length;
    this.notePanelTitleEl.setText(`Included notes (${includedCount} of ${total})`);
    this.notePanelEl.toggle(total > 0);
    if (this.filterInputEl) {
      this.filterInputEl.toggle(total > 5);
    }

    const isPro = this.plugin.settings.proActive;
    const redacted = isPro && this.plugin.settings.redactSecrets;
    const visible = this.filterQuery
      ? this.allCandidates.filter((f) => f.path.toLowerCase().includes(this.filterQuery))
      : this.allCandidates;

    for (const file of visible) {
      const isExcluded = this.excludedPaths.has(file.path);
      const row = this.noteListEl.createEl('label', {
        cls: isExcluded ? 'acmb-note-row excluded' : 'acmb-note-row'
      });

      const cb = row.createEl('input', { type: 'checkbox' });
      cb.checked = !isExcluded;
      cb.addEventListener('change', () => {
        if (cb.checked) {
          this.excludedPaths.delete(file.path);
        } else {
          this.excludedPaths.add(file.path);
        }
        this.renderBundleFromCache();
      });

      const pathSpan = row.createSpan({ text: file.path, cls: 'acmb-note-path' });
      pathSpan.setAttr('title', file.path);

      const stat = this.fileStats.get(file.path);
      if (stat && stat.secrets > 0 && !redacted) {
        const pill = row.createSpan({ text: `key x${stat.secrets}`, cls: 'acmb-secret-pill' });
        pill.setAttr('title', 'Possible API key or secret detected in this note.');
      }

      if (stat) {
        row.createSpan({ text: formatCompactTokens(stat.tokens), cls: 'acmb-note-tokens' });
      }

      const info = this.fileMeta.get(file.path);
      if (info && (info.reason === 'link' || info.reason === 'backlink')) {
        const label = info.depth > 0 ? `${info.reason} L${info.depth}` : info.reason;
        row.createSpan({ text: label, cls: `acmb-source-tag ${info.reason}` });
      }
    }
  }

  async rebuild() {
    this.allCandidates = this.collectFiles();
    this.fileStats = new Map();
    const isPro = this.plugin.settings.proActive;

    for (const file of this.allCandidates) {
      let body = await this.app.vault.cachedRead(file);
      if (this.plugin.settings.stripFrontmatter) {
        body = stripYamlFrontmatter(body);
      }
      body = body.trim();
      const secrets = countSecrets(body);
      if (isPro && this.plugin.settings.redactSecrets && secrets > 0) {
        body = redactText(body).text;
      }
      this.fileStats.set(file.path, {
        body,
        tokens: estimateTokens(body),
        secrets
      });
    }

    this.renderBundleFromCache();
  }

  renderBundleFromCache() {
    const activeFiles = this.allCandidates.filter((f) => !this.excludedPaths.has(f.path));
    const isPro = this.plugin.settings.proActive;
    const format = isPro ? this.plugin.settings.outputFormat : 'markdown';
    const chunks = [];
    let totalSecrets = 0;
    let expandedIncluded = 0;

    for (const file of activeFiles) {
      const info = this.fileMeta.get(file.path);
      if (info && (info.reason === 'link' || info.reason === 'backlink')) expandedIncluded += 1;

      const stat = this.fileStats.get(file.path) || { body: '', secrets: 0 };
      totalSecrets += stat.secrets;

      if (format === 'xml') {
        chunks.push(`<document path="${escapeXmlAttr(file.path)}">\n${stat.body}\n</document>`);
      } else {
        chunks.push(`# ${file.path}\n\n${stat.body}`);
      }
    }

    this.noteCount = activeFiles.length;
    this.expandedCount = expandedIncluded;
    this.secretCount = totalSecrets;
    if (format === 'xml') {
      this.bundleText = chunks.length ? `<context>\n${chunks.join('\n\n')}\n</context>` : '';
    } else {
      this.bundleText = chunks.join('\n\n---\n\n');
    }

    const words = this.bundleText ? this.bundleText.split(/\s+/).filter(Boolean).length : 0;
    const tokens = estimateTokens(this.bundleText);

    this.statsEl.empty();
    let statsLabel = `${this.noteCount} notes`;
    if (this.expandedCount > 0) {
      statsLabel += ` (+${this.expandedCount} linked)`;
    }
    statsLabel += ` | ${words.toLocaleString()} words | ~${tokens.toLocaleString()} tokens`;
    this.statsEl.createSpan({ text: statsLabel });

    if (totalSecrets > 0) {
      const warn = this.statsEl.createSpan({
        text: (isPro && this.plugin.settings.redactSecrets) ? `${totalSecrets} secret(s) redacted` : `Warning: ${totalSecrets} secret(s) detected`,
        cls: 'acmb-secret-warn'
      });
      warn.setAttr('title', 'Detected possible API keys inside bundled notes.');
    }

    this.renderNoteChecklist(this.noteCount);
    this.previewEl.value = this.bundleText || (this.allCandidates.length ? 'All notes unchecked. Tick at least one note above.' : 'No Markdown notes found for this scope.');

    if (this.graphCapped) {
      this.hintEl.setText(`Graph expansion capped at ${CONFIG.MAX_GRAPH_NOTES} notes to keep Obsidian fast. Lower hop depth or untick noisy notes above.`);
    } else if (this.truncated) {
      this.hintEl.setText(`Free tier capped at ${CONFIG.FREE_MAX_NOTES} notes. Activate Pro (${CONFIG.PRICE_LABEL}) in plugin settings for unlimited vault bundles, XML tags, multi-hop [[wikilink]] and backlink expansion, and secret redaction.`);
    } else if (!isPro) {
      this.hintEl.setText(`Upgrade to Pro Lifetime (${CONFIG.PRICE_LABEL}) in plugin settings to unlock unlimited notes, XML tags, multi-hop [[wikilink]] and backlink expansion, and API key redaction.`);
    } else {
      this.hintEl.setText('All processing stays 100% local on your device.');
    }
  }

  async saveBundleToVault() {
    if (!this.bundleText) {
      new Notice('Nothing to save yet.');
      return;
    }
    const folder = (this.plugin.settings.exportFolder || 'AI Bundles').replace(/^\/+|\/+$/g, '');
    const exists = this.app.vault.getAbstractFileByPath(folder);
    if (!exists) {
      await this.app.vault.createFolder(folder);
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outPath = `${folder}/bundle-${stamp}.md`;
    await this.app.vault.create(outPath, this.bundleText);
    new Notice(`Saved bundle to ${outPath}`);
    await this.maybeShowReviewNudge();
  }

  onClose() {
    this.contentEl.empty();
  }
}

class AiContextSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'AI Context and Markdown Bundle Exporter' });

    const isPro = this.plugin.settings.proActive;

    new Setting(containerEl)
      .setName('Pro Lifetime License')
      .setDesc(
        isPro
          ? `Active (${maskKey(this.plugin.settings.licenseKey)}) - Unlimited notes, XML tags, multi-hop [[wikilink]] and backlink expansion, secret redaction, and vault save unlocked.`
          : `Unlock unlimited notes per bundle, multi-hop [[wikilink]] and backlink expansion, XML prompt tags, secret redaction, and saving .md bundles (${CONFIG.PRICE_LABEL}).`
      )
      .addButton((btn) => {
        if (isPro) {
          btn.setButtonText('Deactivate License').onClick(async () => {
            await this.plugin.deactivateLicense();
            this.display();
          });
        } else {
          btn.setButtonText('Get Pro Key ($15)').setCta().onClick(() => {
            window.open(CONFIG.DODO_CHECKOUT_URL, '_blank');
          });
        }
      });

    if (!isPro) {
      let keyInput = '';
      new Setting(containerEl)
        .setName('Activate Dodo Payments License Key')
        .setDesc('Enter the license key from your purchase email.')
        .addText((t) => {
          t.setPlaceholder('Paste license key...').onChange((v) => { keyInput = v; });
        })
        .addButton((btn) => {
          btn.setButtonText('Activate').setCta().onClick(async () => {
            const res = await this.plugin.activateLicense(keyInput);
            new Notice(res.message);
            if (res.ok) this.display();
          });
        });
    }

    new Setting(containerEl)
      .setName('Default wikilink hop depth (Pro)')
      .setDesc('Default traversal depth (1-3 levels) when [[wikilink]] expansion is enabled.')
      .addDropdown((dd) => {
        dd.addOption('1', '1 level');
        dd.addOption('2', '2 levels');
        dd.addOption('3', '3 levels');
        const currentDepth = Math.min(3, Math.max(1, Number(this.plugin.settings.linkDepth) || 1));
        dd.setValue(String(currentDepth));
        dd.onChange(async (val) => {
          this.plugin.settings.linkDepth = Math.min(3, Math.max(1, Number(val) || 1));
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('Default export folder (Pro)')
      .setDesc('Where saved bundle .md files are created inside your vault.')
      .addText((t) => {
        t.setValue(this.plugin.settings.exportFolder).onChange(async (val) => {
          this.plugin.settings.exportFolder = val.trim() || 'AI Bundles';
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('Feedback and reviews')
      .setDesc('Found a bug or have a feature request? Share feedback or rate the plugin.')
      .addButton((btn) => {
        btn.setButtonText('Rate / Review Us').onClick(() => {
          window.open(CONFIG.FEEDBACK_URL, '_blank');
        });
      });
  }
}

module.exports = class AiContextBundlePlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.addRibbonIcon('layers', 'Export AI Context Bundle', () => {
      new BundleModal(this.app, this, 'folder').open();
    });

    this.addCommand({
      id: 'open-ai-context-bundle',
      name: 'Open AI Context Bundle Exporter',
      callback: () => new BundleModal(this.app, this, 'folder').open()
    });

    this.addCommand({
      id: 'export-active-note-bundle',
      name: 'Export active note as AI context',
      callback: () => new BundleModal(this.app, this, 'active').open()
    });

    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (file instanceof TFolder) {
          menu.addItem((item) => {
            item
              .setTitle('Export folder as AI context bundle')
              .setIcon('layers')
              .onClick(() => new BundleModal(this.app, this, 'folder', file.path).open());
          });
        }
      })
    );

    this.addSettingTab(new AiContextSettingTab(this.app, this));
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async activateLicense(rawKey) {
    const key = String(rawKey || '').trim();
    if (!key) return { ok: false, message: 'Enter your license key first.' };
    if (CONFIG.DODO_PRODUCT_ID.includes('REPLACE_WITH_')) {
      return { ok: false, message: 'Dodo Product ID is not configured yet in main.js.' };
    }
    try {
      const resp = await requestUrl({
        url: `${CONFIG.DODO_API_BASE}/licenses/activate`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ license_key: key, name: 'Obsidian Vault Plugin' }),
        throw: false
      });
      const data = resp.json || {};
      if (resp.status < 200 || resp.status >= 300) {
        if (resp.status === 404) return { ok: false, message: 'License key not found.' };
        if (resp.status === 403) return { ok: false, message: 'License key disabled or expired.' };
        if (resp.status === 422) return { ok: false, message: 'Activation limit reached.' };
        return { ok: false, message: data.message || `Activation failed (HTTP ${resp.status}).` };
      }
      if (data.product && data.product.product_id && data.product.product_id !== CONFIG.DODO_PRODUCT_ID) {
        return { ok: false, message: 'This key belongs to a different Yuktix Labs product.' };
      }
      this.settings.licenseKey = key;
      this.settings.instanceId = data.id || data.license_key_instance_id || '';
      this.settings.proActive = true;
      await this.saveSettings();
      return { ok: true, message: 'Pro Lifetime activated! All features unlocked.' };
    } catch (e) {
      return { ok: false, message: `Network error: ${e.message || e}` };
    }
  }

  async deactivateLicense() {
    if (this.settings.licenseKey && this.settings.instanceId) {
      try {
        await requestUrl({
          url: `${CONFIG.DODO_API_BASE}/licenses/deactivate`,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            license_key: this.settings.licenseKey,
            license_key_instance_id: this.settings.instanceId
          }),
          throw: false
        });
      } catch (e) {}
    }
    this.settings.licenseKey = '';
    this.settings.instanceId = '';
    this.settings.proActive = false;
    await this.saveSettings();
    new Notice('License deactivated.');
  }
};
