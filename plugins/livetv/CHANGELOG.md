# Changelog

## 0.1.0

- First release: the **Live TV** sidebar tab with more than 10,000 public TV channels of the open iptv-org database, with logo, name, country and quality. A search box that follows while you type, a country and a category filter (in the player's language), favorites with a star and an entry of their own in the category filter; the country list can be searched. Double-click or Enter plays.
- After a restart the channel watched last is the first row and selected; nothing plays by itself.
- A channel's sources are checked for real video before one is opened, with the `User-Agent` and `Referer` a source asks for. A source that fails, shows nothing, stops or stands still is followed by the next one, and never against what you opened meanwhile.
- What played on this computer comes first; channels that failed repeatedly are dimmed and listed last, and get another chance after three days. The channels in view are checked in the background, two at a time, while nothing plays from the network.
- A channel keeps one lasting address, whichever source plays, so it opens again from the history or a playlist.
- The list is fetched at most once a day and also opens offline. Adult, closed and blocklisted channels and YouTube links are left out.
- English, German, Spanish, French, Japanese, Korean and Simplified Chinese.
- Needs Vestra Player 0.11.0.
