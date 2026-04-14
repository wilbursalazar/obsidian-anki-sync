# Obsidian Anki Sync plugin

This is an MVP Obsidian plugin scaffold that:

- creates **Basic** notes from strict `Q.` / `A.` pairs
- creates **Cloze** notes from `{...}` syntax inside paragraphs
- syncs to Anki via **AnkiConnect**
- updates existing notes instead of duplicating them
- appends a source link back to the note in Obsidian

## Commands

- Preview cards in current note
- Sync cards in current note to Anki
- Preview cards in vault
- Sync cards in vault to Anki

## Authoring syntax

### Basic

```text
Q. What was Ebionism?
A. The view that Christ was fully human and not fully divine.
```

### Cloze

```text
The {Ebionites} denied the full {divinity of Christ}.
```

This becomes:

```text
The {{c1::Ebionites}} denied the full {{c2::divinity of Christ}}.
```

## Development

1. Create a plugin folder in your vault:
   `.obsidian/plugins/obsidian-anki-sync`
2. Copy these files into it.
3. In that folder, run:

```bash
npm install
npm run build
```

4. Open Obsidian.
5. Enable Community Plugins.
6. Enable **Obsidian Anki Sync**.
7. Install and enable **AnkiConnect** in Anki.

## Notes

- The plugin is desktop-only because AnkiConnect runs locally.
- Stable IDs currently use `file-path + type + ordinal index`.
- Moving cards around in a note can change IDs. The next upgrade would be explicit IDs.
