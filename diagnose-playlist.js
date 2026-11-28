// Read-only diagnostics for sortPlaylist.user.js.
// Paste into the DevTools console on a youtube.com/playlist?list=... page (Watch Later included).
// It makes no changes. The report holds counts, flags and data-structure key names only: no
// titles, video ids, playlist ids, item ids, cookies or tokens. Read it before sharing it.

(async () => {
    "use strict";

    const cfg = (key) => (typeof ytcfg.get === "function" ? ytcfg.get(key) : ytcfg.data_[key]);
    const getCookie = (name) => {
        const match = document.cookie.match(new RegExp("(?:^|; )" + name.replace(/[.$?*|{}()[\]\\/+^]/g, "\\$&") + "=([^;]*)"));
        return match ? match[1] : null;
    };
    const sha1Hex = async (text) => {
        const buffer = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
        return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
    };
    const authHeader = async () => {
        const timestamp = Math.floor(Date.now() / 1000);
        const parts = [];
        for (const [cookie, scheme] of [["SAPISID", "SAPISIDHASH"], ["__Secure-1PAPISID", "SAPISID1PHASH"], ["__Secure-3PAPISID", "SAPISID3PHASH"]]) {
            const value = getCookie(cookie);
            if (value) {
                parts.push(scheme + " " + timestamp + "_" + await sha1Hex(timestamp + " " + value + " https://www.youtube.com"));
            }
        }
        return parts.join(" ");
    };

    const report = {
        tool: "ytsort-diagnose 1",
        clientVersion: cfg("INNERTUBE_CONTEXT_CLIENT_VERSION"),
        loggedIn: cfg("LOGGED_IN"),
        sessionIndexSet: cfg("SESSION_INDEX") !== undefined && cfg("SESSION_INDEX") !== null,
        sessionIndexNonZero: Number(cfg("SESSION_INDEX")) > 0,
        brandChannel: Boolean(cfg("DELEGATED_SESSION_ID")),
        cookiesPresent: {
            SAPISID: Boolean(getCookie("SAPISID")),
            PAPISID1P: Boolean(getCookie("__Secure-1PAPISID")),
            PAPISID3P: Boolean(getCookie("__Secure-3PAPISID"))
        },
        isWatchLater: new URLSearchParams(location.search).get("list") === "WL",
        httpStatuses: [],
        pages: 0,
        entryKinds: {},
        lockupContentTypes: {},
        items: 0,
        withSetVideoId: 0,
        setVideoIdKeyPaths: {},
        withDuration: 0,
        nonDurationBadges: {},
        continuationKinds: {},
        stopReason: null
    };

    const api = async (body) => {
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
        if (report.sessionIndexSet) {
            headers["X-Goog-AuthUser"] = String(cfg("SESSION_INDEX"));
        }
        if (cfg("DELEGATED_SESSION_ID")) {
            headers["X-Goog-PageId"] = String(cfg("DELEGATED_SESSION_ID"));
        }
        const response = await fetch("/youtubei/v1/browse?prettyPrint=false", {
            method: "POST",
            credentials: "same-origin",
            headers: headers,
            body: JSON.stringify(Object.assign({ context: cfg("INNERTUBE_CONTEXT") }, body))
        });
        report.httpStatuses.push(response.status);
        if (!response.ok) {
            // YouTube's error messages are generic ("Request contains an invalid argument.").
            const json = await response.json().catch(() => null);
            report.lastError = json && json.error ? String(json.error.message).slice(0, 120) : null;
            return null;
        }
        return response.json();
    };

    const bump = (bucket, key) => {
        bucket[key] = (bucket[key] || 0) + 1;
    };

    // Key path with array indices collapsed, so it describes structure and never content.
    const keyPathTo = (node, key, path) => {
        if (!node || typeof node !== "object") {
            return null;
        }
        if (Object.prototype.hasOwnProperty.call(node, key)) {
            return path.concat(key).join(".");
        }
        for (const [k, v] of Object.entries(node)) {
            const found = keyPathTo(v, key, path.concat(Array.isArray(node) ? "[]" : k));
            if (found) {
                return found;
            }
        }
        return null;
    };

    const findToken = (node) => {
        if (!node || typeof node !== "object") {
            return null;
        }
        if (node.continuationCommand && typeof node.continuationCommand.token === "string") {
            return node.continuationCommand.token;
        }
        for (const v of Object.values(node)) {
            const t = findToken(v);
            if (t) {
                return t;
            }
        }
        return null;
    };

    const isDuration = (text) => typeof text === "string" && /^\d+(:\d{1,2}){1,2}$/.test(text.trim());

    const inspectItem = (kind, node) => {
        report.items++;
        const setPath = keyPathTo(node, "setVideoId", [kind]);
        if (setPath) {
            report.withSetVideoId++;
            bump(report.setVideoIdKeyPaths, setPath);
        }
        let hasDuration = false;
        if (kind === "playlistVideoRenderer") {
            hasDuration = Number.isFinite(Number.parseInt(node.lengthSeconds, 10));
        } else {
            const walk = (n) => {
                if (!n || typeof n !== "object") {
                    return;
                }
                if (n.thumbnailBadgeViewModel) {
                    const text = n.thumbnailBadgeViewModel.text;
                    if (isDuration(text)) {
                        hasDuration = true;
                    } else if (typeof text === "string" && text.length <= 20) {
                        bump(report.nonDurationBadges, text);
                    }
                }
                Object.values(n).forEach(walk);
            };
            walk(node.contentImage || node);
        }
        if (hasDuration) {
            report.withDuration++;
        }
    };

    const harvest = (root) => {
        let token = null;
        const walk = (node) => {
            if (!node || typeof node !== "object") {
                return;
            }
            if (Array.isArray(node)) {
                let hasVideos = false;
                let siblingToken = null;
                for (const entry of node) {
                    if (!entry || typeof entry !== "object") {
                        continue;
                    }
                    const kind = Object.keys(entry)[0];
                    if (entry.playlistVideoRenderer) {
                        bump(report.entryKinds, kind);
                        inspectItem("playlistVideoRenderer", entry.playlistVideoRenderer);
                        hasVideos = true;
                    } else if (entry.lockupViewModel) {
                        bump(report.entryKinds, kind);
                        bump(report.lockupContentTypes, String(entry.lockupViewModel.contentType));
                        if (entry.lockupViewModel.contentType === "LOCKUP_CONTENT_TYPE_VIDEO") {
                            inspectItem("lockupViewModel", entry.lockupViewModel);
                            hasVideos = true;
                        }
                    } else if (entry.continuationItemRenderer || entry.continuationItemViewModel) {
                        siblingToken = findToken(entry) || siblingToken;
                    } else {
                        walk(entry);
                    }
                }
                if (hasVideos && siblingToken) {
                    token = siblingToken;
                    bump(report.continuationKinds, "sibling-of-videos");
                } else if (siblingToken) {
                    bump(report.continuationKinds, "elsewhere-ignored");
                }
                return;
            }
            Object.values(node).forEach(walk);
        };
        walk(root);
        return token;
    };

    try {
        const listId = new URLSearchParams(location.search).get("list");
        let data = await api({ browseId: "VL" + listId });
        let token = data ? harvest(data) : null;
        report.pages = data ? 1 : 0;
        while (token && report.pages < 200) {
            const previous = token;
            data = await api({ continuation: token });
            if (!data) {
                report.stopReason = "continuation request failed";
                break;
            }
            token = harvest(data);
            report.pages++;
            if (token === previous) {
                report.stopReason = "same token twice";
                break;
            }
        }
        report.stopReason = report.stopReason || (data ? "no more pages" : "first request failed");
        const countText = (document.querySelector("yt-content-metadata-view-model, ytd-playlist-byline-renderer, .metadata-stats") || {}).textContent || "";
        const countMatch = countText.replace(/,/g, "").match(/(\d+)\s+video/i);
        report.pageHeaderCount = countMatch ? Number(countMatch[1]) : null;
    } catch (e) {
        report.stopReason = "error: " + e.name + ": " + String(e.message).slice(0, 120);
    }

    const text = JSON.stringify(report, null, 2);
    console.log(text);
    if (typeof copy === "function") {
        copy(text);
        console.log("Report copied to the clipboard.");
    }
})();