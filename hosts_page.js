// hosts_page.js
// client-side code: the /hosts page (hosts.html). DOM nodes only, no innerHTML.

const _h = (tag, text, attrs = {}) => {
    const el = document.createElement(tag);
    if (text !== undefined) {
        el.textContent = text;
    }
    for (const [key, value] of Object.entries(attrs)) {
        el.setAttribute(key, value);
    }

    return el;
};

// the link you were given: https://<hub>/h/<hostId>/list.html#t=<token>
const parseInvitation = (text) => {
    let link;
    try {
        link = new URL(text.trim(), location.href);
    } catch (err) {
        return null;
    }
    const m = link.pathname.match(/^\/h\/([A-Za-z0-9_-]+)(?=\/|$)/);
    const token = new URLSearchParams(link.hash.substring(1)).get("t") || link.searchParams.get("t") || "";

    return m ? { hostId: m[1], token } : null;
};

const renderHosts = (listEl) => {
    const hosts = Hosts.known();
    listEl.replaceChildren();
    if (!hosts.length) {
        listEl.append(
            _h("h2", "No libraries yet", { class: "notice__title" }),
            _h("p", "Paste the link you were given below, or open it directly.", { class: "notice__text" })
        );

        return;
    }
    const ul = _h("ul", undefined, { class: "hosts" });
    for (const host of hosts) {
        const li = _h("li", undefined, { class: "host" });
        const text = _h("div");
        text.append(_h("h2", host.name || "Library", { class: "host__name" }), _h("p", host.hostId, { class: "host__id" }));
        const actions = _h("div", undefined, { class: "host__actions" });
        actions.appendChild(_h("a", "Open", { class: "btn btn--primary", href: `/h/${encodeURIComponent(host.hostId)}/list.html` }));
        actions.appendChild(_h("a", "Open in 3D room", { class: "btn", href: `/h/${encodeURIComponent(host.hostId)}/index.html` }));
        const forget = _h("button", "Forget", { type: "button", class: "link link--danger" });
        forget.addEventListener("click", () => {
            Hosts.forget(host.hostId);
            renderHosts(listEl);
        });
        actions.appendChild(forget);
        li.append(text, actions);
        ul.appendChild(li);
    }
    listEl.appendChild(ul);
};

const buildHostsPage = () => {
    const page = _h("main", undefined, { class: "page" });
    const masthead = _h("header", undefined, { class: "masthead" });
    masthead.appendChild(_h("h1", "Libraries", { class: "masthead__name" }));

    const listEl = _h("div");
    const message = _h("p", "", { class: "notice__text", role: "status" });
    const input = _h("input", undefined, {
        type: "text", class: "field__input", "aria-label": "Link to a library",
        placeholder: "https://…/h/…/list.html#t=…", autocomplete: "off", spellcheck: "false"
    });
    const add = _h("button", "Add", { type: "button", class: "btn btn--primary" });
    const submit = () => {
        const invitation = parseInvitation(input.value);
        if (!invitation || !invitation.token) {
            message.textContent = "That is not a library link. It looks like https://…/h/<id>/list.html#t=<code>.";

            return;
        }
        Hosts.setToken(invitation.hostId, invitation.token);
        input.value = "";
        message.textContent = "";
        renderHosts(listEl);
    };
    add.addEventListener("click", submit);
    input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
            e.preventDefault();
            submit();
        }
    });
    const form = _h("div", undefined, { class: "hostform" });
    form.append(input, add);

    // TODO(phase 4): list the hosts that publish themselves (`listed`) once the hub has an
    // endpoint for it. None exists yet, so only the libraries whose code is stored in this browser appear.
    const future = _h("p", "Libraries that list themselves publicly will appear here later.", { class: "notice__text" });

    page.append(masthead, listEl, form, message, future);
    document.body.appendChild(page);
    renderHosts(listEl);
};

buildHostsPage();
