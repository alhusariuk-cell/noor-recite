# Noor Recite نور تلاوة

An [Even Realities G2](https://www.evenrealities.com/) smart glasses plugin that listens to your Quran recitation, identifies the ayah being recited, and displays it on the glasses in the traditional Madani Mushaf layout — automatically, in real time.

## How It Works

```
G2 Glasses mic captures audio
        ↓
PCM audio streamed to plugin (sliding 4s window, 2s overlap)
        ↓
Audio sent to Groq Whisper API for Arabic transcription
        ↓
Transcript matched against 6,236-ayah corpus (containment scoring)
        ↓
Matched ayah located on Mushaf page → rendered in UthmanicHafs font
        ↓
Ayah-centred display pushed to G2 glasses (highlighted in white, context dimmed)
```

## Features

- **Automatic ayah detection** — recite naturally; the plugin identifies the ayah without any manual input
- **Ayah-centred display** — the matched ayah is centred on screen and highlighted in white; surrounding context lines are dimmed
- **Full offline corpus** — all 6,236 ayahs are bundled inside the `.ehpk` package; no network fetch required for matching
- **UthmanicHafs font** — the standard Quranic typeface, bundled locally
- **Mushaf layout** — ayahs are displayed in their authentic Madani Mushaf page layout
- **Surah picker** — companion app shows all 114 surahs; tap to set the current surah context for faster matching
- **Configurable settings** — adjust chunk duration (2–5 s) and match threshold via the companion app
- **Live log** — the Log tab shows every transcript and match result in real time for diagnostics

## Companion App

The companion app (phone) provides:

| Tab | Purpose |
|---|---|
| **Surah** | Scrollable list of all 114 surahs; tap to set recitation context |
| **Settings** | Groq API key, chunk duration (2/3/4/5 s), match threshold |
| **Log** | Real-time log of audio chunks, transcripts, and match results |

Status indicators show Plugin connection, Corpus readiness, Microphone state, and last Groq API result.

## Requirements

- Even Realities G2 smart glasses
- A [Groq API key](https://console.groq.com/) (free tier is sufficient) — enter it in the Settings tab

## Matching Algorithm

Transcripts from Groq Whisper are matched against the corpus using a **containment score**: the fraction of transcript words that appear in a corpus ayah. This handles partial recitations correctly — reciting 3 words of an 8-word ayah scores 1.0 if all 3 words match, rather than being penalised for the unrecited words.

Both the corpus and the transcript are normalised before comparison (diacritics stripped, alef variants unified). The original diacritic text is preserved separately for display and future tajweed error detection.

## Display Layout

```
┌──────────────────────────────────────────────────────────────────────────┐
│  col_a (200×100)  │  col_b (200×100)                                     │
│                                                                           │
│  ← context line (dimmed #666) ─────────────────────────────────────── →  │
│  ← context line (dimmed #666) ─────────────────────────────────────── →  │
│  ← MATCHED AYAH LINE (bright #fff) ────────────────────────────────── →  │
│  ← MATCHED AYAH LINE (bright #fff) ────────────────────────────────── →  │
│  ← context line (dimmed #666) ─────────────────────────────────────── →  │
│                                                                           │
├──────────────────────────────────────────────────────────────────────────┤
│  col_c (200×100)  │  col_d (200×100)                                     │
│                                                                           │
│  footer: surah name · ayah ref · page number                             │
└──────────────────────────────────────────────────────────────────────────┘
```

The 400×200 px canvas is rendered on the phone and sliced into 4 × 200×100 px quadrant tiles sent simultaneously to the G2.

## Tech Stack

- TypeScript + Vite
- Even Realities G2 SDK (`@evenrealities/even_hub_sdk`)
- [Groq Whisper API](https://console.groq.com/) for Arabic speech-to-text
- HTML5 Canvas for Arabic text rendering
- UthmanicHafs font (bundled locally)
- Madani Mushaf layout data from [zonetecde/mushaf-layout](https://github.com/zonetecde/mushaf-layout) (MIT)

## Getting Started

```bash
npm install
npm run build
npx evenhub pack app.json dist -o noor-recite.ehpk
```

1. Sideload `noor-recite.ehpk` via the Even Realities companion app
2. Open the plugin → go to **Settings** tab → enter your Groq API key
3. Select a surah from the **Surah** tab
4. Tap **Start Reciting** → recite → the matched ayah appears on your glasses

## Project Structure

```
src/
  main.ts           # G2 plugin — audio capture, Groq API, matching, rendering
  corpus-data.ts    # Bundled 6,236-ayah corpus (generated from quran-corpus.json)
index.html          # Companion UI — surah picker, settings, log
public/
  mushaf/           # 604 Madani Mushaf page JSON files (bundled, offline)
  fonts/            # UthmanicHafs.woff2 (bundled, offline)
app.json            # Even Hub manifest
```

## Credits

- **Quran layout data**: [zonetecde/mushaf-layout](https://github.com/zonetecde/mushaf-layout) (MIT)
- **Arabic font**: UthmanicHafs — the standard Quranic typeface
- **Speech recognition**: [Groq Whisper](https://console.groq.com/) (whisper-large-v3-turbo)
- **SDK**: [Even Realities Even Hub SDK](https://hub.evenrealities.com/docs)

---

## Contributing

Contributions are welcome and appreciated. This project is part of a broader effort to make Quranic tools accessible on wearable devices — any improvement, however small, is meaningful.

### How to contribute

1. **Fork** the repository on GitHub
2. **Create a branch** for your feature or fix: `git checkout -b feature/your-feature-name`
3. **Make your changes** and commit with a clear message
4. **Push** to your fork and open a **Pull Request**

### Ideas for contributions

- Bug fixes and stability improvements
- **Tajweed error detection** — compare recitation against the diacritic corpus to identify mispronunciations (the diacritic text is already preserved in the corpus for this purpose)
- Improved Arabic matching using phonetic distance metrics
- Support for offline transcription (on-device Whisper)
- Word-by-word highlighting on the G2 display
- Support for additional reciters or recitation styles
- Documentation and translations

### Guidelines

- Keep changes focused — one feature or fix per pull request
- Test on a physical G2 device if possible, or describe your testing approach
- Respect the existing code style (TypeScript, no external runtime dependencies)
- All contributions must be compatible with the **GNU General Public License v3**

### Reporting issues

Please open a [GitHub Issue](../../issues) with a clear description of the problem, steps to reproduce, and your G2 firmware version and Even Hub app version. Including a screenshot of the Log tab is especially helpful for recognition issues.

---

## License

This project is licensed under the **GNU General Public License v3.0** — see the [LICENSE](LICENSE) file for details.

Any derivative work must also be distributed under GPL v3 and must make its source code available.
