# Changelog

## 0.1.0

- First release: the **Loops** sidebar tab, laid out like the Playback panel's A-B Loop section. A point editor (Set A here, Set B here, typed times, ‹ › nudges, × to clear, the repeat count as Play this segment − N + times, and Add segment) drafts a new segment and, after a click on a row, edits that one; a line under the fields says what to do next or why a point was refused. The list reorders by dragging and has a ×N badge, an eye that switches a segment off and on, and ✕ with Undo on the OSD. A small timeline shows the chapters, every segment (short neighbours stay apart), the position, the pass being played (Segment 2 · 1 / 3), and zooms in on the segment being edited, whose A and B flags drag.
- **Play segments** plays the active segments in list order with the plugin's own seeks (never the player's A-B loop), each as many times as set; **Repeat all** starts again from the first, otherwise playback pauses after the last. Off at every start of the player, kept while it runs; Repeat all is remembered.
- The seek bar shows the active segments as ranges, the edited or playing one highlighted. After the chain ended, Play starts it again (or goes on from the segment you seeked into); a double click on a row plays it. With a next item in the playlist, a segment ending at the end of the file jumps a quarter of a second before it, so the chain keeps the file.
- Segments are saved per video (up to 100 per video, 200 videos) and restored when the video is opened again.
- An end counts only when playback crosses it, so segments a moment apart (or end to start) each play in turn; the chain goes on without limit, the wait before each jump is about 2 s of real time at any speed, and a segment ending at the end of the file repeats or moves on even when the file ends first.
- Commands in the command palette (category Loop Chain): Play Segments, Repeat All, Set Segment Start (A), Set Segment End (B), Add Segment, Clear Segment Start (A), Clear Segment End (B), Undo Delete Segment and Loops Tab; the tab's right-click menu, and on a row its own actions (play, active, delete); without default keys. The seek bar also shows the draft's points as markers.
- English, German, Spanish, French, Japanese, Korean and Simplified Chinese.
- Needs Vestra Player 0.11.0.
