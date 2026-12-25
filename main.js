/*
 * AI Context & Markdown Bundle Exporter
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
  PRICE_LABEL: '$15 once',
  DODO_API_BASE: 'https://live.dodopayments.com',
  DODO_PRODUCT_ID: 'pdt_0Nuqw15g3GzSZyzWXkB15',
  DODO_CHECKOUT_URL: 'https://checkout.dodopayments.com/buy/pdt_0Nuqw15g3GzSZyzWXkB15?quantity=1'
};

const DEFAULT_SETTINGS = {
  stripFrontmatter: true,
  outputFormat: 'markdown', // 'markdown' | 'xml'
  includeLinkedNotes: false,
  linkDepth: 1,
  redactSecrets: false,
  exportFolder: 'AI Bundles',
  licenseKey: '',
  instanceId: '',
  proActive: false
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

function escapeXmlAttr(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function maskKey(key) {
  if (!key || key.length < 8) return '';
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

class BundleModal extends Modal {
  constructor(app, plugin, initialScope, initialFolder) {
    super(app);
    this.plugin = plugin;
    this.scope = initialScope || 'folder'; // 'active' | 'folder' | 'vault'
    this.folderPath = initialFolder || '';
    this.bundleText = '';
    this.noteCount = 0;
    this.secretCount = 0;
    this.truncated = false;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('acmb-modal');

    const isPro = this.plugin.settings.proActive;

    const header = contentEl.createDiv({ cls: 'acmb-stats' });
    header.createSpan({ text: 'AI Context & Markdown Bundle' });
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

    new Setting(contentEl)
      .setName('Expand [[wikilinks]] (Pro)')
      .setDesc('Automatically include linked notes 1 hop deep.')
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
          await this.rebuild();
        });
      });

    new Setting(contentEl)
      .setName('Redact API keys & secrets (Pro)')
      .setDesc('Masks OpenAI, Anthropic, AWS, GitHub, Slack & Stripe keys.')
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

  collectFiles() {
    const activeFile = this.app.workspace.getActiveFile();
    const allMd = this.app.vault.getMarkdownFiles();
    const isPro = this.plugin.settings.proActive;
    let files = [];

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

    // Optional 1-hop wikilink expansion (Pro)
    if (isPro && this.plugin.settings.includeLinkedNotes) {
      const seen = new Set(files.map((f) => f.path));
      const cache = this.app.metadataCache;
      const snapshot = files.slice();
      for (const f of snapshot) {
        const meta = cache.getFileCache(f);
        if (!meta || !meta.links) continue;
        for (const link of meta.links) {
          const dest = cache.getFirstLinkpathDest(link.link, f.path);
          if (dest instanceof TFile && dest.extension === 'md' && !seen.has(dest.path)) {
            seen.add(dest.path);
            files.push(dest);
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

  async rebuild() {
    const files = this.collectFiles();
    const isPro = this.plugin.settings.proActive;
    const format = isPro ? this.plugin.settings.outputFormat : 'markdown';
    const chunks = [];
    let totalSecrets = 0;

    for (const file of files) {
      let body = await this.app.vault.cachedRead(file);
      if (this.plugin.settings.stripFrontmatter) {
        body = stripYamlFrontmatter(body);
      }
      body = body.trim();
      const found = countSecrets(body);
      totalSecrets += found;
      if (isPro && this.plugin.settings.redactSecrets && found > 0) {
        body = redactText(body).text;
      }

      if (format === 'xml') {
        chunks.push(`<document path="${escapeXmlAttr(file.path)}">\n${body}\n</document>`);
      } else {
        chunks.push(`# ${file.path}\n\n${body}`);
      }
    }

    this.noteCount = files.length;
    this.secretCount = totalSecrets;
    if (format === 'xml') {
      this.bundleText = chunks.length ? `<context>\n${chunks.join('\n\n')}\n</context>` : '';
    } else {
      this.bundleText = chunks.join('\n\n---\n\n');
    }

    const words = this.bundleText ? this.bundleText.split(/\s+/).filter(Boolean).length : 0;
    const tokens = estimateTokens(this.bundleText);

    this.statsEl.empty();
    this.statsEl.createSpan({ text: `${this.noteCount} notes • ${words.toLocaleString()} words • ~${tokens.toLocaleString()} tokens` });
    if (totalSecrets > 0) {
      const warn = this.statsEl.createSpan({
        text: (isPro && this.plugin.settings.redactSecrets) ? `🔒 ${totalSecrets} secret(s) redacted` : `⚠ ${totalSecrets} secret(s) detected`,
        cls: 'acmb-secret-warn'
      });
      warn.setAttr('title', 'Detected possible API keys inside bundled notes.');
    }

    this.previewEl.value = this.bundleText || 'No Markdown notes found for this scope.';

    if (this.truncated) {
      this.hintEl.setText(`Free tier capped at ${CONFIG.FREE_MAX_NOTES} notes. Activate Pro (${CONFIG.PRICE_LABEL}) in plugin settings for unlimited vault bundles, XML tags, [[wikilink]] expansion, and secret redaction.`);
    } else if (!isPro) {
      this.hintEl.setText(`Upgrade to Pro Lifetime (${CONFIG.PRICE_LABEL}) in plugin settings to unlock unlimited notes, XML tags, [[wikilink]] graph expansion, and API key redaction.`);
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
    containerEl.createEl('h2', { text: 'AI Context & Markdown Bundle Exporter' });

    const isPro = this.plugin.settings.proActive;

    new Setting(containerEl)
      .setName('Pro Lifetime License')
      .setDesc(
        isPro
          ? `Active (${maskKey(this.plugin.settings.licenseKey)}) — Unlimited notes, XML tags, [[wikilink]] expansion, secret redaction & vault save unlocked.`
          : `Unlock unlimited notes per bundle, [[wikilink]] expansion, XML prompt tags, secret redaction & saving .md bundles (${CONFIG.PRICE_LABEL}).`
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
      .setName('Default export folder (Pro)')
      .setDesc('Where saved bundle .md files are created inside your vault.')
      .addText((t) => {
        t.setValue(this.plugin.settings.exportFolder).onChange(async (val) => {
          this.plugin.settings.exportFolder = val.trim() || 'AI Bundles';
          await this.plugin.saveSettings();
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
