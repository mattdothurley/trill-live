# Trill live

A web app that records with an iPhone's microphone and detects NSW cicadas as it goes,
entirely on the phone: no server, no account, nothing uploaded. Recordings and detections
stay on the phone until you share them.

Open the app's page in Safari, then **Share → Add to Home Screen**. After the first visit
the app (about 46 MB) works offline.

- 15 NSW cicada species, using a trimmed version of Google's Perch 2 bird and animal sound
  model, run in the browser with LiteRT.js (WebAssembly).
- A species is reported when it scores above its threshold in 2 of 3 overlapping
  3-second windows; detections appear about 4 seconds after the sound.
- Keep the screen on while recording: iOS stops the microphone when the screen locks.

Detections are automatic and can be wrong, especially between species that sound alike.

## Licences

`data/features.tflite` and `data/prototypes.bin` are derived from Perch 2 (Google),
licensed under the Apache License 2.0; see `data/NOTICE.md`. `vendor/` holds LiteRT.js
(Google, Apache License 2.0).
