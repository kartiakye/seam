# Seam: song transition editor

A web app for building DJ-style transitions between your own songs. Transitions are planned
ahead, saved with the playlist and rendered live when it plays. Your audio files are never changed.

## Playlist

- Upload songs (MP3, M4A, WAV, FLAC, OGG). Each one is analysed for a 3-band waveform, BPM and beat
  grid (with a confidence score), key (shown as a Camelot code like 8A), loudness (LUFS), and per-bar
  energy and phrase boundaries.
- Each row shows BPM and key. A red **!** means the song has no clear beat grid, so its transitions are
  short crossfades instead of beat-matched ones.
- A chip between two songs shows the transition (**Auto** or **Custom**) and its length.
  Click it to edit.
- **Mix** switch: off plays the songs back to back with no gap; on brings the saved transitions back.
- **Smart Reorder** re-sequences the playlist by tempo, key and energy (the first song stays first).
  **Energy arc** orders it to warm up, peak in the middle and wind down. **Undo reorder** puts it back.
- **✎ Build set**: type the set in plain English ("start with love me jeje, then cruel summer, and
  finally kolaveri"). Seam matches each song in your library as you type (typos and "D.K." vs "dk"
  are fine); anything it can't find, **Find on Audius** fetches. Options: order as an energy arc,
  radio edits, add to the end instead of replacing.
- **Radio edits**: each song leaves after its first chorus instead of its last, echoing out unless
  the two songs blend cleanly (same key, no vocals on vocals). Shorter, punchier sets.
- **Shuffle** plays a new order using Auto transitions only. **⏭** skips to the next song (during a
  transition it jumps to just after it).

## AI stems, live decks and loops

**AI stems.** With **AI stems** on (in the library), every song in your playlist is split in the
background into drums, bass, vocals and other by Meta's open-source
[HTDemucs](https://github.com/facebookresearch/demucs) model (MIT licence), running in your browser with
[ONNX Runtime Web](https://onnxruntime.ai) (WebGPU where the browser has it, otherwise WebAssembly). The
ONNX export is [timcsy/demucs-web](https://github.com/timcsy/demucs-web) (MIT), whose code is vendored in
`js/demucs-*.js`. The 172 MB model downloads once from Hugging Face and is kept in the browser; each
song's split is stored in the browser too, so it happens once. Until a song's AI stems are ready, stem
transitions and the stem preview use the quick built-in signal split. "Other" is always the song minus
the AI's drums, bass and vocals, so the four stems add back up to the song exactly.

How this compares with VirtualDJ: VirtualDJ's Stems 2.0 runs its own trained models (shipped as encrypted
Core ML files, `model3.mlmodelc` and `model4.mlmodelc`), so they can't be reused. Seam uses the best
open model instead and, like VirtualDJ, splits ahead of time so playback stays real-time.

**Live decks.** While a mix or transition plays, two decks show scrolling waveforms around a fixed
playhead: coloured by frequency (bass red, mids green, highs blue), or by stem once a song has AI stems
(drums yellow, bass red, vocals green, other blue). Beat and bar lines scroll with each song, so
beat-matched songs visibly lock together; the mix window, BPM (with any tempo change), key, time left
and a beat counter are shown. Songs alternate between Deck 1 and Deck 2; the next song waits parked at
the point it comes in from.

**Mixing on the decks.** Open a transition (tap its chip in the playlist) and the decks show its two
songs lined up, beat grids and all, with the transition window marked on both. Drag Deck 1's yellow
window to move where A leaves, Deck 2's to move where B comes in (both snap to the beat), and drag a
window's right edge to make it longer or shorter (1 to 16 bars). Drag anywhere else to scrub, tap to
play from that spot. The bar above the decks steps between transitions, sets the length and style
(including the stem moves), previews, undoes and saves. Under it sit the transition's six moves,
**Volume, EQ, Filter, Effects, Loop and Stems**: tap one to pick its style (every fade, filter sweep,
echo, loop and stem swap), or **Customize** to draw its curves over the window in a curves view that
opens right there. **Tempo match** and the **⋯** menu (play the mix from here, favourite) are there
too. The old editor waveform below is gone; only its header (the DJ's reasoning) stays.

**Overview.** A slim strip at the top of the decks shows both whole songs, with the mix windows in
yellow, the parts the mix skips dimmed, and where each song is now. Tap anywhere to play from there,
drag to scrub. While the mix plays, tap or drag a deck to jump through the mix.

**Deck controls.** The decks sit at the top of the page while a mix plays. **SYNC** on a deck
matches that song's tempo to the other deck (half or double time where that's closer, key unchanged);
**Auto sync** on the decks bar makes every next song follow the tempo of the one playing; **− / +**
nudge a deck by 0.5 BPM (with Auto sync on, the whole mix follows). Four **stem pads** per deck: tap
to mute or unmute drums, bass, vocals or other, drag across a pad to set its level, or use
**Acapella**, **Instr.** and **All**. You can set the next song's stems before it comes in. A deck
with stems changed plays as four stems the whole way through (AI stems once that song is split, the
quick split until then), split a few seconds ahead in chunks that join seamlessly.

**Live loops.** While a song plays on its own, tap **1, 2, 4, 8 or 16** to loop that many beats from
the next beat (with Beat sync, at the synced tempo, key kept). Tap another size to resize it on the next
beat; **Exit loop** carries on from the loop's end at the end of the current pass, and the rest of the
mix follows on.

## Find music

The **Find music** tab picks songs from [Audius](https://audius.co), an open music platform whose public
API lets apps stream artists' tracks (under Audius's Open Music License; artists can opt out). Search by
artist, song or vibe, browse what's trending by genre, or tick **Near my tempo** to see only songs within
about 6% of the last song in your playlist. **▶** listens first; **+ Add** downloads the song into this
browser, analyses it like an upload and puts it at the end of the playlist; **Add top 5** does five at once.
Each Audius song links back to its page so the artist is credited.

SoundCloud, Spotify and Apple Music aren't options: none of them let a web app get at the audio to
beat-match and mix it (SoundCloud's API rules rule out mixing its tracks outside its partner DJ apps).

You can also add a whole folder of songs with **+ Folder**, or drop a folder anywhere on the page.

## AI DJ

**✦ AI DJ** mixes on phrases: song A's window is the last 16 bars (32 when both sides are
instrumental) of one of its 32-bar phrases, and song B comes in on beat 1 of its first phrase, so as
A's phrase ends, B's second phrase begins. Seam finds the 32-bar grid from where the sound changes.
It scores the options with the research from
[AI-DJ-Mixing-System](https://github.com/kckDeepak/AI-DJ-Mixing-System) (MIT), on Seam's own analysis:

- **Mix points are typed moments in A**: a breakdown starting, a build before a drop, the end of a
  verse, the end of a chorus, on a phrase boundary. B comes in there and A is gone by the end of the
  overlap.
- **Each point is scored out of 100** with their rules: vocals ±20 (A singing over B's opening
  vocals −20, both instrumental +15), energy ±15 (building +15), keys ±10, tempo ±5, and a bonus for
  the point type (breakdown +10, pre-drop +8, verse end +5, chorus end +3). Their hand-marked mixes sit
  51–72% of the way into a song, so points there score higher.
- **Overlap length** follows their dynamic overlap: 8 s, longer for matching keys or a tempo gap,
  shorter for clashing keys, 4–16 s, rounded to a 2-, 4-, 8- or 16-bar phrase.
- **Clean moves with stems**: drums and bass swap on the middle downbeat (Stem swap) by default, a
  vocal swap when both songs sing, B's drums first under A's breakdown, a filter build into a drop,
  and their 3 s echo out on key clashes or tempos too far apart. Vocals come from the AI vocal stem.
- **Big tempo gaps are beat-matched** the way a DJ rides the pitch fader: the incoming song is sped
  up or slowed to the outgoing song's tempo for the window (up to a third, using half or double time
  where closer, key unchanged), then eases back to its own tempo slowly, over 16 beats for a nudge and
  up to 64 beats (about half a minute) for a 25%+ jump, so nobody hears it.
- **Songs that can't be beat-matched** (no steady beat at all, or more than a third apart) get a **stem
  handover** over the same dynamic overlap: A's drums and bass leave before B's arrive, so two beats
  never play over each other, then the vocals swap; on a key clash A echoes out.
- **Better tempo detection**: Seam tries the strongest tempo candidates and their half, double, 2/3
  and 3/2 relatives and keeps the one the song holds to best, so songs with busy percussion (tabla,
  dhol, shakers) get a real grid and can be beat-matched. Songs are re-checked once automatically;
  a grid you fixed by hand is kept.
- It re-plans every transition, including ones you made; **Undo DJ** brings them back.

How the earlier rules-based DJ worked (still used for Radio edits):

1. **It reads each song's structure.** Using the per-bar energy, bass, mids and onset density, it splits the
   song at 8-bar phrase boundaries where the sound changes, and labels the parts: intro, build, drop,
   groove, breakdown, outro. Parts with strong mids are flagged as likely vocals.
2. **It finds mix points like a DJ.** Candidates sit on phrase boundaries (as in cue-point research,
   Zehren et al. 2020). The rules prefer A's outro over B's intro, B's drop landing as A leaves, letting A
   play out, and they avoid vocals over vocals, drop over drop and clashing keys.
3. **It picks a technique** for each situation: a long blend for outro into intro, a filter build or noise
   riser when energy rises, a cut on the one for drop to drop, echo or reverb out when keys clash.
4. **Claude makes the final call.** In the hosted app, Claude sees both songs' structure and the
   best-scored candidates for every pair, picks one and a technique for each, keeps the set's energy flowing,
   and says why. It runs on the viewer's own Claude account and asks once before the first use. Where
   Claude isn't available (another host, or declined) the rules plan on their own.

5. **Vocals come from the AI vocal stem** once a song has AI stems, instead of guessing from the mids,
   so "never stack two vocals" works on real singing.
6. **Kicks are phase-aligned.** After placing B, Seam cross-correlates the two songs' bass hits through
   the window and nudges B's entry by up to 60 ms so the kicks land together (shown next to Tempo match).

Ideas 5, 6, radio edits, energy-arc ordering and the text set builder come from
[AI-DJ-Mixing-System](https://github.com/kckDeepak/AI-DJ-Mixing-System) (MIT), rebuilt to run in the
browser with no API keys.

DJ-planned chips are marked **✦**; hover one (or open it) to read why. **Undo DJ** puts the previous
transitions back. Editing a DJ transition and saving it makes it yours.

**Phrase mixing.** Songs are built in 16- and 32-beat phrases (4 and 8 bars). The DJ finds each
song's phrase grid (where the arrangement changes, which also catches pickups that shift it off the
first bar) and its choruses. A leaves at the end of a chorus: the overlap is exactly one phrase, 16 or
32 beats, starting on beat 1 of a phrase and ending on the downbeat where the chorus finishes.

**Where B comes in.** The DJ brings the next song in at its intro, or so the mix ends just as its
first verse starts. It never comes in on B's chorus or drop; those play after the hand-over.

**It learns your style.** Every transition you make or edit by hand is an example. The DJ remembers
where in A you leave (even if you cut a song early), where in B you come in, how many bars you mix and
which ingredients you use. It then prefers mix points like yours and copies the ingredients of your
most similar transition (shown as *Your style*). Claude sees your examples too. The DJ keeps the
transitions you made in the current playlist and plans only the rest. To clear what it learned, use
**⋯ → Forget my style**.

## A transition

Five ingredients, each set to one style:

| Ingredient | Styles |
|---|---|
| Volume | Smooth crossfade, Overlap, Fade in fade out, Cut in fade out, Fade in cut out, Center cut, Crossfade, Fade in fast out |
| EQ (3-band kill: <200 Hz, 200 Hz–2.5 kHz, >2.5 kHz) | Center / End / Start bass swap, 3-band fade, Quick / Long bass cut, Start fade out, Bass fade out, None |
| Filter (resonant low/high-pass) | Low/high pass in, out and combinations, High pass half out, Noise out end (white-noise riser), None |
| Effects (outgoing song only) | Reverb out center / cut end / out end, Delay ½ and ¾, Echo ½ ¾ 1 (cut or out), None |
| Loop (outgoing song) | 1, 2, 4, 8, 16-beat loop, Loop halving, None |

- There are no preset buttons: pick **Auto**, or set each ingredient yourself. (The AI DJ keeps a few built-in recipes for when it hasn't learned your style yet.)
  Choosing one keeps the position and length. **Auto** resets everything (position, length and styles)
  from both songs' analysis.
- **Customize** in an ingredient's sheet lets you drag its curves. Points snap to beats and the midpoint
  (hold Alt for free), double-click adds a point, double- or right-click removes one, and each segment
  can be eased or straight. Choosing a new style drops that ingredient's hand-drawn curves.
- **Length**: 1, 2, 4, 8, 12 or 16 bars. Drag either waveform to move it (snaps to beats), or nudge it
  10 ms at a time.
- **Tempo match**: during the window the incoming song is time-stretched to the outgoing song's tempo
  without changing its key, then eases back to its own tempo over 16 beats. Songs more than 10% apart
  are never stretched; they get a short crossfade.
- Edits apply to a draft: **Save** keeps them, **✕** asks before discarding. **Undo** (⌘Z) steps back.

## Playback

Two decks, each: pitch-locked stretch / loop → 3-band isolator → resonant filters → effect send →
volume → loudness match (to −11 LUFS) → summed → limiter. All automation runs on the audio clock.

## Tests

Open `tests/` in the hosted app (or on a local server). It runs the spec's acceptance tests
against the real audio graph with an offline render, plus unit tests.

## Limits

- **YouTube / YT Music:** not supported. Their embedded player's audio can't be processed by a web page.
- **Beat and key detection are automatic and can be wrong.** Tempo detection struggles most with
  sustained chords and no drums. Fix it with **Fix grid** (BPM, ÷2 / ×2, grid shift) under each song.
- **The time-stretch is a simple one (WSOLA).** Under about 6% it is clean; near the 10% limit you may
  hear some smearing on sustained notes.
- Everything is stored in this browser (IndexedDB). Export / Import moves a mix as `.json`.
