// invitations.js
// server-side code
// The invitations dialog of the list page: POST /?mode=invitations (library.js), from this machine only.
//   {action: "list"}                     -> {items, hub, connected}
//   {action: "add", name, own}           -> the same, after creating one (own: may also write notes and change settings)
//   {action: "rename", id, name}       -> the same, after changing the name of one
//   {action: "remove", id}               -> the same, after deleting one

// loaded when needed: a server without tokens.js must still start (host.js then refuses every visitor)
const tokensModule = () => require("./tokens.js");

// set by server.js when this library is a host of a hub
let sharing = () => null;
const setSharing = (fn) => {
  sharing = fn;
};

// the web address of the hub (HUB_URL may be written with ws: or wss:)
const webAddress = (hubUrl) => {
  const url = new URL(hubUrl);
  const protocol = url.protocol === "https:" || url.protocol === "wss:" ? "https:" : "http:";

  return `${protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
};

const state = async () => {
  const tokens = tokensModule();
  const share = sharing();
  const base = share ? `${webAddress(share.hubUrl)}/h/${share.hostId}/list.html` : null;
  const items = (await tokens.invitations()).map(({id, label, owner, write, created, expires, token}) => ({
    id,
    name: label,
    owner,
    write,
    created,
    expired: Boolean(expires) && new Date(expires).getTime() <= Date.now(),
    link: token && base ? `${base}#t=${token}` : null,
    kept: Boolean(token)
  }));

  return {items, hub: share ? webAddress(share.hubUrl) : null, connected: Boolean(share && share.connected())};
};

const bad = (message) => Object.assign(new Error(message), {status: 400});

const run = async (body) => {
  const tokens = tokensModule();
  const {action} = body || {};
  if (action === "add") {
    const name = tokens.cleanLabel(body.name);
    if (!name) {
      throw bad("Give the invitation a name");
    }
    await tokens.create({label: name, scope: {all: true}, owner: body.own === true, keep: true});
  } else if (action === "rename") {
    const name = tokens.cleanLabel(body.name);
    if (!name) {
      throw bad("Give the invitation a name");
    }
    if (!await tokens.rename(body.id, name)) {
      throw Object.assign(new Error("This invitation does not exist any more"), {status: 404});
    }
  } else if (action === "remove") {
    if (!await tokens.remove(body.id)) {
      throw Object.assign(new Error("This invitation does not exist any more"), {status: 404});
    }
  } else if (action !== "list") {
    throw bad("Unknown action");
  }

  return state();
};

module.exports = {run, setSharing};
