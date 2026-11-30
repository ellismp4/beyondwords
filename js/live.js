/* =========================================================
   Live visit: a real video call and shared writing between a
   patient, a provider and (optionally) a caregiver, each on
   their own device.

   Uses PeerJS (WebRTC). Video and audio go straight between
   the browsers. PeerJS's free public service only helps
   them find each other at the start.

   The provider is the hub: the patient and the caregiver each
   connect to the provider, and the provider passes shared things
   (messages, the summary, drawings) on to the other person.
   Private messages are never passed on.
   Depends on js/shared.js and the PeerJS script.
   ========================================================= */
BW.live = (() => {
  const { readStore } = BW;

  const ROOM = "demo-room";

  // Message types the provider passes on to everyone else in the visit.
  const RELAYED = new Set(["message", "gesture", "summary", "summary-full", "av", "drawing"]);

  let peer = null;
  let conns = {};   // remote role -> data connection
  let calls = {};   // remote role -> video call
  let media = null;
  let role = null;
  let handlers = {};
  let status = "idle";
  let stopped = true;
  let retryTimer = null;
  let idAttempts = 0;
  let silent = null;
  const callStarted = {};   // remote role -> when we last started a call to them

  const idFor = which => `beyondwords-${ROOM}-${which}`;
  const roleOf = id => String(id || "").replace(`beyondwords-${ROOM}-`, "");
  const isHub = () => role === "provider";

  /* ----- Status ----- */

  function setStatus(next) {
    if (status === next) return;
    status = next;
    handlers.status?.(status);
  }

  function refreshStatus() {
    if (stopped || !peer || !peer.open) return;
    const any = Object.values(conns).some(item => item && item.open);
    setStatus(any ? "connected" : isHub() ? "online" : "waiting-peer");
  }

  /* ----- Starting and stopping ----- */

  function start(asRole, newHandlers = {}, mediaApi = null) {
    stop();
    role = asRole;
    handlers = newHandlers;
    media = mediaApi;
    stopped = false;
    idAttempts = 0;

    if (!window.Peer) {
      setStatus("unavailable");
      return false;
    }

    setStatus("connecting");
    openPeer();
    return true;
  }

  function stop() {
    stopped = true;
    clearTimeout(retryTimer);
    Object.values(conns).forEach(item => { try { item.close(); } catch (error) { /* already closed */ } });
    Object.values(calls).forEach(item => { try { item.close(); } catch (error) { /* already closed */ } });
    try { peer?.destroy(); } catch (error) { /* already closed */ }
    conns = {};
    calls = {};
    peer = null;
    status = "idle";
  }

  function openPeer() {
    try {
      // Optional: point at a different PeerJS server (for example one you host yourself).
      const server = readStore("BeyondWordsPeerServer", null) || {};

      peer = new window.Peer(idFor(role), {
        debug: 0,
        ...(server.host ? server : {}),
        config: {
          iceServers: [
            { urls: "stun:stun.l.google.com:19302" },
            { urls: "stun:global.stun.twilio.com:3478" }
          ]
        }
      });
    } catch (error) {
      setStatus("unavailable");
      return;
    }

    const mine = peer;

    mine.on("open", () => {
      if (stopped || peer !== mine) return;
      idAttempts = 0;
      setStatus(isHub() ? "online" : "waiting-peer");
      if (!isHub()) connectToProvider();
    });

    mine.on("connection", incoming => {
      const from = roleOf(incoming.peer);
      // The provider takes the patient and the caregiver. Everyone else only talks to the provider.
      const allowed = isHub() ? (from === "patient" || from === "caregiver") : from === "provider";
      if (allowed) adopt(incoming);
      else { try { incoming.close(); } catch (error) { /* ignore */ } }
    });
    mine.on("call", incoming => answer(incoming));

    mine.on("disconnected", () => {
      if (stopped || peer !== mine) return;
      try { mine.reconnect(); } catch (error) { /* will retry on its own */ }
    });

    mine.on("error", error => {
      if (stopped || peer !== mine) return;

      if (error.type === "unavailable-id") {
        // Usually our own earlier tab or refresh that the service has not forgotten yet.
        idAttempts += 1;
        if (idAttempts > 6) { setStatus("id-taken"); return; }
        try { mine.destroy(); } catch (e) { /* ignore */ }
        peer = null;
        retryTimer = setTimeout(() => { if (!stopped) openPeer(); }, 4000);
      } else if (error.type === "peer-unavailable") {
        // The provider is not online yet. (A missed call to someone else is ignored.)
        if (!isHub() && !(conns.provider && conns.provider.open)) {
          setStatus("waiting-peer");
          scheduleConnect();
        }
      } else if (["network", "server-error", "socket-error", "socket-closed"].includes(error.type)) {
        setStatus("offline");
        retryTimer = setTimeout(() => {
          if (stopped) return;
          try { mine.destroy(); } catch (e) { /* ignore */ }
          peer = null;
          openPeer();
        }, 5000);
      }
    });
  }

  /* ----- Data connections ----- */

  function scheduleConnect() {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      if (!stopped && !isHub() && !(conns.provider && conns.provider.open)) connectToProvider();
    }, 3000);
  }

  function connectToProvider() {
    if (!peer || peer.destroyed || !peer.open) return;
    adopt(peer.connect(idFor("provider"), { reliable: true }));
  }

  function adopt(next) {
    const remote = roleOf(next.peer);
    const previous = conns[remote];
    if (previous && previous !== next) {
      try { previous.close(); } catch (error) { /* ignore */ }
    }
    conns[remote] = next;

    next.on("open", () => {
      if (conns[remote] !== next) return;
      refreshStatus();
      handlers.open?.(remote);
    });

    next.on("data", data => {
      if (conns[remote] !== next || !data || typeof data !== "object") return;

      // The provider knows who really sent a message. Everyone else trusts the
      // "from" the provider put on it when passing it along.
      const message = { ...data, from: isHub() ? remote : (data.from || remote) };

      if (isHub() && RELAYED.has(message.type)) {
        Object.entries(conns).forEach(([other, item]) => {
          if (other !== remote && item && item.open) {
            try { item.send(message); } catch (error) { /* ignore */ }
          }
        });
      }
      handlers.message?.(message);
    });

    const lost = () => {
      if (conns[remote] !== next) return;
      delete conns[remote];
      if (stopped) return;
      refreshStatus();
      handlers.close?.(remote);
      if (!isHub()) scheduleConnect();
    };

    next.on("close", lost);
    next.on("error", lost);
  }

  // isConnected() is true when anyone is connected; isConnected("caregiver") asks about one person.
  function isConnected(who) {
    if (who) return Boolean(conns[who] && conns[who].open);
    return Object.values(conns).some(item => item && item.open);
  }

  const connectedRoles = () => Object.keys(conns).filter(who => conns[who] && conns[who].open);

  // Send to the other side. The provider sends to everyone, or to one person
  // when "to" is given ("patient" or "caregiver"). Everyone else sends to the provider.
  function send(message, to) {
    const out = { ...message, from: role };
    const targets = isHub()
      ? (to ? [conns[to]] : Object.values(conns))
      : [conns.provider];

    let sent = false;
    targets.forEach(item => {
      if (!item || !item.open) return;
      try {
        item.send(out);
        sent = true;
      } catch (error) { /* ignore */ }
    });
    return sent;
  }

  /* ----- Video and audio ----- */

  // PeerJS needs a stream to start a call, even when there is no camera.
  function silentStream() {
    if (silent) return silent;
    try {
      const Context = window.AudioContext || window.webkitAudioContext;
      silent = new Context().createMediaStreamDestination().stream;
    } catch (error) {
      silent = new MediaStream();
    }
    return silent;
  }

  const localStream = () => media?.getStream?.() || silentStream();

  function wireCall(call) {
    const remote = roleOf(call.peer);
    const old = calls[remote];
    calls[remote] = call;
    if (old && old !== call) {
      try { old.close(); } catch (error) { /* ignore */ }
    }

    const ended = () => {
      if (calls[remote] !== call) return;
      delete calls[remote];
      handlers.streamEnded?.(remote);
    };

    call.on("stream", stream => {
      if (calls[remote] === call) handlers.stream?.(stream, remote);
    });
    call.on("close", ended);
    call.on("error", ended);
  }

  // Patient and caregiver call the provider. The caregiver can also call the patient: startCall("patient").
  function startCall(to) {
    const target = to || (isHub() ? null : "provider");
    if (!peer || !target || !isConnected()) return false;
    // Already in a call (or just started one) with this person.
    const existing = calls[target];
    if (existing && (existing.open || Date.now() - (callStarted[target] || 0) < 8000)) return true;
    callStarted[target] = Date.now();
    try {
      wireCall(peer.call(idFor(target), localStream()));
      return true;
    } catch (error) {
      return false;
    }
  }

  function answer(incoming) {
    incoming.answer(localStream());
    wireCall(incoming);
  }

  return {
    start, stop, send, startCall, isConnected, connectedRoles,
    get status() { return status; }
  };
})();

/* =========================================================
   Shared writing: the after-visit summary everyone in the
   visit can edit during the call. Each field keeps the time of
   its last edit and the newest edit wins, so nothing is lost
   when people type in different boxes.
   ========================================================= */
BW.collab = (() => {
  const { $ } = BW;

  // The date and time of the next visit. The provider sets it; everyone else sees it.
  const FOLLOW_UP = ["followUp", "Next visit"];

  const FIELDS = [
    ["visitTopics", "What we talked about"],
    ["visitDiscussion", "What we discussed"],
    ["visitNextSteps", "My next steps"]
  ];

  function mount(container, options) {
    const { role, otherName, onChange, getStored, nameFor, intro: introText, offlineText } = options;
    const isProvider = role === "provider";

    // value + time of the last edit, for every shared field
    const data = {};
    [...FIELDS, FOLLOW_UP].forEach(([id]) => { data[id] = { v: "", t: 0 }; });

    const stored = getStored?.() || {};
    [...FIELDS, FOLLOW_UP].forEach(([id]) => { if (typeof stored[id] === "string") data[id].v = stored[id]; });

    container.replaceChildren();

    const intro = document.createElement("p");
    intro.className = "helper-text";
    intro.textContent = introText || (isProvider
      ? "Write this together with your patient. What anyone types appears on every screen."
      : "Everyone in the visit writes this together. What anyone types appears on every screen.");

    const live = document.createElement("p");
    live.className = "collab-live";
    live.setAttribute("role", "status");
    live.setAttribute("aria-live", "polite");

    container.append(intro, live);

    const inputs = {};
    let typingTimer;
    const offline = offlineText || "Not connected yet. Your changes are saved on this device and will sync when you connect.";

    function setLive(state, text) {
      live.dataset.state = state;
      live.textContent = text;
    }

    function pulse(field) {
      const el = inputs[field];
      if (!el) return;
      el.classList.remove("just-updated");
      void el.offsetWidth;
      el.classList.add("just-updated");
    }

    FIELDS.forEach(([id, label]) => {
      const wrap = document.createElement("div");
      wrap.className = "collab-field";

      const lab = document.createElement("label");
      lab.htmlFor = `collab-${id}`;
      lab.textContent = label;

      const area = document.createElement("textarea");
      area.id = `collab-${id}`;
      area.rows = 3;
      area.value = data[id].v;

      area.addEventListener("input", () => {
        data[id] = { v: area.value, t: Date.now() };
        onChange?.({ field: id, ...data[id] }, snapshot());
      });

      inputs[id] = area;
      wrap.append(lab, area);
      container.append(wrap);
    });

    // Next visit: the provider picks a day and time, everyone else sees it.
    const followWrap = document.createElement("div");
    followWrap.className = "collab-field";
    const followLabel = document.createElement("label");
    followLabel.htmlFor = "collab-followUp";
    followLabel.textContent = isProvider ? "Book the next visit (optional)" : "Next visit";

    const followInput = document.createElement("input");
    followInput.id = "collab-followUp";
    followInput.type = "datetime-local";
    followInput.value = data.followUp.v;
    followInput.disabled = !isProvider;

    const followNote = document.createElement("p");
    followNote.className = "helper-text";

    const paintFollow = () => {
      followNote.textContent = data.followUp.v
        ? "This visit will be added to My visits when the call ends."
        : isProvider ? "Pick a day and time, and it appears on your patient's screen." : "Your provider has not picked a day yet.";
    };
    paintFollow();

    followInput.addEventListener("input", () => {
      data.followUp = { v: followInput.value, t: Date.now() };
      paintFollow();
      onChange?.({ field: "followUp", ...data.followUp }, snapshot());
    });
    inputs.followUp = followInput;
    followWrap.append(followLabel, followInput, followNote);
    container.append(followWrap);

    setLive("off", offline);

    function snapshot() {
      const out = {};
      [...FIELDS, FOLLOW_UP].forEach(([id]) => { out[id] = data[id].v; });
      return out;
    }

    // Apply someone else's newer edit. Keeps the cursor where it was.
    function merge(field, value, time) {
      if (!(field in data) || typeof value !== "string") return false;
      // A box we have never touched takes what the other person already has,
      // even if they wrote it before this visit started (time 0).
      const untouched = data[field].t === 0 && !data[field].v && value;
      if (time <= data[field].t && !untouched) return false;
      if (value === data[field].v) return false;
      data[field] = { v: value, t: Math.max(time, data[field].t) };

      const el = inputs[field];
      if (el && el.value !== value) {
        const focused = document.activeElement === el;
        const start = el.selectionStart;
        const end = el.selectionEnd;
        el.value = value;
        if (focused && el.setSelectionRange && el.type !== "datetime-local") {
          el.setSelectionRange(Math.min(start, value.length), Math.min(end, value.length));
        }
        if (field === "followUp") paintFollow();
        pulse(field);
      }
      return true;
    }

    return {
      snapshot,

      // Everything we have, to send when the connection opens.
      full() {
        return { type: "summary-full", data };
      },

      // Handle a summary message from someone else in the visit.
      receive(message) {
        if (message.type === "summary") {
          const changed = merge(message.field, message.v, message.t);
          if (changed) {
            const who = nameFor?.(message.from) || otherName;
            setLive("typing", `${who} is writing…`);
            clearTimeout(typingTimer);
            typingTimer = setTimeout(() => setLive("on", `Live with ${otherName}.`), 2200);
          }
          return changed;
        }

        if (message.type === "summary-full" && message.data) {
          let changed = false;
          Object.keys(message.data).forEach(field => {
            const item = message.data[field];
            if (item && merge(field, item.v, item.t)) changed = true;
          });
          return changed;
        }
        return false;
      },

      // Show the connection state above the writing boxes.
      setConnected(connected) {
        setLive(connected ? "on" : "off", connected ? `Live with ${otherName}.` : offline);
      },

      // Pre-fill an empty box (for example with the topics the patient or caregiver added).
      seed(field, value) {
        if (data[field] && !data[field].v.trim() && value) {
          data[field].v = value;
          inputs[field].value = value;
        }
      }
    };
  }

  return { mount, FIELDS };
})();

/* =========================================================
   Private chat between the provider and the caregiver.
   These messages go only to the provider and the caregiver.
   The patient never receives them, and nothing is saved.
   ========================================================= */
BW.privateChat = (() => {
  function mount(container, { note, placeholder, selfLabel, otherLabel, onSend }) {
    container.replaceChildren();

    const make = (tag, className, text) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };

    const banner = make("p", "private-banner");
    const lock = make("i", "fa-solid fa-lock");
    lock.setAttribute("aria-hidden", "true");
    banner.append(lock, make("span", "", ` ${note}`));

    const thread = make("div", "private-thread");
    thread.setAttribute("role", "log");
    thread.setAttribute("aria-live", "polite");
    thread.setAttribute("aria-label", "Private messages");

    const empty = make("p", "helper-text private-empty", "No private messages yet.");
    thread.append(empty);

    const form = make("form", "private-form");
    const label = make("label", "", "Your private message");
    const input = make("textarea");
    input.rows = 3;
    input.id = `private-input-${Math.random().toString(36).slice(2, 7)}`;
    input.placeholder = placeholder;
    label.htmlFor = input.id;

    const button = make("button", "button button-primary", "Send privately");
    button.type = "submit";

    form.append(label, input, button);
    container.append(banner, thread, form);

    const sentTime = at => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

    function add(text, mine, at = Date.now()) {
      empty.hidden = true;
      const bubble = make("div", `private-msg${mine ? " mine" : ""}`);
      bubble.append(make("small", "", `${mine ? selfLabel : otherLabel} · ${sentTime(at)}`), make("span", "", text));
      thread.append(bubble);
      thread.scrollTop = thread.scrollHeight;
    }

    function clear() {
      thread.querySelectorAll(".private-msg").forEach(node => node.remove());
      empty.hidden = false;
      input.value = "";
    }

    form.addEventListener("submit", event => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      const delivered = onSend(text);
      if (delivered === false) {
        add("Not sent. The other person is not connected right now.", true);
        return;
      }
      add(text, true);
      input.value = "";
      input.focus();
    });

    // Enter sends; Shift+Enter makes a new line.
    input.addEventListener("keydown", event => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        form.requestSubmit();
      }
    });

    return { add, clear };
  }

  return { mount };
})();
