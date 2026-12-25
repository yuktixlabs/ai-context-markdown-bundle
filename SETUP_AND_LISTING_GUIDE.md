# Setup & Obsidian Community Plugin Publishing Guide

## 1. Create Dodo Payments Product ($15 once)
- **Product Name:** `AI Context & Markdown Bundle Exporter — Pro Lifetime`
- **Price:** `$15.00 USD` (One-time, License Key **ON**, 5 activations, Never expire)
- **Product ID (already wired into `main.js`):** `pdt_0Nuqw15g3GzSZyzWXkB15`
- **Checkout URL:** `https://checkout.dodopayments.com/buy/pdt_0Nuqw15g3GzSZyzWXkB15?quantity=1`

## 2. Publish via GitHub (100% Browser — Zero Build Step!)
1. Create a public GitHub repository: `yuktixlabs/ai-context-markdown-bundle`.
2. Upload all files from this ZIP (`manifest.json`, `main.js`, `styles.css`, `versions.json`, `README.md`, `LICENSE`).
3. Create a **GitHub Release** with exact tag **`1.0.0`** (no `v` prefix!) and attach **`manifest.json`**, **`main.js`**, and **`styles.css`** as release assets.
4. Fork **`obsidianmd/obsidian-releases`** → add this entry to `community-plugins.json` (in alphabetical order by `id`):
```json
  {
    "id": "ai-context-markdown-bundle",
    "name": "AI Context & Markdown Bundle Exporter",
    "author": "Yuktix Labs",
    "description": "Bundle notes, folders, and [[wikilinks]] into one token-counted Markdown or XML prompt for ChatGPT, Claude, and Gemini — 100% locally with API secret redaction.",
    "repo": "yuktixlabs/ai-context-markdown-bundle"
  }
```
5. Open a Pull Request — Obsidian's automated bot checks your manifest, release tag, and license automatically!
