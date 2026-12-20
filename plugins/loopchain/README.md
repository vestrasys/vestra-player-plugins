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
  - Click a time to type a new one (`1:15.5`, `75.5` or `1:01:15`); Enter
    keeps it, Esc drops it. For a file of an hour or more the list shows whole
    seconds (`1:02:05`) so a row fits a narrow sidebar; the segment keeps its
    tenths.
  - Click **×1** to set how many times the segment plays before the next
    (1 to 99).
  - The **eye** switches a segment off: it keeps its place, is skipped, and is
    drawn dimmer. Click it again to switch the segment back on.
  - **✕** deletes the segment; the note on the video has **Undo**.
  - Double-click a row to play from its start; with Play segments on, the
    chain continues from there.
  - Right-click a row for its menu: _Play This Segment_, _Segment Active_,
    _Delete Segment_, then the tab's commands.
- The **seek bar** shows the segments as ranges: the playing one in the accent
  colour, the others shaded.

The segments are saved for each video (their order, times, repeat counts and
whether each is on) and come back when you open the video again. Play
segments is off whenever the player starts; while the player runs it stays as
you set it, also when you open another file: a file with segments then starts
at its first one, a file without plays normally, and the first segment you
mark there plays at once. Repeat all is remembered.

The tab's right-click menu has _Play Segments_, _Repeat All_ and _Mark
Segment Start or End_; on a row it has the row's three actions first. The
command palette lists them under **Loop Chain**, with _Undo Delete Segment_
and _Loops Tab_. The row actions exist only while a row's menu is open for
that row: another row's menu points them at that row, and they go once one of
them ran, the tab's own menu opens, the list changes or another file opens,
so the palette never shows them for a row you did not pick last. None has a key of its own (the player's
A-B loop uses `[` `]` `{` `}` `\`); give them keys in **Keyboard Shortcuts** if
you like.

## How the jumps work

- **Segments that overlap** are allowed and play in list order: while a
  segment plays, the ends of other segments inside it are passed through.
- **An end counts only when playback crosses it.** A jump (the plugin's own
  or your seek) that lands on or just after an end does not count as reaching
  it, so segments a moment apart (Mark end, then Mark start right away) each
  play in turn.
- **Seeking while segments play**: playback follows the segment you are in.
  Seek into another segment and the chain continues from that one (its first
  play) when you reach its end. Seek outside every segment and playback goes
  on normally until it reaches the end of a segment it has played into, then
  the chain continues from that segment; past the last segment end, the file
  plays to its end.
- **Pause, speed changes and a new file** never cause a wrong jump: a jump is
  made only if nothing changed since the plugin last looked at the position
  before the end. A seek or a pause in the last moment before an end lets that
  end play through; the chain picks up again at the next end.
- **Editing the playing segment**: a new end counts from then on. A segment
  switched off or deleted while it plays is played through, and the chain
  continues at the next end playback reaches.
- **A segment that ends at the end of the file** repeats or moves on whether
  the plugin's timer or the end of the file comes first: when the file ends
  first, that end counts as reached and the jump starts playback again. A seek
  of yours to the end of the file is not playback reaching it, and does not
  jump.
- **The player's own A-B loop** (the `[` and `]` keys) wins: while it is set,
  Loop Chain does not jump. Loop Chain never uses that loop itself, so the
  two do not interfere.

The player watches the segment ends by itself and starts the plugin about
2 seconds before each one (real time: at 4× speed that is 8 seconds of the
video, at 0.25× half a second), so nothing runs between the jumps while the
tab is in the background, and the wait before a jump stays about 2 seconds
at any speed. A change of speed re-arms the watch at once.

## Requirements and limits

- Vestra Player 0.11.0 or later.
- Files on this computer and addresses with a known length; live streams have
  no segments. A file is recognised by its path (as the disk spells it, so
  letter case does not matter on Windows and macOS), size and modification
  time: a file that was changed or moved starts without segments.
- An end is never later than the file: a segment marked or dragged to the very
  end ends on the file's last tenth of a second, and saved segments of a file
  that is now shorter are brought inside it. For an address, whose reported
  length can change from one opening to the next, the saved times stay as
  they are; the seek bar and the jumps hold them inside the length reported
  now.
- Up to 100 segments per video (Mark start says so when a video has them
  all); the segments of the 200 most recently used videos are kept. A damaged
  entry in the saved segments costs only that video's segments.
- Each jump is a seek: on a video with keyframes far apart a jump can take a
  moment.
