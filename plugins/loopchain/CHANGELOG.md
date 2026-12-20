# Changelog

## 0.1.0

- First release: the **Loops** sidebar tab. Mark start and Mark end add A-B segments of the playing video; the list reorders by dragging, each time can be typed, each segment has a repeat count (×1 to ×99), an eye that switches it off and on, and ✕ with Undo on the OSD. A small timeline shows the whole file with every segment, the playing one and the playhead; both ends of each segment drag.
- **Play segments** plays the active segments in list order with the plugin's own seeks (never the player's A-B loop), each as many times as set; **Repeat all** starts again from the first, otherwise playback pauses after the last. Off at every start of the player, kept while it runs; Repeat all is remembered.
- The seek bar shows the segments as ranges, the playing one highlighted.
- Segments are saved per video (up to 100 per video, 200 videos) and restored when the video is opened again.
- An end counts only when playback crosses it, so segments a moment apart (or end to start) each play in turn; the chain goes on without limit, the wait before each jump is about 2 s of real time at any speed, and a segment ending at the end of the file repeats or moves on even when the file ends first.
- Commands in the command palette (category Loop Chain), the tab's right-click menu, and on a row its own actions (play, active, delete); without default keys.
- English, German, Spanish, French, Japanese, Korean and Simplified Chinese.
- Needs Vestra Player 0.11.0.
