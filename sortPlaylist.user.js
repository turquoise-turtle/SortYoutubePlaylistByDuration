// ==UserScript==
// @name         Sort YouTube Playlist by Duration (API)
// @namespace    https://github.com/turquoise-turtle/SortYoutubePlaylistByDuration
// @version      4.2.0
// @description  Sorts a playlist you own (including Watch Later) by video length through YouTube's own playlist API, without simulated drag and drop.
// @author       turquoise-turtle (based on KohGeek's original)
// @homepageURL  https://github.com/turquoise-turtle/SortYoutubePlaylistByDuration
// @supportURL   https://github.com/turquoise-turtle/SortYoutubePlaylistByDuration/issues
// @downloadURL  https://raw.githubusercontent.com/turquoise-turtle/SortYoutubePlaylistByDuration/main/sortPlaylist.user.js
// @updateURL    https://raw.githubusercontent.com/turquoise-turtle/SortYoutubePlaylistByDuration/main/sortPlaylist.user.js
// @license      GPL-2.0-only
// @match        https://www.youtube.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

// Based on the ideas in KohGeek's "Sort Youtube Playlist by Duration" and LunarWerxs/YTSort,
// rewritten to read the playlist from the API instead of scrolling the page, and to move only
// the videos that are out of place (every video outside the longest already-ordered run).
// No analytics, no third-party requests: everything goes to www.youtube.com.

(() => {
    "use strict";

    const page = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
    if (page.__ytDurationSortLoaded) {
        return;
    }
    page.__ytDurationSortLoaded = true;

    // edit_playlist applies a batch of moves in order. 40 per request has been used against the
    // live site by YTSort; larger batches have not been verified.
    const BATCH_SIZE = 40;
    const BATCH_PAUSE_MS = 250;
    const MAX_PASSES = 3;
    const MAX_PAGES = 200;

    let busy = false;
    let stopRequested = false;
    let panel = null;
    let statusLine = null;

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    const cfg = (key) => {
        const ytcfg = page.ytcfg;
        if (!ytcfg) {
            return undefined;
        }
        return typeof ytcfg.get === "function" ? ytcfg.get(key) : ytcfg.data_ && ytcfg.data_[key];
    };

    const getCookie = (name) => {
        const match = document.cookie.match(new RegExp("(?:^|; )" + name.replace(/[.$?*|{}()[\]\\/+^]/g, "\\$&") + "=([^;]*)"));
        return match ? match[1] : null;
    };

    const sha1Hex = async (text) => {
        const buffer = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
        return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
    };

    // The same header YouTube's own client builds. Any one of the three cookies is enough, but
    // sending all that exist matches what the site does and survives Google retiring one.
    const authHeader = async () => {
        const origin = "https://www.youtube.com";
        const timestamp = Math.floor(Date.now() / 1000);
        const parts = [];
        for (const [cookie, scheme] of [["SAPISID", "SAPISIDHASH"], ["__Secure-1PAPISID", "SAPISID1PHASH"], ["__Secure-3PAPISID", "SAPISID3PHASH"]]) {
            const value = getCookie(cookie);
            if (value) {
                parts.push(scheme + " " + timestamp + "_" + await sha1Hex(timestamp + " " + value + " " + origin));
            }
        }
        return parts.join(" ");
    };

    const api = async (endpoint, body) => {
        const headers = {
            "Content-Type": "application/json",
            "X-Origin": "https://www.youtube.com",
            "X-Youtube-Client-Name": String(cfg("INNERTUBE_CONTEXT_CLIENT_NAME") || 1),
            "X-Youtube-Client-Version": String(cfg("INNERTUBE_CONTEXT_CLIENT_VERSION") || "")
        };
        const auth = await authHeader();
        if (auth) {
            headers["Authorization"] = auth;
        }
        // Without these, a second signed-in Google account or a brand channel edits the wrong playlist owner.
        const sessionIndex = cfg("SESSION_INDEX");
        if (sessionIndex !== undefined && sessionIndex !== null) {
            headers["X-Goog-AuthUser"] = String(sessionIndex);
        }
        const pageId = cfg("DELEGATED_SESSION_ID");
        if (pageId) {
            headers["X-Goog-PageId"] = String(pageId);
        }

        const response = await fetch("/youtubei/v1/" + endpoint + "?prettyPrint=false", {
            method: "POST",
            credentials: "same-origin",
            headers: headers,
            body: JSON.stringify(Object.assign({ context: cfg("INNERTUBE_CONTEXT") }, body))
        });
        let json = null;
        try {
            json = await response.json();
        } catch (e) {
            json = null;
        }
        if (!response.ok) {
            const message = json && json.error && json.error.message;
            throw new Error(endpoint + " returned HTTP " + response.status + (message ? ": " + message : ""));
        }
        return json || {};
    };

    const parseDuration = (text) => {
        if (typeof text !== "string" || !/^\d+(:\d{1,2}){1,2}$/.test(text.trim())) {
            return null;
        }
        return text.trim().split(":").reduce((total, part) => total * 60 + Number(part), 0);
    };

    const findKey = (node, key) => {
        if (!node || typeof node !== "object") {
            return undefined;
        }
        if (Object.prototype.hasOwnProperty.call(node, key)) {
            return node[key];
        }
        for (const value of Object.values(node)) {
            const found = findKey(value, key);
            if (found !== undefined) {
                return found;
            }
        }
        return undefined;
    };

    // continuationItemViewModel nests one continuationCommand inside another and only the inner
    // one carries the token, so a first-match key search is not enough.
    const findToken = (node) => {
        if (!node || typeof node !== "object") {
            return null;
        }
        if (node.continuationCommand && typeof node.continuationCommand.token === "string") {
            return node.continuationCommand.token;
        }
        for (const value of Object.values(node)) {
            const token = findToken(value);
            if (token) {
                return token;
            }
        }
        return null;
    };

    const lockupDuration = (lockup) => {
        let found = null;
        const walk = (node) => {
            if (found !== null || !node || typeof node !== "object") {
                return;
            }
            if (node.thumbnailBadgeViewModel) {
                found = parseDuration(node.thumbnailBadgeViewModel.text);
                if (found !== null) {
                    return;
                }
            }
            Object.values(node).forEach(walk);
        };
        walk(lockup.contentImage || lockup);
        return found;
    };

    // Titles are only used in the exported backup, so a missing one is left blank.
    const toItem = (entry) => {
        if (entry.playlistVideoRenderer && entry.playlistVideoRenderer.videoId) {
            const r = entry.playlistVideoRenderer;
            const seconds = Number.parseInt(r.lengthSeconds, 10);
            const title = r.title?.simpleText || (r.title?.runs || []).map((run) => run.text).join("");
            return { videoId: r.videoId, setVideoId: r.setVideoId || null, seconds: Number.isFinite(seconds) ? seconds : null, title };
        }
        if (entry.lockupViewModel && entry.lockupViewModel.contentType === "LOCKUP_CONTENT_TYPE_VIDEO") {
            const l = entry.lockupViewModel;
            const title = l.metadata?.lockupMetadataViewModel?.title?.content || "";
            return { videoId: l.contentId, setVideoId: findKey(l, "setVideoId") || null, seconds: lockupDuration(l), title };
        }
        return null;
    };

    // A playlist page carries more than one continuation (the video list and related sections).
    // Only the one sitting in the same array as the videos leads to more videos; following the
    // others returns an empty page and silently truncates the list at 100.
    const harvest = (root, items) => {
        let token = null;
        const walk = (node) => {
            if (!node || typeof node !== "object") {
                return;
            }
            if (Array.isArray(node)) {
                let hasVideos = false;
                let siblingToken = null;
                for (const entry of node) {
                    const item = entry && toItem(entry);
                    if (item) {
                        items.push(item);
                        hasVideos = true;
                    } else if (entry && (entry.continuationItemRenderer || entry.continuationItemViewModel)) {
                        siblingToken = findToken(entry) || siblingToken;
                    } else {
                        walk(entry);
                    }
                }
                if (hasVideos && siblingToken) {
                    token = siblingToken;
                }
                return;
            }
            Object.values(node).forEach(walk);
        };
        walk(root);
        return token;
    };

    const fetchPlaylist = async (listId) => {
        const items = [];
        let token = harvest(await api("browse", { browseId: "VL" + listId }), items);
        let pages = 1;
        while (token) {
            if (stopRequested) {
                throw new Error("Stopped.");
            }
            if (pages >= MAX_PAGES) {
                throw new Error("Playlist has more than " + MAX_PAGES * 100 + " videos; stopping rather than work from a partial list.");
            }
            const previous = token;
            token = harvest(await api("browse", { continuation: token }), items);
            if (token === previous) {
                throw new Error("YouTube returned the same page twice; stopping rather than work from a partial list.");
            }
            pages++;
            setStatus("Reading playlist... " + items.length + " videos");
        }
        return items;
    };

    // Videos with no duration (live, upcoming, unavailable) go last in either direction.
    // Array.prototype.sort is stable, so equal durations keep their current order and do not move.
    const targetOrder = (items, mode) => {
        const sign = mode === "desc" ? -1 : 1;
        return items.slice().sort((a, b) => {
            if (a.seconds === null || b.seconds === null) {
                return (a.seconds === null) - (b.seconds === null);
            }
            return sign * (a.seconds - b.seconds);
        });
    };

    // Indices (into target) of a longest increasing subsequence of current positions. Those
    // videos are already in the right relative order and never need to move.
    const keepSet = (current, target) => {
        const position = new Map(current.map((item, index) => [item.setVideoId, index]));
        const seq = target.map((item) => position.get(item.setVideoId));
        const tails = [];
        const tailIndex = [];
        const parent = new Array(seq.length).fill(-1);
        seq.forEach((value, i) => {
            let lo = 0;
            let hi = tails.length;
            while (lo < hi) {
                const mid = (lo + hi) >> 1;
                if (tails[mid] < value) {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            tails[lo] = value;
            tailIndex[lo] = i;
            parent[i] = lo > 0 ? tailIndex[lo - 1] : -1;
        });
        const keep = new Set();
        for (let i = tails.length ? tailIndex[tails.length - 1] : -1; i !== -1; i = parent[i]) {
            keep.add(i);
        }
        return keep;
    };

    // Walking the target in order and placing each moved video directly after its target
    // predecessor yields the target order: the kept videos are already ordered, and each moved
    // video lands immediately after the one that must precede it. No predecessor means the top.
    const planMoves = (current, target) => {
        const keep = keepSet(current, target);
        const actions = [];
        target.forEach((item, j) => {
            if (keep.has(j)) {
                return;
            }
            const action = { action: "ACTION_MOVE_VIDEO_AFTER", setVideoId: item.setVideoId };
            if (j > 0) {
                action.movedSetVideoIdPredecessor = target[j - 1].setVideoId;
            }
            actions.push(action);
        });
        return actions;
    };

    // target is a sorted copy of the same item objects, so compare identity. Comparing
    // setVideoId would report a playlist you do not own (every id null) as already sorted.
    const sameOrder = (a, b) => a.length === b.length && a.every((item, i) => item === b[i]);

    const sendBatch = async (listId, actions) => {
        let lastError = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                const result = await api("browse/edit_playlist", { playlistId: listId, actions: actions });
                if (result.status && result.status !== "STATUS_SUCCEEDED") {
                    throw new Error("edit_playlist status " + result.status);
                }
                return;
            } catch (e) {
                lastError = e;
                await sleep(500 * attempt);
            }
        }
        throw lastError;
    };

    const currentListId = () => {
        const listId = new URLSearchParams(location.search).get("list");
        if (!listId) {
            throw new Error("No playlist id in the address.");
        }
        if (!cfg("INNERTUBE_CONTEXT")) {
            throw new Error("YouTube page configuration not found. Reload the page and try again.");
        }
        return listId;
    };

    const formatLength = (seconds) => {
        if (seconds < 60) {
            return seconds + " s";
        }
        const minutes = Math.round(seconds / 60);
        const hours = Math.floor(minutes / 60);
        return (hours ? hours.toLocaleString() + " h " : "") + (minutes % 60) + " min";
    };

    // Live, upcoming and unavailable videos have no duration, so they are counted but not timed.
    const lengthSummary = (items) => {
        const timed = items.filter((item) => item.seconds !== null);
        const total = timed.reduce((sum, item) => sum + item.seconds, 0);
        const unknown = items.length - timed.length;
        return items.length.toLocaleString() + (items.length === 1 ? " video, " : " videos, ") + formatLength(total) + " in total"
            + (unknown ? " (" + unknown.toLocaleString() + " without a duration not counted)" : "") + ".";
    };

    // Read-only, so it also works on playlists the user does not own and while signed out.
    const runTotal = async () => {
        const listId = currentListId();
        setStatus("Reading playlist...");
        const items = await fetchPlaylist(listId);
        if (!items.length) {
            throw new Error("Playlist is empty or could not be read.");
        }
        setStatus(lengthSummary(items));
    };

    // A sort replaces the saved order and YouTube keeps no history of it, so the order is saved
    // to a file the browser downloads. It holds titles and ids, so it stays on this computer.
    const saveBackup = (listId, items) => {
        const now = new Date();
        const pad = (n) => String(n).padStart(2, "0");
        const stamp = now.getFullYear() + "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate()) + "-" + pad(now.getHours()) + pad(now.getMinutes());
        const name = (listId === "WL" ? "watch-later" : "playlist-" + listId) + "-order-" + stamp + ".json";
        const backup = {
            format: "yt-duration-sort-order",
            formatVersion: 1,
            playlistId: listId,
            playlistTitle: document.title.replace(/ - YouTube$/, ""),
            savedAt: now.toISOString(),
            count: items.length,
            items: items.map((item, index) => ({
                position: index + 1,
                title: item.title,
                videoId: item.videoId,
                setVideoId: item.setVideoId,
                seconds: item.seconds
            }))
        };
        const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 1)], { type: "application/json" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
        return name;
    };

    // Read-only, like the total.
    const runExport = async () => {
        const listId = currentListId();
        setStatus("Reading playlist...");
        const items = await fetchPlaylist(listId);
        if (!items.length) {
            throw new Error("Playlist is empty or could not be read.");
        }
        setStatus("Saved the order of " + items.length.toLocaleString() + " videos as " + saveBackup(listId, items) + " in your downloads.");
    };

    const runSort = async (mode, testingMode) => {
        const listId = currentListId();
        const prefix = testingMode ? "[TESTING] " : "";
        let totalMoves = 0;
        let backupName = null;
        const backupNote = () => (backupName ? " The order before sorting was saved as " + backupName + "." : "");

        try {
            for (let pass = 1; pass <= MAX_PASSES; pass++) {
                setStatus(prefix + "Reading playlist...");
                const items = await fetchPlaylist(listId);
                if (!items.length) {
                    throw new Error("Playlist is empty or could not be read.");
                }
                const unknown = items.filter((item) => item.seconds === null).length;
                const target = targetOrder(items, mode);
                if (sameOrder(items, target)) {
                    const note = unknown ? " (" + unknown + " without a duration placed last)" : "";
                    setStatus(prefix + (totalMoves ? "Sorted " + items.length + " videos with " + totalMoves + " moves" : "Already sorted: " + items.length + " videos") + note + "." + backupNote(), totalMoves > 0 && !testingMode);
                    return;
                }
                const missing = items.filter((item) => !item.setVideoId).length;
                if (missing) {
                    throw new Error(missing + " of " + items.length + " videos have no playlist item id. You can only sort playlists you own, while signed in.");
                }
                const actions = planMoves(items, target);
                if (testingMode) {
                    setStatus(prefix + "Would move " + actions.length + " of " + items.length + " videos in " + Math.ceil(actions.length / BATCH_SIZE) + " requests" + (unknown ? "; " + unknown + " without a duration would go last" : "") + ". Nothing was changed.");
                    console.info("[YT duration sort] [TESTING] planned moves", actions);
                    return;
                }
                // Only before the first move: later passes start from an order this sort changed.
                if (!backupName) {
                    backupName = saveBackup(listId, items);
                }
                for (let i = 0; i < actions.length; i += BATCH_SIZE) {
                    if (stopRequested) {
                        throw new Error("Stopped after " + totalMoves + " moves. Run again to finish.");
                    }
                    const chunk = actions.slice(i, i + BATCH_SIZE);
                    await sendBatch(listId, chunk);
                    totalMoves += chunk.length;
                    setStatus("Pass " + pass + ": moved " + (i + chunk.length) + " / " + actions.length);
                    await sleep(BATCH_PAUSE_MS);
                }
            }
        } catch (e) {
            e.message += backupNote();
            throw e;
        }
        throw new Error("Playlist still not in order after " + MAX_PASSES + " passes (" + totalMoves + " moves sent). It may be changing while sorting." + backupNote());
    };

    // Styled to match the translucent pill buttons on the playlist header card rather than by
    // reusing YouTube's own button classes, which are renamed from time to time.
    const CSS = `
.ytds-block { margin-top: 12px; font: 400 14px/20px Roboto, Arial, sans-serif; color: #ffffff; }
.ytds-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.ytds-label { font-weight: 500; }
.ytds-label, .ytds-check { flex-basis: 100%; }
.ytds-btn { height: 36px; padding: 0 16px; border: 0; border-radius: 18px; background: rgba(255, 255, 255, 0.1); color: inherit; font: 500 14px/36px Roboto, Arial, sans-serif; cursor: pointer; backdrop-filter: blur(16px); }
.ytds-btn:hover { background: rgba(255, 255, 255, 0.2); }
.ytds-btn:disabled { opacity: 0.5; cursor: default; }
.ytds-check { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; font-size: 13px; }
.ytds-status { margin-top: 6px; font-size: 13px; color: rgba(255, 255, 255, 0.7); overflow-wrap: anywhere; }
.ytds-status:empty { display: none; }
.ytds-floating { position: fixed; right: 16px; bottom: 16px; z-index: 9999; max-width: 340px; margin: 0; padding: 10px 12px; border-radius: 12px; background: #0f0f0f; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.5); }
`;

    const setStatus = (text, offerReload) => {
        if (!statusLine) {
            return;
        }
        statusLine.textContent = text;
        panel.querySelector("[data-role=reload]").hidden = !offerReload;
    };

    const setBusy = (value) => {
        busy = value;
        if (!panel) {
            return;
        }
        for (const element of panel.querySelectorAll("[data-role=sort]")) {
            element.disabled = value;
        }
        panel.querySelector("[data-role=stop]").hidden = !value;
    };

    const button = (label, role, onClick) => {
        const element = document.createElement("button");
        element.type = "button";
        element.className = "ytds-btn";
        element.dataset.role = role;
        element.textContent = label;
        element.addEventListener("click", onClick);
        return element;
    };

    const start = async (task) => {
        if (busy) {
            return;
        }
        setBusy(true);
        stopRequested = false;
        const testingMode = panel.querySelector("[data-role=testing]").checked;
        try {
            await task(testingMode);
        } catch (e) {
            setStatus("Error: " + e.message);
            console.error("[YT duration sort]", e);
        } finally {
            setBusy(false);
        }
    };

    const buildPanel = () => {
        const style = document.createElement("style");
        style.textContent = CSS;
        document.head.appendChild(style);

        panel = document.createElement("div");
        panel.className = "ytds-block";

        const row = document.createElement("div");
        row.className = "ytds-row";
        const label = document.createElement("span");
        label.className = "ytds-label";
        label.textContent = "Sort by duration";
        row.appendChild(label);
        row.appendChild(button("Shortest first", "sort", () => start((testingMode) => runSort("asc", testingMode))));
        row.appendChild(button("Longest first", "sort", () => start((testingMode) => runSort("desc", testingMode))));
        const total = button("Total length", "sort", () => start(runTotal));
        total.title = "Read the playlist and add up its video lengths, without changing anything.";
        row.appendChild(total);
        const exportOrder = button("Export order", "sort", () => start(runExport));
        exportOrder.title = "Save the playlist's current order to a file. A real sort also saves one before its first move.";
        row.appendChild(exportOrder);
        const stop = button("Stop", "stop", () => {
            stopRequested = true;
            setStatus("Stopping after the current request...");
        });
        stop.hidden = true;
        row.appendChild(stop);

        const testingLabel = document.createElement("label");
        testingLabel.className = "ytds-check";
        const testing = document.createElement("input");
        testing.type = "checkbox";
        testing.dataset.role = "testing";
        testingLabel.appendChild(testing);
        testingLabel.appendChild(document.createTextNode("Testing mode"));
        testingLabel.title = "Plan only: report how many moves the sort needs, without changing the playlist.";
        row.appendChild(testingLabel);
        panel.appendChild(row);

        statusLine = document.createElement("div");
        statusLine.className = "ytds-status";
        panel.appendChild(statusLine);

        const reload = button("Reload to see the new order", "reload", () => location.reload());
        reload.hidden = true;
        reload.style.marginTop = "6px";
        panel.appendChild(reload);
    };

    const isPlaylistPage = () => location.pathname === "/playlist" && new URLSearchParams(location.search).has("list");

    // YouTube keeps hidden copies of the header in the page, so only a visible one will do.
    const isVisible = (element) => element.offsetParent !== null;

    const findAnchor = () => {
        const row = Array.from(document.querySelectorAll(".ytFlexibleActionsViewModelActionRow")).find(isVisible);
        if (row) {
            return row.closest("yt-flexible-actions-view-model") || row;
        }
        // Narrow windows (about 1024 px and below, seen December 2026) render the header without
        // action rows: Play all sits straight in the button group, and the wide layout's copy with
        // its row stays in the page, hidden.
        const narrow = Array.from(document.querySelectorAll("yt-page-header-view-model yt-flexible-actions-view-model")).find(isVisible);
        if (narrow) {
            return narrow;
        }
        // Older playlist layout, still served to some accounts.
        const old = Array.from(document.querySelectorAll("ytd-playlist-header-renderer #actions, ytd-playlist-sidebar-primary-info-renderer #menu")).find(isVisible);
        return old || null;
    };

    // Give the header this long to render before falling back to the floating panel.
    const ANCHOR_GRACE_MS = 4000;
    let playlistSince = 0;

    const mount = () => {
        if (!isPlaylistPage()) {
            if (panel && panel.isConnected && !busy) {
                panel.remove();
            }
            return;
        }
        if (!panel) {
            buildPanel();
        }
        const inCard = panel.isConnected && !panel.classList.contains("ytds-floating") && isVisible(panel);
        if (inCard) {
            return;
        }
        const anchor = findAnchor();
        if (anchor) {
            panel.classList.remove("ytds-floating");
            // Moving the block is itself a mutation; only move it when it is not already in place.
            if (anchor.nextElementSibling !== panel) {
                anchor.after(panel);
            }
        } else if (Date.now() - playlistSince > ANCHOR_GRACE_MS && !panel.isConnected) {
            panel.classList.add("ytds-floating");
            document.body.appendChild(panel);
        }
    };

    // The header is rebuilt on navigation and sometimes re-rendered in place, which can drop the
    // block. Mutations come in bursts, so re-check at most every 100 ms while on a playlist page.
    // A timer rather than requestAnimationFrame, which never fires in a background tab.
    let mountQueued = false;
    const queueMount = () => {
        if (mountQueued) {
            return;
        }
        mountQueued = true;
        setTimeout(() => {
            mountQueued = false;
            mount();
        }, 100);
    };

    const onNavigate = () => {
        playlistSince = Date.now();
        if (panel && !busy) {
            setStatus("");
        }
        queueMount();
        // Covers the grace period ending with no further DOM changes.
        setTimeout(queueMount, ANCHOR_GRACE_MS + 100);
    };

    // YouTube is a single-page app; yt-navigate-finish fires after each in-app navigation.
    document.addEventListener("yt-navigate-finish", onNavigate);
    new MutationObserver(() => {
        if (isPlaylistPage() || (panel && panel.isConnected)) {
            queueMount();
        }
    }).observe(document.body, { childList: true, subtree: true });
    onNavigate();
})();