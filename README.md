# Seam: song transition editor

A web app for building DJ-style transitions between your own songs. Transitions are planned
ahead, saved with the playlist and rendered live when it plays. Your audio files are never changed.

## Playlist

- Upload songs (MP3, M4A, WAV, FLAC, OGG). Each one is analysed for a 3-band waveform, BPM and beat
  grid (with a confidence score), key (shown by name and Camelot code, like Am 8A), loudness (LUFS), and per-bar
  energy and phrase boundaries.
- The beat is found from how 24 bands of the sound repeat through the whole song (`js/beat.js`), so swung,
  live or vocal-heavy songs get one too. Songs added before are listened to again once, in the background;
  a tempo or grid you set by hand is kept.
- Each row shows BPM and key. A red **!** means Seam found no steady beat, so its transitions are
  short crossfades instead of beat-matched ones. If AI stems are on, it tries once more on the drums alone.
- A chip between two songs shows the transition (**Auto** or **Custom**) and its length.
  Click it to edit.
- **Mix** switch: off plays the songs back to back with no gap; on brings the saved transitions back.
- **Smart Reorder** re-sequences the playlist from low to high energy, or with **Low to high** off, by
  tempo, key and energy (the first song stays first). **Undo reorder** puts it back.
- Each card shows the song's energy as ⚡1 to 10, an estimate you can click to correct. Going low to high the
  set never steps down; songs at the same level may trade places for a better fit in tempo, key and sound.
- **Shuffle** plays a new order using Auto transitions only. **⏭** skips to the next song (during a
  transition it jumps to just after it).

## The transition picker

For every two neighbouring songs, Seam builds many different transitions, plays each one through on
paper and offers the best three that differ. **Auto** takes the first; tap another to try it, then **Save**.

- **Options** (`js/picker.js`): where the first song leaves, where the next comes in, how long, and how
  (volume, EQ, filter, effect, loop, stems). The best of each kind is then fine-tuned for the pair.
- **Measured**, bar by bar: two voices at once, two basses, keys that rub, holes in the energy, a sung
  line cut off, whether a part ends and a new one starts, songs that sound too unlike to be cut together.
  With AI stems it hears the voices themselves; without them it guesses from the mids.
- **Learns** (`js/taste.js`): each save says "for this pair, this one over the others offered". A small
  network (30 measurements, 16 units, 1 score) learns from that in your browser and corrects the scores.
  It weighs little after a few saves. From 15 it must also guess saves it wasn't shown at least as well
  as the plain scores do, or it isn't used. **Forget** clears it. Nothing is sent anywhere.
- Transitions you already have stay as they are, unless they are Auto and a song's beat is found anew.

## Beat sync

**Beat sync** (the switch at the top) does what a DJ does with the pitch fader. Just before each mix, the song
that's playing eases to the next song's tempo, over 4 to 16 bars depending on how far it has to go, and
holds it until it's gone. The next song always plays at its own tempo, and beat sync never changes a song's key.

- When the tempos are far apart, the beats lock at another ratio: half or double time, or a triplet feel
  (3 beats against 2, or 4 against 3). 152 BPM into 102 needs only +0.7% as 3 against 2. Seam takes the
  ratio that changes the song least, prefers plain and half or double time, and never moves it more than 16%.
- It works on transitions set in bars and in seconds, and for straight swaps and pick-ups. If the two
  were placed off the beat, the song leaves up to half a beat earlier or later to land on the next one's bar line.
- Stop & restart is left alone, as the silence hides the change. So is any transition with **Tempo match** off,
  and any song without a clear beat: use **Grid** to set its tempo.

## Mixing ideas from your catalogue

**♫ Ideas** suggests what to play after any song in the playlist, from the song recommender's catalogue
(every song it has analysed). Pick the song and whether to keep the energy, lift it or cool it down. If
another song already follows, the ideas fit between the two.

- Ideas are ranked by how alike the songs sound, energy and mood, tempo (beat-matchable first) and key.
  Each one comes with a way to mix it, such as "Filter build, 8 bars".
- Songs already in your library have **+ Add here**. The rest link to where you can hear them; to mix
  one, add its audio file.
- **Smart Reorder** also puts songs that sound alike next to each other.
- Songs are recognised by file name, best as "Artist - Title".
- **A song that isn't in the catalogue is listened to.** Seam measures 90 seconds of it in this browser
  (once per song) and the server's model turns that into the same kind of fingerprint, energy and mood. So
  it gets sound matches as a playing song, and is suggested from your library like any other. These matches
  are close but less exact than the catalogue's own.

The catalogue and the model are on a small server, the recommender's `ideas-server`, and never reach the
browser: Seam asks a question and gets back up to 8 songs. It sends the names, BPM and keys of the songs in your
library, and for songs it measured, how loud each pitch band is over time. It never sends audio, and the server
stores nothing. The server's address is `LIVE` in `js/catalogue.js`; while that is empty the live site has no
Ideas button. Seam on this computer uses `http://127.0.0.1:8130`. If the server can't be reached, everything
else in Seam works as before.

## A transition

Seven ingredients, each set to one style:

| Ingredient | Styles |
|---|---|
| Volume | Stop then restart, Swap at the end, Swap halfway, Smooth crossfade, Overlap, Fade in fade out, Cut in fade out, Fade in cut out, Center cut, Crossfade, Fade in fast out |
| Chop (both songs) | Cuts a song in and out on the beat. A slider per song: Off, or a cut every 1, ½, ¼ or ⅛ beat. Customize draws how deep the cuts go |
| Filter (resonant low/high-pass) | Low/high pass in, out and combinations, High pass half out, Noise out end (white-noise riser), None |
| Reverb (both songs) | Reverb in, out and both, Wash at the end, None. Customize draws how much; a slider sets the room, ringing for 1 to 4 seconds |
| Effects (outgoing song only) | Echo the last beat, Short room, Off. Quiet, without bass, and gone within a second; set the amount, and the step for the echo |
| Loop (outgoing song) | Any length from ⅛ to 64 beats, starting on any beat of the mix, a set number of times or until the mix ends, and optionally halving as it goes |

- **Loop → Slide into the next song's key** slides the loop's pitch, over the mix, until it shares every note with the
  incoming song (the same Camelot number), by at most 6 semitones, and holds it there. The tempo doesn't change.
  If **Stems** is on, the drums keep their pitch and only the rest moves.
- **Volume → Hand the bass over** keeps to one song's bass at a time. It is what is left of the EQ card: the picker
  still chooses how the bass changes hands, and mixes saved with other EQ styles still play them.
- There are no preset buttons: pick **Auto**, or set each ingredient yourself.
  Choosing one keeps the position and length. **Auto** resets everything (position, length and styles)
  from both songs' analysis.
- **Customize** in an ingredient's sheet lets you drag its curves. Points snap to beats and the midpoint
  (hold Alt for free), double-click adds a point, double- or right-click removes one, and each segment
  can be eased or straight. Choosing a new style drops that ingredient's hand-drawn curves.
- **The decks** show one waveform per song, coloured by **Frequency** (bass red, mids green, highs blue)
  or by **Stems** (drums yellow, bass red, vocals green, the rest blue). Songs take Deck 1 and Deck 2 in
  turn. While the mix plays, the same decks scroll along.
- **Drums, Bass, Vocals, Other** on Deck 1 and Deck 2 switch that part of the song off or on, for the whole song in
  this mix, also while it plays. The waveform shows what is left. A **Stems** style in the transition works on top of it.
- **The marker**: click a waveform, the ruler, or either whole song on top to place it. **▶ Play** starts
  there and carries on through the set. While it plays, a click in the same places jumps there.
- **Zoom** with the slider, `+` and `-`, a pinch or ⌘-scroll, also while playing. **Fit** shows the whole transition.
- **Deck 3** plays part of any song on top, locked to the beat of the song under it, also through Beat
  sync. Add one with **Deck 3** in the library (while playing, it comes in on the next bar), then drag
  it, trim its ends, and switch its drums, bass, vocals and other parts on or off.
- **Loop windows**: with the mix stopped, tap a **Loop** length to loop the outgoing song from the marker
  (or from where the mix starts). It is saved with the transition. Drag either side of the green window for
  its length, or the window itself to choose what repeats. It snaps to beats, and to quarters when zoomed in.
- **Live loops**: while the mix plays, tap a length, or In and Out. ÷2, ×2, ‹ and › change
  it in time. `L` starts and leaves a 4-beat loop. During a transition the outgoing song
  loops while the next one keeps coming in; the loop is for that play only and isn't saved. The
  green window can be dragged as it goes round; the change is heard when you let go.
- **Beat** shows whether the drums are locked and whether both songs' 1s land together, with one tap to
  line them up. Pick the ratio, and how long the song before takes to ease over.
- The library folds away with the button at the top left or `[`.
- **Length**: drag either yellow edge to any length, on the decks or on the two whole songs on top (there it
  moves a beat at a time; hold Alt for free). The songs stay where they are. Drag
  either waveform to move it (snaps to beats), or nudge it 10 ms at a time.
- **Tempo**: the slider on each deck speeds that song up or slows it down, up to 20% either way, also while
  it plays. Click the BPM to type an exact one, or the percentage to go back. The key never changes. With
  Beat sync on, the outgoing song still eases to the next one, from and to the tempos you set.
- **Pitch**: tap the key on a deck (such as Am 8A) to move that song up to 12 semitones up or down, also while
  the mix plays. Its speed doesn't change. The setting belongs to the mix. Seam shows the key the song then
  plays in, and uses it to choose transitions, order songs and slide loops into key.
- **Tempo match**: during the window the incoming song is time-stretched to the outgoing song's tempo
  without changing its key, then eases back to its own tempo over 16 beats. Songs more than 10% apart
  are never stretched; they get a short crossfade.
- Edits apply to a draft: **Save** keeps them, **✕** asks before discarding. **Undo** (⌘Z) steps back.

## Playback

Two decks, each: pitch-locked stretch / loop → 3-band isolator → resonant filters → effect send →
chop → reverb send → volume → loudness match (to −11 LUFS, only ever turning a song down) → summed → limiter. All automation
runs on the audio clock.

Songs are kept exactly as you added them, byte for byte. Outside its transitions a song skips the EQ,
chop, filters, reverb and effects, and the limiter only acts when songs add up to more than full level, so a song on
its own keeps its own sound; only its volume may be lowered to match the others.

## Stems

With **AI stems** on, each song you add is split once, in your browser, in two steps:

1. **The voice**, by a model that does only that: Mel-Band RoFormer Duality, the smaller version by
   [Musetric](https://huggingface.co/musetric/mel-band-roformer-duality-student-onnx) (Apache-2.0).
2. **Drums, bass and the rest**, by Meta's [HTDemucs](https://github.com/facebookresearch/demucs), from the song
   without its voice, so there is little voice left to leak into them.

The models download once (about 400 MB). On phones, and where the graphics chip can't do 16-bit sums, HTDemucs does it
all (180 MB). The four stems always add up to the song exactly.

A song is split when you add it, and only then. When the last one is done the models shut down, and only the songs that
are open stay in memory. Songs without AI stems, or with older ones, have a **Split** button in the library. Songs and
stems are kept on disk, roughly 130 MB for a four-minute song; the library shows how much Seam uses, and **Remove all**
clears it.

## Tests

Open `tests/` in the hosted app (or on a local server). It runs the spec's acceptance tests
against the real audio graph with an offline render, plus unit tests.

## Limits

- **YouTube / YT Music:** not supported. Their embedded player's audio can't be processed by a web page.
- **Beat and key detection are automatic and can be wrong.** Tempo detection struggles most with
  sustained chords and no drums. Fix it with **Grid** (BPM, ÷2 / ×2, grid shift) under each song.
- **The time-stretch is a simple one (WSOLA).** Under about 6% it is clean; near the 10% limit you may
  hear some smearing on sustained notes.
- Everything is stored in this browser (IndexedDB). Export / Import moves a mix as `.json`.

## The Mac app

`mac/build.sh /Applications` makes `Seam.app` from this folder: the same Seam in a window of its own, with no
browser and, after the first song you add, no internet. It needs macOS 14 on Apple silicon or Intel and Apple's
command line tools, nothing else. Songs and mixes are kept in the app's own storage, apart from any browser's.

- `mac/main.swift`: the window, the menus, and Seam's files served to it.
- `mac/split.swift`, `mac/model.swift`: AI stems without the browser. The same two models as on the website, run
  on the graphics chip with Apple's MPSGraph.
- `Seam.app/Contents/MacOS/Seam --check <folder> <page> <script>` opens a page of a working copy inside the app and
  prints what the script returns, for example to run `tests/index.html` there.
