# Loop Chain

Plays the parts of a video you choose, in the order you choose. Mark several
A-B segments and the player jumps from the end of each one to the start of
the next, playing each segment as many times as you ask. Practise a dance
routine or a solo section by section, drill the hard lines of a lesson, or
watch only the scenes you care about.

## Use it

Open the **Loops** tab in the sidebar.

- **Mark start**, then **Mark end**, adds a segment from the first position to
  the second at the end of the list. The two presses may be in either order on
  the timeline: if you went back before pressing Mark end, the earlier
  position is the start. A segment needs at least 0.5 s; a shorter one is not
  added and the start stays marked, so you can press Mark end again later.
  Opening another file in between drops the start.
- **Play segments** plays the active segments in list order: playback jumps to
  the start of the first one, and from the end of each segment to the start of
  the next. **Repeat all** starts again from the first segment after the last;
  without it, playback pauses at the end of the last segment and stays there
  until you start the chain again (turn Play segments off and on, or
  double-click a segment).
- **The small timeline** shows the whole file with every segment and the
  playhead. Drag either end of a segment to move it.
- **The list**, one row per segment:
  - Drag a row to reorder the segments.
  - Click a time to type a new one (`1:15.5`, `75.5` or `1:01:15`).
  - Click **×1** to set how many times the segment plays before the next
    (1 to 99).
  - The **eye** switches a segment off: it keeps its place, is skipped, and is
    drawn dimmer. Click it again to switch the segment back on.
  - **✕** deletes the segment; the note on the video has **Undo**.
  - Double-click a row to play from its start; with Play segments on, the
    chain continues from there.
- The **seek bar** shows the segments as ranges: the playing one in the accent
  colour, the others shaded.

The segments are saved for each video (their order, times, repeat counts and
whether each is on) and come back when you open the video again. Play
segments is off whenever the player starts; while the player runs it stays as
you set it, also when you open another file: a file with segments then starts
at its first one, a file without plays normally, and the first segment you
mark there plays at once. Repeat all is remembered.

The commands are in the command palette under **Loop Chain** and in the tab's
right-click menu: *Play Segments*, *Repeat All*, *Mark Segment Start or End*,
*Undo Delete Segment* and *Loops Tab*. They have no keys of their own (the
player's A-B loop uses `[` `]` `{` `}` `\`); give them keys in **Keyboard
Shortcuts** if you like.

## How the jumps work

- **Segments that overlap** are allowed and play in list order: while a
  segment plays, the ends of other segments inside it are passed through.
- **Seeking while segments play**: playback follows the segment you are in.
  Seek into another segment and the chain continues from that one (its first
  play) when you reach its end. Seek outside every segment and playback goes
  on normally until it reaches the end of a segment it has played into, then
  the chain continues from that segment; past the last segment end, the file
  plays to its end.
- **Pause, speed changes and a new file** never cause a wrong jump: a jump is
  made only if nothing changed since the plugin looked at the position. A
  change in the last moment before an end can let that one end play through;
  the chain picks up again at the next end.
- **The player's own A-B loop** (the `[` and `]` keys) wins: while it is set,
  Loop Chain does not jump. Loop Chain never uses that loop itself, so the
  two do not interfere.

The player watches the segment ends by itself and starts the plugin about
2 seconds (of media time) before each one, so nothing runs between the jumps
while the tab is in the background.

## Requirements and limits

- Vestra Player 0.10.0 or later.
- Files on this computer and addresses with a known length; live streams have
  no segments. A file is recognised by its path, size and modification time:
  a file that was changed or moved starts without segments.
- Up to 100 segments per video; the segments of the 200 most recently used
  videos are kept.
- Each jump is a seek: on a video with keyframes far apart a jump can take a
  moment.
