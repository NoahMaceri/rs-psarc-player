# Vendored binaries

Wwise audio inside Rocksmith PSARCs is encoded as `.wem` (Wwise/Vorbis).
Browsers can't play it directly. We use **vgmstream** to convert it to `.wav`,
which Tauri's WebView plays natively.

## Setup

Download the latest **vgmstream-cli Windows release** from
https://vgmstream.org/downloads (or the GitHub releases) and extract the
**entire archive** into this folder. After extraction it should look like:

```
vendor/
  vgmstream-cli.exe
  libvorbis.dll              <-- and several other DLLs
  libatrac9.dll
  ... (other DLLs that ship in the zip)
```

The DLLs need to live alongside `vgmstream-cli.exe`. Don't move them.

## Why vgmstream instead of ww2ogg + ReVorb

The original POC used `ww2ogg` + `ReVorb`. ww2ogg works fine but its output
has no granule positions, so seeking is unreliable. ReVorb fixes that, but
its old C code can't open files with spaces or dots in the path (e.g.
`02. Shame Shame_p\...`). vgmstream is one binary, actively maintained,
and outputs clean WAV that the browser plays without any post-processing.

## (Legacy) ww2ogg + ReVorb

These files are no longer used by the app but can be left here:

- `ww2ogg.exe`
- `packed_codebooks_aoTuV_603.bin`
- `ReVorb.exe`
