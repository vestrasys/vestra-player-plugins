# Live TV

More than 10,000 public TV channels from around the world in the sidebar.
Double-click one to watch it.

## Use it

Open the **Live TV** tab in the sidebar.

- **Search** by name; the list follows while you type. Other names of a channel
  are found too, and accents do not matter. Esc clears the box, ↓ or Enter moves
  into the list.
- **Country** and **category** narrow the list.
- **Double-click** a channel, or press Enter, to play it.
- The **star** makes a channel a favorite. Favorites come first the next time
  the list is made (another search or filter, or the tab shown again), so a row
  never moves away from under the pointer.

Each row shows the channel's logo (or its first letter), its name, its country
and the picture's quality as far as they are known.

A channel's link stays the same when the stream behind it changes, so the
channel also opens again from the history or from a playlist it was added to.

## What happens when you open a channel

Many listed streams do not work: about a third did not play in a sample. So a
channel's sources are asked first whether they really deliver video, not only
whether they answer, and the first one that does is played.

- A source that cannot be loaded, shows nothing for about 15 seconds, stops or
  stands still is followed by the channel's next source. When none is left, the
  player says so.
- What played on your computer in the last days is tried first, and such
  channels come first in the list. A channel whose sources all failed repeatedly
  is dimmed and listed last; after three days it gets another chance. Without a
  network connection nothing is counted as a failure.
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
  played. Links to addresses of the local network are refused.
- Logos in SVG or WebP are not shown; the row has the first letter instead.
- Streams that no channel is known of are listed under their title, without
  country and category.
- The window's title shows the channel's address, not its name.
- No programme guide, no recording.
