# Loop Chain

Plays the parts of a video you choose, in the order you choose. Mark several
A-B segments and the player jumps from the end of each one to the start of
the next, once round or again and again. Practise a dance
routine or a solo section by section, drill the hard lines of a lesson, or
watch only the scenes you care about.

## Use it

Open the **Loops** tab in the sidebar. It is laid out like the A-B Loop
section of the Playback panel: the editor at the top, then the switches and
the list.

**New segment** (the editor):

- **Set A here** puts the start at the playing position, **Set B here** the
  end. A point not set yet also has a box to type its time in; once set, the
  button gives way to the time: click it to type another (`1:15.5`, `75.5`
  or `1:01:15`; a full-width colon works too), use **‹ ›** to move it 0.1 s
  (hold to repeat), or **×** to clear it. A refused point gets a red edge
  on its field, with the reason in the field's tooltip and on the video.
- The rules are the Playback panel's: B set without A starts the segment at
  the beginning of the video; B must be at least 0.5 s after A; setting A at
  or after B clears B. A typed time outside the video is refused and the field
  stays open.
- **Add segment** (under the B row) puts it at the end of the list and
  empties the editor. The
  draft's points are also drawn on the seek bar as markers. Opening another
  file drops the draft.

**Editing a segment**: click its row (or its bar on the small timeline). The
editor shows _Edit segment N_ and works on that segment directly: **Here**
(where × is for a new segment; it moves the point to the playing position), typed times, ‹ ›
and dragging its **A** and **B** flags on the small timeline change it at once
(the A or B field shows the time while you drag). **Done** or **Esc** returns
to a new segment. The times are changed only here, not in the rows, so there is
one way to change them.

**The small timeline** shows the whole video: the chapters (as ticks), every
segment (each at least a few pixels wide, with a gap between neighbours, so
short segments next to each other stay apart; a switched-off one as an
outline), the position, and the draft or
the edited segment in the accent with its flags (dragged the same way in a
draft). While you edit a segment, or a draft has both points, it zooms in on
its neighbourhood (four times the segment's length, at least 20 s; the times
shown are at the left of its top line, above the flags); flags too close
together stand to either side of their staffs. While segments play, the right
of that line says which one (_Segment 2_), and _Waiting: A-B loop is on_
while the player's own A-B loop holds playback.

**Play segments** (the switch) plays the active segments in list order, each
once per round:
playback jumps to the start of the first one, and from the end of each segment
to the start of the next. **Repeat all** starts again from the first segment
after the last; without it, playback pauses at the end of the last segment.
Press Play while playback is still where the chain paused and it starts again
from the first active segment; anywhere else Play simply plays on, and the
chain continues from the segment you are in or the next end you reach.

**The list**, one row per segment: the number (a play mark on the segment
playing), its times and length. The row being edited has the selection colour
and an accent edge. To play a part twice in a row, add it twice.

- Click a row to edit it; double-click it to play from its start (it does not
  open the editor; with Play segments on, the chain continues from there, and
  a switched-off row is played all the same).
- Drag a row (anywhere but its buttons; the grip at its left shows it) to
  reorder the segments.
- The **eye** switches a segment off: it keeps its place, is skipped, and is
  drawn in the disabled colour. Click it again to switch the segment back on.
- **✕** deletes the segment; the note on the video has **Undo**.
- For a file of an hour or more the list shows whole seconds (`1:02:05`) so a
  row fits a narrow sidebar; the segment keeps its tenths.
- Right-click anywhere on a row for its menu: _Play This Segment_, _Segment Active_,
  _Delete Segment_, then the tab's switches.

The **seek bar** shows the active segments as ranges: the one being edited
(else the one playing) in the accent colour, the others shaded. Switched-off
segments are not drawn there (the seek bar has only these two styles), except
the one being edited.

The segments are saved for each video (their order, times and
whether each is on) and come back when you open the video again. Play
segments is off whenever the player starts; while the player runs it stays as
you set it, also when you open another file: a file with segments then starts
at its first one, a file without plays normally, and the first segment you
add there plays at once. Repeat all is remembered.

The tab's right-click menu has _Play Segments_, _Repeat All_, _Set Segment
Start (A)_, _Set Segment End (B)_ and _Add Segment_; on a row it has the row's
three actions first. The command palette lists them under **Loop Chain**, with
_Clear Segment Start (A)_, _Clear Segment End (B)_, _Undo Delete Segment_ and
_Loops Tab_; a command that cannot run says why. Set A and Set B act on the
segment being edited while there is one. The row actions exist only while a
row's menu is open for that row: another row's menu points them at that row,
and they go once one of them ran, the tab's own menu opens, the list changes
or another file opens, so the palette never shows them for a row you did not
pick last. None has a key of its own (the player's A-B loop uses `[` `]` `{`
`}` `\`); give them keys in **Keyboard Shortcuts** if you like.

## How the jumps work

- **Segments that overlap** are allowed and play in list order: while a
  segment plays, the ends of other segments inside it are passed through.
- **An end counts only when playback crosses it.** A jump (the plugin's own
  or your seek) that lands on or just after an end does not count as reaching
  it, so segments a moment apart (one ending where the next starts) each play
  in turn.
- **Seeking while segments play**: playback follows the segment you are in.
  Seek into another segment and the chain continues from that one (its first
  segment) when you reach its end. Seek outside every segment and playback goes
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
  first, that end counts as reached and the jump starts playback again. When
  the playlist has a next item, the player would open it at the end of the
  file, so with Play segments on such a segment is played to a quarter of a
  second (of real time) before the end of the file and the jump comes there;
  its saved end does not change. A next item added to the playlist in that
  last quarter second is not caught for that round. A seek of yours to the end
  of the file is not playback reaching it, and does not jump.
- **The player's own A-B loop** (the `[` and `]` keys) wins: while it is set,
  Loop Chain does not jump. Loop Chain never uses that loop itself, so the
  two do not interfere. Cleared while playing, it hands back to the chain at
  the next segment end playback reaches, with no jump at that moment.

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
- Up to 100 segments per video (Add segment says so when a video has them
  all); the segments of the 200 most recently used videos are kept. A damaged
  entry in the saved segments costs only that video's segments.
- Each jump is a seek: on a video with keyframes far apart a jump can take a
  moment.
