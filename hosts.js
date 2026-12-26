// hosts.js
// client-side code
//
// Where the client talks to: this same server ("local mode", base "") or a book
// host reached through the hub ("hub mode", base "/h/<hostId>", see
// docs/6.plan_book-hosts.md). Loaded as a classic script before list.js and
// viewer.js; the only global it defines is `Hosts`.

const Hosts = (() => {
    const STORE = "library.hosts";
    const match = location.pathname.match(/^\/h\/([A-Za-z0-9_-]+)(?=\/|$)/);
    const hostId = match ? match[1] : "";
    const base = match ? `/h/${match[1]}` : "";

    // { <hostId>: { token, name, added, last } }
    const read = () => {
        try {
            const value = JSON.parse(localStorage.getItem(STORE) || "{}");

            return value && typeof value === "object" && !Array.isArray(value) ? value : {};
        } catch (err) {
            return {};
        }
    };
    const write = (table) => {
        try {
            localStorage.setItem(STORE, JSON.stringify(table));
        } catch (err) {
            // storage disabled: the token lives only in this page's address
        }
    };

    const token = (id = hostId) => (read()[id] || {}).token || "";
    const setToken = (id, value, name) => {
        const table = read();
        const old = table[id] || {};
        table[id] = { ...old, token: value || old.token || "", name: name || old.name || "", added: old.added || Date.now(), last: Date.now() };
        write(table);
    };
    // remember a host without changing its token
    const remember = (id, name) => setToken(id, "", name);
    const forget = (id) => {
        const table = read();
        delete table[id];
        write(table);
        // drop the session cookie too (the cookie is HttpOnly: only the hub can clear it)
        fetch(`/h/${id}/api/session`, { method: "DELETE", credentials: "same-origin" }).catch(() => null);
    };
    const known = () => Object.entries(read()).map(([id, info]) => ({ hostId: id, ...info }))
        .sort((a, b) => (b.last || 0) - (a.last || 0));

    // First visit with a link like /h/<id>/list.html#t=<token>: keep the token, then
    // remove the fragment so that it is not left in the address bar or in bookmarks
    const pickUpFragment = () => {
        if (!hostId || !location.hash) {
            return;
        }
        const params = new URLSearchParams(location.hash.substring(1));
        const t = params.get("t");
        if (!t) {
            return;
        }
        setToken(hostId, t);
        params.delete("t");
        const rest = params.toString();
        history.replaceState(history.state, "", location.pathname + location.search + (rest ? `#${rest}` : ""));
    };
    pickUpFragment();

    const url = (path) => `${base}/${path.replace(/^\//, "")}`;
    // Images and the viewers' file loaders cannot send a header: the hub gives this browser a
    // session cookie (HttpOnly, scoped to /h/<hostId>/) in exchange for the token. `ready` resolves
    // once that is done; apiFetch waits for it, and pages must await it before loading files or covers.
    const ready = base && token()
        ? fetch(url("api/session"), { method: "POST", headers: { Authorization: `Bearer ${token()}` }, credentials: "same-origin" }).catch(() => null)
        : Promise.resolve();

    // fetch through the host, with the token in the Authorization header
    const apiFetch = async (path, opts = {}) => {
        await ready;
        const headers = new Headers(opts.headers || {});
        const t = token();
        if (t) {
            headers.set("Authorization", `Bearer ${t}`);
        }

        return fetch(url(path), { ...opts, headers });
    };

    // POST a JSON body (a bookmark or a note) with the token in the Authorization header: the hub
    // accepts writes only that way, never with the session cookie alone
    // (X-Visitor-Id tells the hub which of this visitor's own sockets made the change, so that it is not echoed to it)
    const post = (path, body) => apiFetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(events && events.selfId ? { "X-Visitor-Id": events.selfId } : {}) },
        body: JSON.stringify(body)
    });

    // Does this browser's token exist, and what may it do? Resolves {ok, write (bookmarks and notes: the token's own write),
    // roomWrite (move books and edit sections: the token's write, or the host switch guestWrite), owner (may flip the switch),
    // guestWrite (the host switch)}; never rejects.
    const whoami = async () => {
        try {
            const res = await apiFetch("api/whoami");
            if (!res.ok) {
                return { ok: false, write: false, roomWrite: false, owner: false, guestWrite: false };
            }
            const body = await res.json();
            // `write` of the host's answer is the effective one for the room; `tokenWrite` is the token's own
            const own = typeof body.tokenWrite === "boolean" ? body.tokenWrite : body.write === true;

            return { ok: body.ok === true, write: own, roomWrite: body.write === true, owner: body.owner === true, guestWrite: body.guestWrite === true };
        } catch (err) {
            return { ok: false, write: false, roomWrite: false, owner: false, guestWrite: false };
        }
    };

    const id = (bookId) => encodeURIComponent(bookId);
    const urls = {
        books: () => url("api/books"),
        sections: () => url("api/sections"),
        book: (bookId) => url(`api/book/${id(bookId)}`),
        info: (bookId) => url(`api/book/${id(bookId)}/info`),
        bookmark: (bookId) => url(`api/book/${id(bookId)}/bookmark`),
        note: (bookId) => url(`api/book/${id(bookId)}/note`),
        file: (bookId) => url(`api/book/${id(bookId)}/file`),
        cover: (bookId) => url(`api/book/${id(bookId)}/cover`),
        viewer: (bookId) => url(`viewer.html?file=${id(bookId)}`),
        list: () => url("list.html")
    };

    // A sentence for the visitor when the host answers with an error status
    const explain = (status) => {
        if (status === 401) {
            return ["This library needs an invitation", "Open the link you were given to see it, with the code after the # sign. This browser has no valid code for this library."];
        }
        if (status === 403) {
            return ["This invitation does not include that", "Your code is valid, but it does not give access to this book."];
        }
        if (status === 503) {
            return ["This library is offline", "The computer that holds these books is not connected right now. Try again later."];
        }
        if (status === 404) {
            return ["Not found", "This library, or this book, does not exist on the server."];
        }

        return ["The library did not answer", `The server answered with error ${status}. Try again later.`];
    };

    // Channel between the pages of one visitor on the hub (the 3D room tells a reader page which book
    // to open). Only in hub mode; `/h/<hostId>/_events` takes the session cookie. Messages:
    // {t:"open", bookId} to send; {t:"delivered", n} answers it; {t:"open", bookId} arrives from others.
    const events = (() => {
        if (!base) {
            return null;
        }
        const handlers = new Set();
        const presenceHandlers = new Set(); // roster, join, leave and pose messages (3D room presence)
        const sharedHandlers = new Set(); // move, section and rejected messages (shared changes by writers)
        const settingsHandlers = new Set(); // {t:"settings", guestWrite} (the owner changed the host switch)
        let lastSettings = null;
        let selfId = "";
        const earlyPresence = []; // received before the first presence handler was added (the roster comes at connect)
        const waiting = [];
        let socket = null;
        let started = false;
        // A connection lost without a word (wifi gone, headset asleep) leaves a socket that looks open and never closes: the
        // hub answers every ping, so a socket that stays silent is given up and another one is opened.
        const PING_MS = 10000;
        const SILENT_MS = 25000;
        const CONNECT_MS = 10000;
        const MAX_DELAY_MS = 10000;
        let delay = 1000;
        let retry = null; // the timer of the next attempt, null while one is under way or the socket is up
        const listeners = new Set();
        const state = (up) => listeners.forEach((fn) => fn(up));

        const again = () => {
            retry = setTimeout(open, delay);
            delay = Math.min(delay * 2, MAX_DELAY_MS);
        };

        const open = async () => {
            retry = null;
            await ready;
            const scheme = location.protocol === "https:" ? "wss:" : "ws:";
            let ws;
            try {
                ws = new WebSocket(`${scheme}//${location.host}${base}/_events`);
            } catch (err) {
                again();

                return;
            }
            let timer = null;
            let connecting = null;
            let heard = Date.now();
            let dead = false;
            // once per socket: on its close event, or without waiting for it (it can take minutes on a dead link)
            const drop = () => {
                if (dead) {
                    return;
                }
                dead = true;
                clearTimeout(connecting);
                clearInterval(timer);
                try {
                    ws.close();
                } catch (err) {
                    // already closed
                }
                if (socket === ws) {
                    socket = null;
                    state(false);
                }
                waiting.splice(0).forEach((w) => w(0));
                again();
            };
            connecting = setTimeout(drop, CONNECT_MS);
            ws.addEventListener("open", () => {
                if (dead) {
                    return;
                }
                clearTimeout(connecting);
                socket = ws;
                delay = 1000;
                heard = Date.now();
                state(true);
                timer = setInterval(() => {
                    if (Date.now() - heard > SILENT_MS) {
                        drop();

                        return;
                    }
                    try {
                        ws.send(JSON.stringify({ t: "ping" }));
                    } catch (err) {
                        // closing
                    }
                }, PING_MS);
            });
            ws.addEventListener("message", (e) => {
                if (dead) {
                    return;
                }
                heard = Date.now();
                let msg;
                try {
                    msg = JSON.parse(e.data);
                } catch (err) {
                    return;
                }
                if (msg && msg.t === "delivered") {
                    const w = waiting.shift();
                    if (w) {
                        w(Number(msg.n) || 0);
                    }
                } else if (msg && msg.t === "open" && /^[0-9a-f]{24}$/.test(String(msg.bookId))) {
                    handlers.forEach((fn) => fn(msg));
                } else if (msg && msg.t === "settings" && typeof msg.guestWrite === "boolean") {
                    lastSettings = { guestWrite: msg.guestWrite };
                    settingsHandlers.forEach((fn) => fn(lastSettings));
                } else if (msg && (msg.t === "move" || msg.t === "section" || msg.t === "rejected" || msg.t === "saved")) {
                    sharedHandlers.forEach((fn) => fn(msg));
                } else if (msg && (msg.t === "pose" || msg.t === "roster" || msg.t === "join" || msg.t === "leave")) {
                    if (msg.t === "roster" && /^[0-9a-f]{8}$/.test(String(msg.you))) {
                        selfId = msg.you;
                    }
                    if (presenceHandlers.size === 0) {
                        if (msg.t !== "pose" && earlyPresence.length < 200) {
                            earlyPresence.push(msg);
                        }
                    } else {
                        presenceHandlers.forEach((fn) => fn(msg));
                    }
                }
            });
            ws.addEventListener("close", drop);
        };

        // the page is back in front, or the network is: do not wait for the next attempt
        const wake = () => {
            if (retry !== null && document.visibilityState !== "hidden") {
                clearTimeout(retry);
                delay = 1000;
                open();
            }
        };
        window.addEventListener("online", wake);
        document.addEventListener("visibilitychange", wake);

        return {
            connect: () => {
                if (!started) {
                    started = true;
                    open();
                }
            },
            // calls fn(true|false) when the socket goes up or down
            onState: (fn) => listeners.add(fn),
            get connected() {
                return Boolean(socket);
            },
            on: (fn) => handlers.add(fn),
            // id of this socket on the hub (known after the first message)
            get selfId() {
                return selfId;
            },
            // shared changes of the writers: fn(msg) for {t:"move", k, id, p, r|q, final, from}, {t:"section", action, section}
            // and, for our own final moves, {t:"saved", k, id, p} once the host saved it or {t:"rejected", k, id, p, status}
            onShared: (fn) => sharedHandlers.add(fn),
            // the latest {guestWrite} the hub told us (null before the first message), and fn({guestWrite}) on each change
            get settings() {
                return lastSettings;
            },
            onSettings: (fn) => settingsHandlers.add(fn),
            // owner only (the hub ignores anybody else): ask the host to turn "guests may edit" on or off. The new value
            // comes back to everybody (this socket too) as a settings message; nothing is assumed before. false when the socket is down
            setGuestWrite: (value) => {
                if (!socket || typeof value !== "boolean") {
                    return false;
                }
                try {
                    socket.send(JSON.stringify({ t: "settings", guestWrite: value }));

                    return true;
                } catch (err) {
                    return false;
                }
            },
            // presence of the other visitors: fn(msg) for {t:"roster"|"join"|"leave"|"pose", ...}
            onPresence: (fn) => {
                presenceHandlers.add(fn);
                earlyPresence.splice(0).forEach((m) => fn(m));
            },
            // fire and forget (no `delivered` answer expected); false when the socket is down
            sendPresence: (obj) => {
                // a closed socket drops what it is given without an error: say it was not sent
                if (!socket || socket.readyState !== WebSocket.OPEN) {
                    return false;
                }
                try {
                    socket.send(JSON.stringify(obj));

                    return true;
                } catch (err) {
                    return false;
                }
            },
            // resolves with the number of other pages that received it (0: nobody, no connection or no answer in 1.5 s)
            send: (obj) => new Promise((resolve) => {
                if (!socket) {
                    resolve(0);

                    return;
                }
                const w = (n) => {
                    clearTimeout(timer);
                    resolve(n);
                };
                const timer = setTimeout(() => {
                    const i = waiting.indexOf(w);
                    if (i >= 0) {
                        waiting.splice(i, 1);
                    }
                    resolve(0);
                }, 1500);
                waiting.push(w);
                try {
                    socket.send(JSON.stringify(obj));
                } catch (err) {
                    w(0);
                }
            })
        };
    })();

    return {
        hostId, base, isHub: Boolean(base), events,
        token, setToken, remember, forget, known,
        url, ready, apiFetch, post, whoami, urls, explain
    };
})();
