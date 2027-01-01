# Live English Captions for Firefox

English captions for videos on YouTube, X, Instagram and other sites, in a floating box. Speech is recognised and translated on your Mac. No audio is sent anywhere.

## Start

1. **Start the helper.** In Terminal:

   ```
   cd ~/repos/firefox-caption-generator
   ./start.command
   ```

   The first run installs what it needs and downloads a speech model (about 0.5 to 3 GB, depending on your Mac) and a 28 MB model that tells voices apart. Wait for `Ready`, and leave the window open while you watch.

2. **Load the extension.** In Firefox, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and pick `extension/manifest.json`.

3. **Reload any video tabs that were already open**, play a video, and click the blue captions button in the toolbar (it may be under the puzzle-piece menu), or press **Alt+Shift+C** (Option+Shift+C).

Firefox removes temporary add-ons when it quits. See "Keep it installed" below.

## The caption box

- Drag it by its top bar, and resize it from any edge or corner, like a window. Its place and size are remembered.
- **–** shrinks it to a small blue button. Drag that anywhere, and click it to bring the captions back, in fullscreen too. **Alt+Shift+M** (Option+Shift+M) does the same from the keyboard.
- **A− / A+** change the text size. **✕** turns captions off for that tab.
- Text in *italics* is a rough version that will be corrected in a moment. You'll mostly see it on live streams.
- If the language is guessed wrong, choose it from the menu. That also makes short clips more accurate.

## Who is speaking

Each line starts with a description of the voice: **Man**, **Woman** or **Child**, or **Speaker** when it isn't clear. When two voices fit the same description they become **Man 1** and **Man 2**, on earlier lines too. Each person keeps one colour, and a new speaker starts a new line.

- The label is a guess from how the voice sounds, so it can be wrong about a person.
- It works best with clear, separate voices. Very similar voices may be merged, and people talking over each other or loud music can add someone who isn't there.
- Replies shorter than about half a second may join the line before or have no label.
- On live streams, and right after you press play, the words appear first and the name follows.

Voices are only compared within one video. Nothing about them is saved.

## Japanese

Japanese is translated in two steps. Whisper large-v3-turbo writes down what was said, then PLaMo 3 Translate turns it into English. It works on whole sentences and sees the few lines before, the video's title and your list of names. That helps with subjects that Japanese leaves out and with words that sound alike. Two-step is off by default and is turned on with --japanese 2b.

The first start downloads about 4 GB for this. The model for other languages loads the first time you play one.

**Names.** Make a file called `names.txt` in this folder with one name per line. Changes apply right away:

```
中井亜美 = Ami Nakai
坂本花織 = Kaori Sakamoto
```

**Compare or adjust:**

```
./start.command --japanese 2b --log              # print the Japanese it heard above each translation
./start.command --japanese 0.8b    # smaller, faster translator
```

With `--log` you can tell a hearing mistake (the Japanese is wrong) from a translation mistake (only the English is wrong).

PLaMo is under the PLaMo Community License: free for personal and non-commercial use, while commercial use needs registration or a separate license. Its tokenizer runs code from the publisher's Hugging Face page (`pfnet`).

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
- In fullscreen, the box can't be clicked when the player is embedded from another site or uses Firefox's own video controls. The keyboard shortcuts still work there.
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
| `helper/japanese.py` | Joins Japanese sentences and translates them with context |
| `helper/speakers.py` | Tells voices apart and describes them |
| `helper/engine.py` | Whisper on the Mac's GPU |
| `helper/server.py` | Local connection on `127.0.0.1:47811`; only accepts Firefox extensions |

`helper/silero_vad.onnx` is the Silero voice detector (MIT licence, github.com/snakers4/silero-vad).

`helper/models/voice-kind.onnx` is CED-tiny, a sound classifier, and `voice-id.onnx` (downloaded on first start) is 3D-Speaker CAM++. Both come from the sherpa-onnx project: github.com/k2-fsa/sherpa-onnx.
