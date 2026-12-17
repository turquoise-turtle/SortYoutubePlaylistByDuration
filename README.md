# Sort YouTube Playlist by Duration (API)

A userscript that sorts a YouTube playlist you own, including Watch Later, by video length. It is a rewrite of [KohGeek/SortYoutubePlaylistByDuration](https://github.com/KohGeek/SortYoutubePlaylistByDuration). Instead of simulating drag and drop on the page, it reads the playlist and moves videos through YouTube's own playlist API, the same one the site uses.

It sends nothing anywhere except `www.youtube.com`. No analytics are included.

## Installing

1. Install a userscript manager such as [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/). In Chrome, Tampermonkey also needs "Allow User Scripts" switched on in the extension's details page.
2. Open [sortPlaylist.user.js](https://raw.githubusercontent.com/turquoise-turtle/SortYoutubePlaylistByDuration/main/sortPlaylist.user.js) and confirm the install. The manager checks that address for updates.

If you have KohGeek's original installed, turn it off.

## Using it

On any `youtube.com/playlist?list=...` page, including Watch Later (`list=WL`), a **Sort by duration** block appears on the playlist card, under **Play all**. It has **Shortest first**, **Longest first**, **Total length**, **Export order** and **Testing mode**. **Stop** appears while a sort is running. If YouTube changes the card so the block cannot be placed there, it appears at the bottom right instead.

- **Total length** reads the playlist and reports how many videos it has and their combined length, for example "1,431 videos, 267 h 20 min in total". Live, upcoming and unavailable videos have no duration, so they are counted but not timed. It changes nothing, so it also works on playlists you do not own and while signed out.
- **Export order** saves the playlist's current order to a file in your downloads, such as `watch-later-order-2026-12-17-2130.json`. It changes nothing.
- **Testing mode** reads the playlist and reports how many moves the sort would need, making no changes. The planned moves are logged to the browser console.
- After a real sort, use **Reload to see the new order**. The page does not redraw itself.

A real sort replaces the playlist's saved order, and YouTube keeps no history of it. So before its first move, the sort saves the current order to your downloads in the same way as **Export order**, and its final status line names the file. Testing mode, and a playlist that is already sorted, save nothing.

The file is JSON. It lists every video in its position, with its title, video id, playlist item id (`setVideoId`) and length in seconds. It shows your playlist's contents, so keep it to yourself. The script has no restore button yet: the file is a record to put the order back by hand or with a future restore.

## How it works

1. It reads the whole playlist through YouTube's `browse` API, 100 videos per request, so it does not need to scroll the page or wait for lazy loading.
2. It sorts by duration. The sort is stable, and videos with no duration (live, upcoming, unavailable) go last in either direction.
3. Only videos outside the longest run already in sorted order are moved, using `edit_playlist` move actions sent 40 per request. A nearly sorted playlist needs only a few moves.
4. It re-reads the playlist and repeats, up to three passes, until the order on the server matches the target.

## Limits

- It only works on playlists you own, while signed in. Anything else reports that the playlist items have no item id.
- It refuses to sort a list it could not read completely, rather than sorting part of it.
- YouTube's internal API is undocumented and can change without notice.

## Diagnosing a sort on a private playlist

Capture these in order and stop at the first step that works:

1. **Testing mode.** Open the playlist, tick **Testing mode**, click **Shortest first**, and copy the panel's status line. This contains only counts.
2. **Diagnostics.** If step 1 shows an error, paste [diagnose-playlist.js](diagnose-playlist.js) into the DevTools console on the same page and send the report it prints, which is also copied to the clipboard. Chrome asks you to type `allow pasting` the first time.

   The report is read-only. It contains counts, true/false flags, data-structure key names and HTTP status codes. It has no titles, video ids, playlist ids, item ids, cookies or tokens. The only free text is short thumbnail-badge labels such as `LIVE` or `SHORTS`. Read it before sending it.
3. **Real sort.** Copy the status line. If it shows an error, also copy the console line that starts with `[YT duration sort]`. Its message is YouTube's generic error text.

Do not share the `[TESTING] planned moves` console entry. It lists playlist item ids. They are opaque, but there is no need to share them.

## Testing status

- Reading a 394-video public playlist signed out (4 pages, about 2.5 s) and parsing every duration, checked in October 2026. The move planner was checked offline against 6,000 random playlists using YouTube's sequential move semantics.
- Reading a 1,431-video Watch Later signed in: Testing mode reported 1,165 moves in 30 requests, and every video had an item id and a duration.
- Not yet checked: a real sort, which sends `edit_playlist` requests.

## Licence

GPL-2.0, as for the original. See [LICENSE](LICENSE).
