# Live TV

More than 10,000 public TV channels from around the world in the sidebar.
Double-click one to watch it.

## Use it

Open the **Live TV** tab in the sidebar.

- **Search** by name; the list follows while you type. Other names of a channel
  are found too; accents, spaces and punctuation do not matter ("aljazeera"
  finds Al Jazeera). Esc clears the box, ↓ or Enter moves
  into the list.
- **Country** and **category** narrow the list. The country list has a search box:
  type a part of the name, in your language or in English, or the two-letter
  code.
- **Double-click** a channel, or press Enter, to play it.
- The **star** makes a channel a favorite. Favorites come first the next time
  the list is made (another search or filter, or the tab shown again), so a row
  never moves away from under the pointer. **Favorites**, the second entry of the
  category filter, lists only them.
- After a restart of the player, the channel you watched last is the first row of
  the whole list and is selected; it is never played by itself.

Each row shows the channel's logo (or its first letter), its name, its country
and the picture's quality as far as they are known.

A channel's link stays the same when the stream behind it changes, so the
channel also opens again from the history or from a playlist it was added to.

## What happens when you open a channel

Many listed streams do not work: about a third did not play in a sample. So a
channel's sources are asked first whether they really deliver video, not only
whether they answer, and the first one that does is played.

- A source that cannot be loaded, shows nothing for about 15 seconds, stops or
  stands still for about 10 seconds (longer when its pieces are long, or when no
  other source is left) is followed by the channel's next source. When none is left, a
  message says so. After six changes within ten minutes, or when no source
  answered within 15 seconds and others are left, a message says that opening
  the channel again goes on with the others.
- What played on your computer in the last days is tried first, and such
  channels come first in the list. A source that stopped within its first minute
  goes behind the others for three days, and DASH streams (`.mpd`), some of which
  the player stops playing after seconds, are tried after the other kinds. A channel whose sources all failed repeatedly
  (on separate occasions, at least ten minutes apart) is dimmed and listed last;
  after three days it gets another chance. A server that is only slow or silent
  does not count, and without a working network connection nothing does.
- While the tab shows, the channels in view are checked in the background: two
  at a time, each at most once in 12 hours, and not while the player plays
  something from the network.

## Where the channels come from

The channel list is the open database of
[iptv-org](https://github.com/iptv-org/iptv) (public domain), read from its
[API](https://github.com/iptv-org/api) at most once a day (about 3 MB) and kept
on your computer, so the list also opens offline. Channels marked there as adult
or closed and channels on its blocklist are left out, and so are YouTube links.

**This plugin hosts nothing** and is not affiliated with the channels or with
iptv-org. The streams are links to servers of third parties, collected by
volunteers. They may stop at any time, be limited to their country, or be
listed wrongly; whether you may watch a channel where you are is up to its
broadcaster and your local law. To report a wrong or unwanted channel, use
[iptv-org's issues](https://github.com/iptv-org/iptv/issues): once it is removed
there, it disappears here within a day.

## Privacy

Playing or checking a channel connects your computer to that channel's server,
as opening its link in a browser would; logos come from the addresses in the
list. Search, favorites and what worked stay on your computer.

## Requirements and limits

- Vestra Player 0.11.0 or later, and an internet connection.
- Only streams over `http` and `https`. Protected (DRM) streams cannot be
  played.
- Links that name an address of the local network are left out of the list, and
  the plugin's own checks never connect to one. The stream itself is opened by
  the player, which looks up the server's name and follows redirects on its own.
- Logos in SVG or WebP are not shown; the row has the first letter instead.
- Streams that no channel is known of are listed under their title, without
  country and category.
- The window's title shows the channel's link, not its name.
- No programme guide, no recording.
