# Changelog

## 0.8.5

**Who must change: nobody.** The same player (0.11.0 or later). Settings, the Collection, Results and kept Highlights carry over.

- In fullscreen, the tab could show "Nothing to export" and "Open a local video file to cut clips." while a local file was playing, and stayed so until the layout next changed with the tab on screen (for example another file opened after leaving fullscreen). It happened when Clip Export started or woke while the fullscreen sidebar was collapsed at the right edge: the player announces no layout change when the pointer pops the sidebar out, so the tab never learned that it was on screen. For the same reason the tab counted as hidden: Delete did not remove the selected part, the Highlights list keys did nothing and a finished scan was announced on the video, and finished clips raised the Results badge while Results was showing.
- While Clip Export is the front tab of the fullscreen sidebar, it follows the player's state even while the sidebar is collapsed at the edge, so the plugin stays running then. A tab behind another one, or in a hidden sidebar, follows nothing, as before.

## 0.8.4

- A part's thumbnail is captured on the player's state as it is then: pausing or seeking while Add All's thumbnails are made no longer leaves the parts after it without a picture. A part whose file is no longer playing gets none (as before), without an error in the log.

## 0.8.3

**Who must change: nobody.** Needs Vestra Player 0.11.0 or later (SDK 1.11.0). Settings, the Collection, Results and kept Highlights carry over.

- While its tab shows, the tab follows the player's state with a stream, which stops when the tab goes to the background; the tab learns that it came or went from the player's layout events. A background tab follows nothing and keeps nothing running, as before.
- Open Clip Folder reads the file playing when it runs, so the key and the palette use the current file while the tab is hidden.
- What the tab shows, the exports and the commands are unchanged.

## 0.8.2

- The player's refusal by who is asking is now the code `builtin-only` (SDK 1.11.0, player with Release B); Clip Export shows "This version of the player cannot do this." for it. Nothing else changes. Who must change: nobody.

## 0.8.1

- The description ends with the store's "how to open" line, `→ Sidebar: Clip Export tab`, translated: the store shows it on the card and under "Where to find it". A plugin with a sidebar tab names the sidebar first.

## 0.8.0

**Who must change: nobody.** No new permission and the same player (0.9.0 or later). Settings, the Collection, Results and kept Highlights carry over.

- **Highlights**, the loudness strip:
  - **Drag to seek**: a drag on the strip seeks as the pointer moves, as the player's seek bar does (the playhead follows the pointer; one seek at a time, only the newest position sent). The seeks are exact: the player's keyframe-only switch is not available to plugins. A drag whose seeks are cut off by another file (or another change from outside) does nothing more until the next press. A click still seeks, or selects the suggestion whose band it hits. The drag's gesture ends once its last seek has landed, and when the tab hides: nothing follows playback between drags.
  - **Scan Again** is now a button the size of Find Highlights (it was a small icon beside "Scanned …"); only its label differs.
  - **The loudness line**: in the small button's place, a toggle draws a line across the strip in the accent colour, and the loudness over it stronger. Drag it up or down; while it shows, a press or drag anywhere on the strip moves the line (held to the curve's range: a press above the loudest second keeps the line at the top) and does not seek. **Suggest Parts Above the Line**, under Scan Again, lists the parts louder than the line for review, as suggestions: parts less than 3 seconds apart are one, parts shorter than 3 seconds are left out (shorter than the 3-second loudness the strip shows), at most 100 (the loudest), each of kind Loud. A part is as long as the sound stays over the line, without the 90-second limit of a scan's suggestions (the line is your own choice of what counts; cutting a long loud stretch at 90 seconds would split it at an arbitrary point), so a low line can give one long part. The scan's own suggestions stay: once parts were made, a switch above the list, **Scan Results | Above the Line**, shows one or the other, each with its own added, dismissed and moved marks, without scanning again. Both lists are kept with the file; making the parts again replaces the last ones (their marks start over), and Scan Again replaces both. Parts go to the Collection as suggestions do, one by one (+, Enter) or with Add All. With nothing over the line the list stays and the video says "Nothing is louder than the line." The line starts 5 LU over the video's average loudness (where a scan calls a moment loud) and is kept as a setting, as LU over the average, so it means as loud in every video (a line let go at the top of a quieter video keeps that video's top). The toggle stays on while the player runs, also across the plugin being stopped while idle and started again, and is off after the player restarts, so the strip seeks by default.
- Fixed: the strip took no click, drag or hover in the player at all (since 0.6.0): its pointer area had no size. A click on it seeks, or selects the suggestion whose band it hits, as described since 0.6.0, and its tooltip shows the time.
- Fixed: a double click on a suggestion jumped to its start but did not play ("highlights: Stale" in the plugin log): the play was sent on the state read before the jump, which the jump itself had made out of date. A jump the player refuses as out of date (another request came between) is now sent once more on a fresh read while the same file plays.
- English, Simplified Chinese, German, Spanish, French, Japanese and Korean (the new texts are machine translations, marked as such in the catalogs).

## 0.7.1

**Who must change: nobody.** No new permission and the same player (0.9.0 or later). Settings, the Collection, Results and kept Highlights carry over.

- **Collection: is this range in it already?** (design clipexport-collection, option A) After **+ Add** the Range's Start and End stayed as they were, and nothing said whether that range was in the Collection, so it was easy to add it twice.
  - While the Range is a part, the Collection's **+ Add** reads **✓ Added**; its tooltip says "Part N is this range. Click to show it." A click adds nothing: it selects that part, scrolls it into view and says "Already in the Collection as part N" with **Add Again**, which adds a deliberate second copy as the last part (offered for 10 seconds; also in the command palette as Add Range Again while offered). Where the label does not fit (a narrow tab), Added shows its check alone.
  - The state follows at once: change Start or End by a millisecond, open another file, remove the part, Clear (and Undo), reorder or restart, and the button says what is so. A file is recognised by the player's reference to it once the plugin has one (after an add or a double-click on a part), by its name until then: a file of the same name in another folder may read Added until the click, which then adds it.
  - When the Collection is full (100 parts), Added still shows its part; a new range is refused as before.
  - A range that overlaps a part of the same file is still added as usual; the tooltip says "as part 5 · overlaps part 2".
  - An add from the tab selects the new part and scrolls it into view (the page too, where the list is out of view); Start and End stay as they were. ✕ on the row, or Delete in the list, takes it out again.
  - **Add Range to Collection** (a key, the palette): a range that is a part already adds nothing and says so with Add Again; a new one is added, selected and said as before.
  - **Highlights**: **+** or **Enter** on a suggestion whose range is in the Collection already adds nothing; it leaves the list as added, with Add Again on the message. **Add All** adds the others and says how many were in already.
- English, Simplified Chinese, German, Spanish, French, Japanese and Korean (the new texts are machine translations, marked as such in the catalogs).

## 0.7.0

**Who must change: nobody.** No new permission and the same player (0.9.0 or later). Settings, the Collection, Results and kept Highlights carry over; a remembered Animated GIF or Animated WebP becomes the GIF or WebP Output (below).

- **GIF and WebP are Outputs**: the Output switch at the top of the Clip page is now **Fast | Precise | GIF | WebP**, for the clip and for the merged Collection. They were the Quality choices Animated GIF and Animated WebP, under Precise ▸ Advanced (closed by default) ▸ Quality, and are no longer there: the Quality chooser holds Same as source, High quality and Small file (and Custom).
  - What they write is unchanged: GIF at most 480 px on its longer side at 15 fps, WebP at most 640 px at 20 fps, looping, without sound, at most 60 seconds (a longer range is refused before anything starts), with the video effects, burned-in subtitles and the Collection's transitions as in Precise. Export As… gives the file the format's extension; the ⓘ beside the switch says what they write; an FFmpeg without WebP says so ("Choose another output"), and GIF still works.
  - While one of them is chosen, a small line right under the switch says what it writes (`GIF · 480 px long edge · 15 fps · up to 60 s`), whether Advanced is open or not. Advanced then holds only Include video effects and Burn in subtitles: the Audio and Quality rows are for an MP4 (an image has no sound and a fixed picture), and its closed header sums up nothing.
  - Precise keeps its own Quality while GIF or WebP is chosen, so switching back writes the MP4 you had set. A merge you asked as Fast that Fast cannot join is re-encoded with that Quality too (it was always High quality while an animated quality was chosen).
  - The Collection's footer and the running export's card say GIF or WebP.
  - **Your setting**: Precise with Animated GIF (or WebP) from 0.5.0–0.6.x opens as the GIF (or WebP) Output, so the next export writes what the last one did; Precise's Quality is then High quality, the default (the one set before the animated quality was not kept). Fast with an animated quality stays Fast.
- English, Simplified Chinese, German, Spanish, French, Japanese and Korean.

## 0.6.6

- Needs Vestra Player 0.9.0 or later (SDK 1.9.0): the manifest no longer lists `capabilities`; `activate` starts with `plugin.player.subscribe()` and `await plugin.player.read()`, which the declarations used to imply. Nothing else changes.

## 0.6.5

**Who must change: nobody.** No new permission and the same player (0.7.6 or later). Kept Highlights results, the sound model, settings, the Collection and Results carry over.

- **Highlights**:
  - Fixed: when the sound model's file failed its check before a scan (it is checked on every load), the file was deleted but the page said nothing, and the next Scan Again quietly measured loudness alone ("Scanned just now · loudness only"), with no way to download the model again above a scanned file. The page now shows the checksum state ("The download did not match its checksum and was deleted.") with **Download Again** and **Loudness Only**, where the scan was asked for and every later time one is asked for, also after the plugin or the player restarts, until the model is downloaded again; cancelling that download, or one that fails, keeps it.
  - **Scan Again** above a scanned file, without the sound model, no longer rescans by loudness alone unless you chose **Loudness Only**: it shows the page's offer instead, the one a file not scanned shows (Download and Scan after Settings ▸ Remove or before any download, Retry after a download that failed or found no connection, Download Again after a failed check; each with Loudness Only). A scan by loudness alone runs only when you choose **Loudness Only** (the button, or that choice kept for the Find Highlights command and Scan Again); a kept result stays until a new scan replaces it.
  - Fixed: a download of the sound model that was running when the plugin stopped (disabled, updated, or stopped while idle) went on, or left its partial file behind until the next download. It is now cancelled, and its partial file deleted, before the plugin stops.
- **Clip page**: at the default sidebar width the longer German, French and Korean labels were cut at the right edge ("Exportieren unte", "Exporter sous", "다른 이름으로 내보"; the Last 30 s key cap). A row of the Range card now shows its key caps only where both buttons fit with them; otherwise the keys are in the tooltips, as in a narrow tab. A label that still does not fit ends in an ellipsis instead of being cut, and a button without a tooltip of its own then shows its label in one.
- **Tabs**: in German the Highlights tab read "Highlights (…" and Einstellungen touched the edge. Where the four labels do not fit with the count of suggestions, Highlights drops the count, as a narrow tab does.
- English, Simplified Chinese, German, Spanish, French, Japanese and Korean.

## 0.6.4

**Who must change: nobody.** No new permission and the same player (0.7.6 or later). Kept Highlights results (they read as loudness-only scans), settings, the Collection and Results carry over.

- **Highlights**, the sound model (design clipexport-highlights, step 3):
  - The page now finds the moments the audience reacts to: **laughter, applause, cheering and a crowd**, besides loud peaks. A sound model on this computer listens to each 10 seconds of the sound; a sound counts where it rises above its usual level in the video (stand-up has some laughter all the time), so a laugh no louder than the talk is found too. The video never leaves the computer.
  - **First use**: above a file not scanned, the page says the model is one download (25 MB, checked after download) and offers **Download and Scan** (the click is the consent; nothing is fetched before it) and **Loudness Only** (the scan of 0.6.x, no download). The download shows its progress with Cancel ("The scan starts when it finishes."); a failed download says why with **Retry**, one that does not match its checksum is deleted (**Download Again**), and without a connection the page says so. Loudness Only is offered in each of these, and when the model cannot start on the computer. The **Find Highlights** command never downloads: without the model it opens the page, or scans by loudness once you chose Loudness Only.
  - Each suggestion shows its **kind** (Laughter, Applause, Cheering, Crowd, Loud, or two: "Laughter + applause") and a **three-bar strength meter**; its tooltip names each sound with its strength in words (strong, medium, weak) and how far it is above the video's average loudness. No percentages. The list's 5 · 10 · 20 take the suggestions with sounds first, then the loudest.
  - A scan with the model that finds loud moments only says so above the list: "Only loud moments here. Loud is not always good: check before adding."
  - **Settings ▸ Highlights**: "Sound model · 25 MB" with **Remove** while it is downloaded.
  - The model: CED-mini (Apache-2.0, by mispeech), as the ONNX int8 file of k2-fsa's sherpa-onnx, from Hugging Face at a pinned commit (10.4 MB), run by ONNX Runtime Web 1.31.1 (MIT, Microsoft): its WebAssembly file from jsDelivr (14.8 MB), its JavaScript shipped in the plugin (`vendor/`). Both downloads are kept only when they match the SHA-256 pinned in the plugin, and checked again before use. The model runs on a thread of its own, one core, only during a scan; FFmpeg reads the next five minutes of sound meanwhile. A two-hour video took about 3.5–4 minutes on our test laptop (Loudness Only: 20 s), with about 150–250 MB more memory while it ran.
- English, Simplified Chinese, German, Spanish, French, Japanese and Korean.

## 0.6.3

**Who must change: nobody.** No new permission and the same player (0.7.6 or later). Kept Highlights results and their pictures, settings, the Collection and Results carry over.

- **Highlights**:
  - Fixed: **Show** on "N highlights found" ran Find Highlights, so a file opened while the message showed, and not scanned yet, was scanned. Show is now the new command **Show Highlights** (in the command palette too): it opens the Highlights page and never starts a scan. The scanned file shows its result while it plays; another file shows its page as it is.
  - Row pictures are made only for the rows in view and a few around them (two above, four below), as the design says (§11), no longer for every listed row (up to 20). Scrolling asks for the rows it brings, once per row passed, not per pixel; a row scrolled away before its turn leaves the queue (which the Collection's thumbnails share) to what waits behind it, and gets its picture when it is in view again.
- **Animated GIF**: its first run (the palette) now shows progress like the rest of the export. FFmpeg reports progress only once every output has started, and the palette's one picture is written at the end, so the bar stood still for half the export; the run now writes each frame's time into a small work file as it goes (FFmpeg's `metadata` filter, unbuffered), which the plugin reads. The palette is the same as before.
- **Collection**: a part whose file the player no longer remembers said "File no longer known". It now says "File forgotten by the player", and the line under the buttons and the message on the video say to remove the part and add its range again. The player keeps a plugin's file references with its profile; a plugin loaded for development (`--plugin`) has them only for that run, while its data folder, and so its Collection, stays: that is the player's design, and those parts read this way after a restart.
- Korean: the part count reads "파트 3개" (it was "3개 부분"), and "added as part N" reads "N번째 파트로", without the "(으)로" particle placeholder.
- English, Simplified Chinese, German, Spanish, French, Japanese and Korean.

## 0.6.2

**Who must change: nobody.** No new permission and the same player (0.7.6 or later). Kept Highlights results, settings, the Collection and Results carry over.

- **Highlights**, review comfort (design clipexport-highlights, step 2):
  - **Row pictures**: each suggestion shows the first keyframe from its start, so you can tell the moments apart. FFmpeg makes them from the file (the player does not seek), one at a time on one core, in the queue the Collection's thumbnails use, only for the rows listed and only while the page shows. When there is no keyframe after the start (the last few seconds of a file) or the run fails, it is tried once more from the keyframe before the start; a row that still has none keeps its icon. A file of which no picture can be made (no video in it), or no FFmpeg, gets none, and opening another file stops the picture being made. They are kept beside the result (a folder per kept scan) and show at once when the file is opened again; a moved start gets a new picture; they go with the result (a changed file, the 50-file limit) and, after Scan Again, for the suggestions not found again.
  - **List keys**: after a click on a row, **Up** and **Down** select the row above or below and jump there (the list keeps it in view), **Enter** adds the selected one to the Collection and **Delete** dismisses it, each then selecting (and jumping to) the next, and **Esc** gives the keys back to the video. Enter is the new command **Add Highlight to Collection** (a key of the tab's content, like Delete in the Collection); **Dismiss Highlight** is in the command palette with no key by default, Delete being the list's own key (a second default Delete in the tab would collide with Remove from Collection).
  - **Restore N dismissed**, the last row of the list while any is dismissed, brings the dismissed ones back.
  - A scan that finishes while the Highlights page is not on screen says so on the video: "10 highlights found" (or "Nothing stood out in this video."), with **Show**, which opens the page.
- English, Simplified Chinese, German, Spanish, French, Japanese and Korean.

## 0.6.1

**Who must change: nobody.** No new permission and the same player (0.7.6 or later). Settings, the Collection and Results carry over.

- Fixed: Animated GIF and Animated WebP, and a Precise merge of the Collection with transitions, failed with "Export failed: Export failed" on a fresh install. The player writes the clip or the merge into the plugin's work folder first, and that folder did not exist yet (the player's log said "destination directory is unavailable"). The folder is now made before anything writes into it.

## 0.6.0

**Who must change: nobody.** No new permission and the same player (0.7.6 or later). Settings, the Collection and Results carry over; the sub-tab shown last stays the same page (the pages after Clip move one place to the right).

- **Highlights**, a new sub-tab between Clip and Results (design clipexport-highlights, step 1: loudness only). It finds the moments of the video playing where the sound rises (a crowd, a reaction, a big scene) and suggests ranges around them, for stand-up, talk shows, streams and sports. It measures loudness only, and its intro says no more; the sound model of a later step (laughter, applause, cheering) widens it.
  - Nothing starts by itself: **Find Highlights** (the button, or the command of that name in the command palette, category Export) scans the file. The player's FFmpeg measures the momentary loudness (EBU R 128, `ebur128`) of the sound track playing, five minutes of the video per run, in the background with progress, time left and Cancel; switching sub-tabs or hiding the sidebar keeps it running, opening another file cancels it. A two-hour 1080p film took 16 s on our test laptop (one core per run), with no dropped or late frames in the video playing (1080p30 and 2160p60).
  - A **strip** shows the whole video: its loudness as one area, a band for each suggestion (the selected one in the accent), the playhead. A click seeks; a click on a band selects that suggestion; hovering shows the time.
  - **Suggestions** in time order, the **5 · 10 · 20** strongest, each with its times, its length and kind (Loud), and in its tooltip how many LU its loudest moment is above the video's average. A range starts at the pause before the loud moment (at least 4 s, at most 60 s before: what caused the reaction) and ends at the first pause after it; without a pause there, at the quietest moment. Ranges are 6–90 s; overlapping ones merge.
  - A click on a row selects it, jumps to its start (playing stays playing) and makes it the **Range**: the Clip page's Start and End, the accent band on the seek bar. Set Clip Start / End and the row's Start and End buttons move its edges, and the row shows them. A double click plays it.
  - **+** adds it to the Collection as the last part ("Added as part N"), **×** dismisses it; it leaves the list, and the footer says how many of how many are left. **Add All** (a plain button) adds every suggestion left in time order, as many as fit (the Collection holds 100 parts).
  - While the page shows, the suggestions left are dim **region bands on the seek bar** beside the Range.
  - Each result is kept in the plugin's data folder, one small file per video and sound track (the 50 most recently used): reopening the file shows it at once, "Scanned 3 d ago · loudness only", with Scan Again. A file whose size or time changed says so and is scanned again.
  - The sound track playing is scanned (ffmpeg's stream among the file's own audio tracks); an external track cannot be, so the file's first track is, and the Scanned line says so. A file without an audio stream (ffprobe counts them first) says it has no sound.
  - The sub-tabs are as wide as their labels, so all four fit a 280 px sidebar; in a tab narrower than 317 px Highlights shows no count, and where a language's labels still do not fit, Highlights is the one shortened.
  - The page also says when there is no local file, when the file has no sound, when nothing stood out, and when FFmpeg is missing.
- English, Simplified Chinese, German, Spanish, French, Japanese and Korean.

## 0.5.1

**Who must change: nobody.** No new permission and the same player (0.7.6 or later). Settings carry over.

- While Animated GIF or Animated WebP is chosen, a small dimmed line under Advanced ▸ Quality says what it writes: `GIF · 480 px long edge · 15 fps · up to 60 s`, `WebP · 640 px long edge · 20 fps · up to 60 s`. It takes the place of the hidden H.264 rows; the ⓘ beside Fast | Precise still says it too. The numbers are the encoder's own.
- English, Simplified Chinese, German, Spanish, French, Japanese and Korean.

## 0.5.0

**Who must change: nobody.** No new permission and the same player (0.7.6 or later). Settings carry over; the Quality choice keeps what it was.

- **Animated GIF and Animated WebP**, two more choices in Advanced ▸ Quality (Precise only; Fast still copies the streams). The clip, or the merged Collection, becomes a looping image without sound, saved as `.gif` or `.webp` (a name typed in Export As… gets that extension).
  - GIF: at most 480 px on the longer side and 15 fps; one 256-colour palette made from the clip itself (`palettegen`), applied with ordered (Bayer) dithering and only the changed area of each frame (`paletteuse`), FFmpeg's documented recipe for good GIFs. Error-diffusion dithering made the files nearly twice as large in our measurements.
  - WebP: libwebp's animated encoder at its default quality (75) and effort (4), at most 640 px and 20 fps; about a third of the GIF's size.
  - Smaller videos are not enlarged. Video effects, burned-in subtitles and the Collection's transitions are in the image as in a Precise MP4; the audio choice is greyed (no sound).
  - At most **60 seconds**: a longer range (a merged Collection: its length after the transitions) is refused before the save dialog, with the reason on the Clip page. Size estimates in the Export button's tip are a wide range per second.
  - The player writes an MP4 (at most 720p and 30 fps, best quality) into the plugin's work folder; the player's FFmpeg then writes the image beside the destination under a hidden name, which becomes the file when it is complete. A GIF takes two runs, the palette first, so memory stays small however long the clip.
  - Only when you chose Precise: with Fast chosen and a Collection Fast cannot join, the merge falls back to a Precise MP4 as before (High quality while an animated choice is kept), never to an image. Cancel, a failure and success leave no work file; Retry runs it again.
  - The plugin asks the player's FFmpeg which encoders it has: without a WebP encoder, Animated WebP says "The player's FFmpeg cannot write this format" and Animated GIF still works; without FFmpeg both say it is missing. Nothing starts in either case.
  - The ⓘ beside Fast | Precise says what the chosen image will be. The H.264 rows (resolution, frame rate, quality number, speed, AAC bitrate) are hidden while an animated choice is selected; Custom now comes after the two new choices.
- English, Simplified Chinese, German, Spanish, French, Japanese and Korean.

## 0.4.0

**Who must change: nobody.** No new permission and the same player (0.7.6 or later). Settings, the Collection and its transitions carry over; a tab last left on the Collection page opens on the Clip page, which now holds the Collection. Command ids and keys are unchanged.

- **One Clip page.** The Clip and Collection sub-tabs are one page: **Output** (Fast | Precise in one row, the ⓘ, Advanced folded), the **Range** card (the file playing, Start and End, Use A-B range, Last N s, **Export Clip**, Export As…), then the **Collection** with its count, **+ Add** and Clear in the header. The sub-tabs are Clip · Results · Settings.
- While the Collection has parts, a **footer** below the page shows its sum (parts, length, method, transitions), at most one note, **Export Merged** and Export As…. The highlighted button is the output being built: Export Clip while the Collection is empty, Export Merged once it has parts. On a very short tab the footer scrolls with the page, so the list keeps at least three rows.
- **Show Collection** opens the Clip page with the list in view and focused.
- **Transitions in Fast**: a junction chip opens the picker in Fast too. Picking a transition switches the method to Precise, and the footer says "Switched to Precise: transitions need re-encoding."; picking Cut keeps Fast. Parts that Fast cannot join behave as before.
- The picker opens only after the plugin has opened that junction, and closes when its junction goes (part removed or moved last, page left), so it never shows an empty "Transition 0 → 0".

## 0.3.1

**Who must change: nobody.** No new permission and the same player (0.7.6 or later).

- In Fast, every junction chip is greyed (a Cut too) and does not open the picker; before, a Cut's chip opened an empty picker (Transition 0 → 0) that changed nothing.
- Start and End show "-:--.---" until set, no longer a time that looked like a range.

## 0.3.0

**Who must change: nobody.** No new permission and the same player (0.7.6 or later). A Collection from 0.2.x loads unchanged: every junction is a Cut, so its export is the same file as before until you choose a transition.

- **Transitions between Collection parts.** Each junction has a row under its part with a chip (Cut by default). A click opens the picker: Cut, Crossfade, Fade through black, Fade through white, Wipe and Slide, each previewed with the two parts' own pictures; Wipe and Slide have a direction (the way the new picture moves); the length is 0.5, 1, 1.5 or 2 s or typed in 0.1 s steps, at most half of the shorter of the two parts (1 s when a kind is first picked). Sound follows the picture: a crossfade, or out-then-in for the fades through black and white.
- **Apply to All** puts the junction's transition on every junction (each held to its own limit) and makes it the default for new parts; the message offers Undo (also in the command palette: Undo Apply to All).
- A transition belongs to the end of its part: reordering carries it, the last part has none. The footer shows the written length and "2 transitions −2.5 s": the parts overlap by each transition, so the video is that much shorter, and it shows no frame outside the marked ranges.
- **Precise only.** With Fast, the transitions stay but are greyed and struck, the export joins with cuts ("Transitions: Precise only. Fast joins with cuts."). Precise exports the plain merge into the plugin's work folder, then the player's FFmpeg writes the transitions into the file with the Clip page's quality settings; the progress card says "transition 1 / 2". The junctions are found on the merged file itself (each part's real frames and start), so picture and sound meet at every junction. The free space beside the file is checked first ("Not enough disk space"). Cancel, a failure and success leave no work file and no half file; what a crash or a kill left is removed at the next start. "Same as source" aims at the parts' own bit rate, read when each part is added.
- English, Simplified Chinese, German, Spanish, French, Japanese and Korean.

## 0.2.1

**Who must change: nobody.** Two fixes of 0.2.0; still Vestra Player 0.7.6 or later.

- **Start and End belong to the file they were set on.** A new file (opened, from the playlist, or a part's double-click) no longer shows the last file's range (for example the same 0:20–0:29 on every video): its fields are empty until you set marks, as cut points are per file in LosslessCut. A part's double-click marks that part. Export Clip… fills the new file's position → +10 s; Add Range to Collection and Export Clip Range by key refuse with the reason when this file has no marks.
- **End is visible again** beside the time fields on the Collection page: the fields no longer ask for the std field's 160 px each (two of them pushed End out of the 317 px tab). Each time field is wide enough for a whole time (80 px). Start and End show their labels where the row has room for them in your language, their key caps where those fit too, and their glyphs alone otherwise (the label and key stay in the tooltip). The Clip page's Now buttons fit at the narrowest tab too.
- The range marks Start and End are translated as nouns ("the start", "the end") in every language; German, French, Spanish and Simplified Chinese had verbs.

## 0.2.0

**Who must change: nobody.** Needs Vestra Player 0.7.6 or later (remembered files and exports of several parts, SDK 1.7.8); the install asks for two more permissions, `media.sources` (remember the videos you add) and `playback.control` (play a part on double-click).

- **Collection page** (Clip · Collection · Results · Settings): collect ranges from several local files and export them as one merged video. **Add to Collection** takes the Clip page's Start and End of the file playing; the **Collection** button on the Clip page does the same. Rows with number, thumbnail (captured at the part's start while its file plays), file and range; drag a row to reorder, ✕ or Delete to remove, double-click to play the part, **Clear** with Undo on the message.
- **Export Merged** / **Export As…**: Fast copies the parts when the files match, otherwise one line says what differs ("Fast: part 2 is 1920×818, part 1 is 3840×1714") and Precise re-encodes to the first part's size and frame rate with the Clip page's quality settings. The same queue, progress card (with the part being written and ticks at the joins), Results row and "Clip exported" message as a clip.
- A part whose file was moved or changed says so on its row with **Locate…** (the player's file dialog); a red line says which part stops the export, and Export stays greyed until it is located or removed. The list is kept across restarts.
- Commands (Export): Add Range to Collection, Show Collection, Export Collection, Clear Collection, Undo Clear Collection, Remove from Collection (Delete in the list). No new default keys.
- The Now buttons show the keys of Set Clip Start / End when you bind them. Settings has a second file-name template, **Collection** (`{name}_collection_{date}`).
- Export As… (Clip page and Collection): the file name gets the extension of what is written; Precise is always `.mp4`, even when `.mkv` was typed (before, a Precise clip could be an MP4 named `.mkv`).
- The page shown last is kept by name; the one from 0.1.x is kept.

## 0.1.1

- Store icon.

## 0.1.0

- First release. Clip export moves out of the player's built-in Snapshot plugin into this store plugin; snapshots and bursts stay in the player. Nothing to migrate: the player with the old Capture tab was never released.
- One sidebar tab, **Clip Export**, with Clip, Results and Settings pages. **Video ▸ Export Clip…** opens it.
- **Fast** (stream copy from the keyframe at or before the start, MP4 or MKV) and **Precise** (re-encoded H.264 + AAC MP4 from the exact frame) exports, with a keyframe preview on a small timeline and size and time estimates.
- Range by typing, **Now**, **Use A-B range**, or **Last N s** (10, 30, 60 or 120 seconds, Ctrl+Shift+R); Export Clip Range is Ctrl+Shift+E.
- **Advanced**: audio track, quality presets (Same as source, High quality, Small file) or your own resolution, frame rate, quality number, speed and audio bitrate; video effects and burned-in subtitles (Precise).
- The clip's range on the seek bar while the tab is in front; the running export's progress and time left; one running and four queued exports; Retry keeps a failed export's input for five minutes.
- **Results**: the last twenty clips, kept across restarts, with thumbnails, Open, Show in Folder and Remove. The "Clip exported" message has Show in Folder and Show in Tab buttons.
- **Settings**: the clip folder (Videos by default) or beside the video, the file-name template, the Last N s length.
- English, Simplified Chinese, German, Spanish, French, Japanese and Korean.
- Needs Vestra Player 0.7.6 or later.
