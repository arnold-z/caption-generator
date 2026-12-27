# Live English Captions for Firefox

English captions for videos on YouTube, X, Instagram and other sites, in a floating box. Speech is recognised and translated on your Mac. No audio is sent anywhere.

## Start

1. **Start the helper.** In Terminal:

   ```
   cd ~/repos/firefox-caption-generator
   ./start.command
   ```

   The first run installs what it needs and downloads a speech model (about 0.5 to 3 GB, depending on your Mac). Wait for `Ready`, and leave the window open while you watch.

2. **Load the extension.** In Firefox, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and pick `extension/manifest.json`.

3. **Reload any video tabs that were already open**, play a video, and click the blue captions button in the toolbar (it may be under the puzzle-piece menu), or press **Alt+Shift+C** (Option+Shift+C).

Firefox removes temporary add-ons when it quits. See "Keep it installed" below.

## The caption box

- Drag it by its top bar and resize it from the bottom-right corner. Its place and size are remembered.
- **A− / A+** change the text size. **✕** turns captions off for that tab.
- Text in *italics* is a rough version that will be corrected in a moment. You'll mostly see it on live streams.
- If the language is guessed wrong, choose it from the menu. That also makes short clips more accurate.

## Speed

Players download audio before you hear it. The extension reads that downloaded audio, so captions are usually ready before the words are spoken. You wait only for the first line after pressing play or skipping, and on live streams, where there is little or nothing downloaded ahead.

The helper picks a model from your chip and memory, times it, and drops to a smaller one if it's too slow. To choose yourself:

```
./start.command --model small     # fastest: base, small
./start.command --model large     # most accurate: medium, large
```

## Limits

- Copy-protected video (Netflix, Disney+ and similar) can't be read.
- Video calls and other direct live connections aren't supported.
- Some sites make the bare video fullscreen instead of the player around it. The box still shows there, but its buttons can't be clicked; use the keyboard shortcut.
- Song lyrics, heavy background music and people talking over each other give poor results.

## Keep it installed

Regular Firefox only keeps add-ons signed by Mozilla. Signing one for private use is free and automated:

1. Create API credentials at https://addons.mozilla.org/developers/addon/api/key/
2. Run this, then open the `.xpi` file it makes in Firefox:

   ```
   npx web-ext sign --channel unlisted --source-dir extension --api-key YOUR_ISSUER --api-secret YOUR_SECRET
   ```

Or use Firefox Developer Edition: set `xpinstall.signatures.required` to `false` in `about:config`, zip the *contents* of `extension/`, and install that file from `about:addons`.

## How it's built

| File | Job |
|---|---|
| `extension/hook.js` | Copies audio as the site's player downloads it |
| `extension/demux.js` | Splits it into pieces with their position in the video |
| `extension/capture.js` | Finds the video being watched and shows captions on time |
| `extension/background.js` | Decodes the audio and talks to the helper |
| `extension/overlay.js` | The floating box |
| `helper/speech.py` | Finds speech and pauses, decides what to caption next |
| `helper/engine.py` | Whisper on the Mac's GPU |
| `helper/server.py` | Local connection on `127.0.0.1:47811`; only accepts Firefox extensions |

`helper/silero_vad.onnx` is the Silero voice detector (MIT licence, github.com/snakers4/silero-vad).
