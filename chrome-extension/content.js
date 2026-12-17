// Content script for claude.ai: draws recap dots on projects and chats, a recap blob at the
// top of every page, and shows a recap panel on click.
(() => {
  if (window.__csrLoaded) return;
  window.__csrLoaded = true;

  const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
  const PROJECT_RE = new RegExp("^/project/(" + UUID + ")");
  const CHAT_RE = new RegExp("^/chat/(" + UUID + ")");
  const CODE_RE = /^\/code\/project\/(chan_[A-Za-z0-9]+)/;
  const MAX_MESSAGE_CHARS = 3000;
  const MAX_DIGEST_CHARS = 60000;
  const HEAD_CHARS = 10000;
  const MAX_THREADS = 6;

  // A target is what a dot recaps:
  //   project: the latest chat in a project      chat: one chat
  //   code: a threads project's conversation     latest: the latest chat anywhere
  const cache = new Map(); // target key -> { stamp, recap, meta }
  let orgId = null;
  let openToken = 0;
  let panel = null;

  function targetFromPath(path) {
    let m;
    if ((m = PROJECT_RE.exec(path))) return { kind: "project", id: m[1] };
    if ((m = CHAT_RE.exec(path))) return { kind: "chat", id: m[1] };
    if ((m = CODE_RE.exec(path))) return { kind: "code", id: m[1] };
    return null;
  }
  const keyOf = (t) => t.kind + ":" + t.id;
  function targetOfKey(key) {
    const i = key.indexOf(":");
    return { kind: key.slice(0, i), id: key.slice(i + 1) };
  }

  // ---------- claude.ai data ----------

  async function getOrg() {
    if (orgId) return orgId;
    const fromCookie = (document.cookie.match(new RegExp("(?:^|; )lastActiveOrg=(" + UUID + ")")) || [])[1];
    if (fromCookie) return (orgId = fromCookie);
    const res = await fetch("/api/organizations", { credentials: "include" });
    if (!res.ok) throw new Error("Could not read your claude.ai account. Are you signed in?");
    const orgs = await res.json();
    const chatOrg = orgs.find((o) => (o.capabilities || []).includes("chat")) || orgs[0];
    if (!chatOrg) throw new Error("No claude.ai organisation found for this account.");
    return (orgId = chatOrg.uuid);
  }

  async function getJson(url, headers) {
    const res = await fetch(url, { credentials: "include", headers: headers || {} });
    if (res.status === 401 || res.status === 403) throw new Error("claude.ai refused the request. Sign in again and retry.");
    if (!res.ok) throw new Error("claude.ai returned an error (" + res.status + "). Its internal API may have changed.");
    return res.json();
  }
  const api = async (path) => getJson("/api/organizations/" + (await getOrg()) + path);
  const codeApi = (path) => getJson("/v1/code" + path, { "anthropic-version": "2023-06-01" });
  const convPath = (id) => "/chat_conversations/" + id + "?tree=True&rendering_mode=messages&render_all_tools=true";

  function clip(text, max) {
    text = String(text || "").trim();
    if (text.length <= max) return text;
    const head = Math.floor(max * 0.7);
    return text.slice(0, head) + "\n[... middle of this message left out ...]\n" + text.slice(-(max - head - 200));
  }

  // Joins message entries into one record. If it is too long, keeps the start and the end.
  function fitEntries(entries) {
    const total = entries.reduce((n, e) => n + e.length + 2, 0);
    if (total <= MAX_DIGEST_CHARS) return { text: entries.join("\n\n"), omitted: 0 };
    const head = [];
    let used = 0;
    let i = 0;
    while (i < entries.length && used + entries[i].length <= HEAD_CHARS) {
      used += entries[i].length + 2;
      head.push(entries[i++]);
    }
    const tail = [];
    let j = entries.length - 1;
    let tailUsed = 0;
    while (j >= i && tailUsed + entries[j].length <= MAX_DIGEST_CHARS - HEAD_CHARS) {
      tailUsed += entries[j].length + 2;
      tail.unshift(entries[j--]);
    }
    const omitted = j - i + 1;
    if (omitted <= 0) return { text: entries.join("\n\n"), omitted: 0 };
    const note = "[... " + omitted + " messages in the middle are not included in this record ...]";
    return { text: [...head, note, ...tail].join("\n\n"), omitted };
  }

  const stampTime = (iso) => String(iso || "").slice(0, 16).replace("T", " ");

  function messageText(m) {
    const parts = [];
    for (const b of m.content || []) {
      if (b.type === "text" && b.text) parts.push(b.text);
      else if (b.type === "tool_use") parts.push("[used tool: " + (b.name || "unknown") + "]");
      else if (b.type === "tool_result" && b.is_error) parts.push("[tool failed: " + (b.name || "unknown") + "]");
      else if (b.type === "image") parts.push("[image]");
    }
    if (!parts.length && m.text) parts.push(m.text);
    for (const f of [...(m.attachments || []), ...(m.files || [])]) {
      if (f && f.file_name) parts.push("[attached: " + f.file_name + "]");
    }
    return clip(parts.join("\n"), MAX_MESSAGE_CHARS);
  }

  // Turns a chat into a compact text record. Follows the branch the user last saw.
  function buildDigest(conv) {
    const msgs = conv.chat_messages || [];
    const byId = new Map(msgs.map((m) => [m.uuid, m]));
    let chain = [];
    let cur = byId.get(conv.current_leaf_message_uuid);
    const seen = new Set();
    while (cur && !seen.has(cur.uuid)) {
      seen.add(cur.uuid);
      chain.push(cur);
      cur = byId.get(cur.parent_message_uuid);
    }
    chain.reverse();
    if (!chain.length) chain = [...msgs].sort((a, b) => (a.index || 0) - (b.index || 0));

    const entries = chain
      .map((m) => {
        const text = messageText(m);
        return text ? "[" + (m.sender === "human" ? "User" : "Assistant") + " | " + stampTime(m.created_at) + "]\n" + text : "";
      })
      .filter(Boolean);
    const { text, omitted } = fitEntries(entries);
    const last = chain[chain.length - 1];
    const ending = last ? "\n\n[The chat ends on a message from the " + (last.sender === "human" ? "user" : "assistant") + ".]" : "";
    return { digest: text + ending, omitted, messageCount: chain.length };
  }

  // Turns a threads project's conversation into a text record, with the replies of its
  // most recently active threads.
  async function buildCodeDigest(channelId, items) {
    const who = (e) => (e.author_account_id ? "User" : "Assistant");
    const active = (e) => String(e.last_reply_at || e.created_at || "");
    const roots = items
      .filter((e) => e.has_thread)
      .sort((a, b) => active(b).localeCompare(active(a)))
      .slice(0, MAX_THREADS);
    const replies = new Map();
    await Promise.all(
      roots.map(async (r) => {
        try {
          const t = await codeApi("/channels/" + channelId + "/threads/" + r.id + "?limit=50");
          replies.set(r.id, (t.data || []).filter((e) => e.id !== r.id));
        } catch (e) {
          /* thread replies are optional: the main conversation still gets summarised */
        }
      })
    );

    const entries = items
      .map((e) => {
        let text = clip(e.body, MAX_MESSAGE_CHARS);
        if (e.has_thread) {
          const status = e.thread_status === "needs_input" ? "waiting for the user's input" : e.thread_status || "unknown";
          const work = (e.bound_sessions || [])
            .map((s) => (s.title || "untitled") + " (" + (s.status_bucket || s.status || "unknown") + ")")
            .join("; ");
          text += "\n[This message started a thread. Thread status: " + status + (work ? ". Work in it: " + work : "") + "]";
          for (const r of replies.get(e.id) || []) {
            const body = clip(r.body, 1500);
            if (body) text += "\n  > [" + who(r) + " in thread | " + stampTime(r.created_at) + "] " + body;
          }
        }
        return text.trim() ? "[" + who(e) + " | " + stampTime(e.created_at) + "]\n" + text.trim() : "";
      })
      .filter(Boolean);
    const { text, omitted } = fitEntries(entries);
    const last = items[items.length - 1];
    const ending = last ? "\n\n[The conversation ends on a message from the " + (last.author_account_id ? "user" : "assistant") + ".]" : "";
    return { digest: text + ending, omitted, messageCount: entries.length };
  }

  // Finds what a target points at. Returns null when there is nothing to recap.
  // "stamp" changes whenever the conversation changes, so a saved recap can be reused.
  async function resolve(t) {
    if (t.kind === "project" || t.kind === "latest") {
      const list = await api(t.kind === "project" ? "/projects/" + t.id + "/conversations" : "/chat_conversations?limit=10");
      const chats = (Array.isArray(list) ? list : []).filter((c) => !c.is_temporary);
      chats.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
      const chat = chats[0];
      if (!chat) return null;
      return {
        stamp: chat.uuid + "|" + chat.updated_at,
        meta: { label: "Last chat", title: chat.name, link: "/chat/" + chat.uuid, when: chat.updated_at },
        load: async () => buildDigest(await api(convPath(chat.uuid))),
      };
    }
    if (t.kind === "chat") {
      const conv = await api(convPath(t.id));
      return {
        stamp: t.id + "|" + (conv.updated_at || (conv.chat_messages || []).length),
        meta: { label: "Chat", title: conv.name, link: "/chat/" + t.id, when: conv.updated_at },
        load: async () => buildDigest(conv),
      };
    }
    if (t.kind === "code") {
      const timeline = await codeApi("/channels/" + t.id + "/timeline?limit=200");
      const items = (timeline.data || []).slice().sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      if (!items.length) return null;
      const latest = items.reduce((mx, e) => {
        const v = String(e.last_reply_at || e.created_at || "");
        return v > mx ? v : mx;
      }, "");
      return {
        stamp: items.length + "|" + latest,
        meta: { label: "Threads", title: "Project conversation", link: "/code/project/" + t.id, when: latest },
        load: () => buildCodeDigest(t.id, items),
      };
    }
    return null;
  }

  // ---------- saved recaps ----------

  async function loadCache() {
    try {
      const all = await chrome.storage.local.get(null);
      for (const [k, v] of Object.entries(all)) {
        if (!k.startsWith("recap:") || !v || !v.recap) continue;
        const key = k.slice(6);
        if (key.includes(":")) cache.set(key, v);
        else if (v.convUuid) {
          // saved by version 0.1: one recap per project
          cache.set("project:" + key, {
            stamp: v.convUuid + "|" + v.convUpdatedAt,
            recap: v.recap,
            meta: { label: "Last chat", title: v.meta && v.meta.title, link: "/chat/" + v.convUuid, when: v.convUpdatedAt, omitted: v.meta && v.meta.omitted },
          });
        }
      }
    } catch (e) {
      /* storage unavailable: start with an empty cache */
    }
    refreshBlobStates();
  }

  function blobState(key) {
    const entry = cache.get(key);
    if (!entry) return "unknown";
    return entry.recap.pending && entry.recap.pending.length ? "pending" : "clear";
  }

  function blobTitle(key) {
    const state = blobState(key);
    if (state === "pending") return "Recap: " + cache.get(key).recap.pending.length + " pending";
    if (state === "clear") return "Recap: nothing pending";
    return "Show a recap";
  }

  function topLabel(key, state) {
    if (state === "loading") return "Recap…";
    if (state === "pending") return "Recap · " + cache.get(key).recap.pending.length + " pending";
    if (state === "clear") return "Recap · all clear";
    return "Recap";
  }

  function paint(node, state) {
    const key = node.dataset.key;
    node.dataset.state = state;
    node.title = blobTitle(key);
    if (node.classList.contains("csr-top")) {
      const label = node.querySelector(".csr-top-label");
      const text = topLabel(key, state);
      if (label.textContent !== text) label.textContent = text;
    }
  }

  function refreshBlobStates() {
    for (const node of document.querySelectorAll(".csr-blob[data-key], .csr-top[data-key]")) {
      if (node.dataset.state !== "loading") paint(node, blobState(node.dataset.key));
    }
  }

  function setLoading(key, on) {
    for (const node of document.querySelectorAll(".csr-blob[data-key], .csr-top[data-key]")) {
      if (node.dataset.key === key) paint(node, on ? "loading" : blobState(key));
    }
  }

  // ---------- dots ----------

  function cardFor(link) {
    const card = link.closest(".cds-card");
    if (card) return card;
    let e = link.parentElement;
    for (let i = 0; i < 6 && e && e !== document.body; i++, e = e.parentElement) {
      if (getComputedStyle(e).position !== "static" && e.getBoundingClientRect().width > 150) return e;
    }
    return null;
  }

  function scan() {
    for (const link of document.querySelectorAll('a[href^="/project/"], a[href^="/chat/"], a[href^="/code/project/"]')) {
      const target = targetFromPath(link.getAttribute("href") || "");
      if (!target) continue;
      const inSidebar = !!link.closest("nav");
      if (!inSidebar && !link.closest("main")) continue;

      let host;
      let cls = "";
      if (inSidebar) {
        host = link.closest("li");
        cls = target.kind === "chat" ? "csr-side csr-chat" : "csr-side";
      } else if ((host = link.closest("td"))) {
        cls = "csr-row";
      } else {
        host = cardFor(link);
      }
      if (!host) continue;

      const key = keyOf(target);
      const name = (link.textContent || "").trim();
      let blob = host.querySelector(":scope > .csr-blob");
      if (!blob) {
        blob = document.createElement("button");
        blob.type = "button";
        blob.className = ("csr-blob " + cls).trim();
        blob.setAttribute("aria-label", "Show a recap");
        blob.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          openPanel(targetOfKey(blob.dataset.key), blob, blob.dataset.name);
        });
        blob.dataset.key = key;
        blob.dataset.name = name;
        paint(blob, blobState(key));
        host.appendChild(blob);
      } else if (blob.dataset.key !== key) {
        blob.dataset.key = key;
        blob.dataset.name = name;
        paint(blob, blobState(key));
      }
    }
    updateTop();
  }

  const pageName = () => document.title.replace(/\s*[-|]\s*Claude( Code)?\s*$/, "").trim();

  // The blob at the top of every page. It recaps whatever the page is about:
  // a project, a chat, a threads project, or otherwise the latest chat anywhere.
  function updateTop() {
    const target = targetFromPath(location.pathname) || { kind: "latest", id: "all" };
    const key = keyOf(target);
    let top = document.querySelector(".csr-top");
    if (!top) {
      top = document.createElement("button");
      top.type = "button";
      top.className = "csr-top";
      const dot = document.createElement("span");
      dot.className = "csr-top-dot";
      const label = document.createElement("span");
      label.className = "csr-top-label";
      top.append(dot, label);
      top.addEventListener("click", () => {
        const t = targetOfKey(top.dataset.key);
        openPanel(t, top, t.kind === "latest" ? "Latest chat" : pageName());
      });
      top.dataset.key = key;
      paint(top, blobState(key));
      document.body.appendChild(top);
    } else if (top.dataset.key !== key) {
      top.dataset.key = key;
      paint(top, blobState(key));
    }
    const main = document.querySelector("main");
    const r = main ? main.getBoundingClientRect() : null;
    const left = Math.round(r && r.width > 0 ? r.left + r.width / 2 : innerWidth / 2) + "px";
    if (top.style.left !== left) top.style.left = left;
  }

  // ---------- panel ----------

  const PANEL_CSS = `
    :host { all: initial; }
    .panel {
      position: fixed; width: 380px; max-width: calc(100vw - 16px); box-sizing: border-box;
      display: flex; flex-direction: column;
      font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
      background: #ffffff; color: #1f1e1c; border: 1px solid #d9d7d0; border-radius: 12px;
      box-shadow: 0 12px 36px rgba(0,0,0,.22); z-index: 2147483001; overflow: hidden;
    }
    .panel.dark { background: #262624; color: #f0eee6; border-color: #45443f; }
    .head { display: flex; align-items: flex-start; gap: 8px; padding: 12px 14px 10px; border-bottom: 1px solid rgba(128,128,128,.25); }
    .head .titles { flex: 1; min-width: 0; }
    .project { font-weight: 650; font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .chat { font-size: 12.5px; opacity: .75; margin-top: 2px; }
    .chat a { color: inherit; text-decoration: underline; }
    button.icon { border: 0; background: transparent; color: inherit; cursor: pointer; font-size: 16px; line-height: 1; padding: 4px 6px; border-radius: 6px; opacity: .7; }
    button.icon:hover { opacity: 1; background: rgba(128,128,128,.2); }
    .body { padding: 4px 14px 14px; overflow-y: auto; }
    h3 { margin: 12px 0 4px; font-size: 11.5px; font-weight: 650; letter-spacing: .04em; text-transform: uppercase; opacity: .65; }
    p { margin: 0; }
    ul { margin: 0; padding-left: 18px; }
    li { margin: 3px 0; }
    .pending li { list-style: none; margin: 6px 0 6px -18px; padding: 7px 9px; border-radius: 8px; border-left: 3px solid #f59e0b; background: rgba(245,158,11,.12); }
    .pending .item { font-weight: 650; }
    .pending .meta { font-size: 12.5px; opacity: .8; }
    .clear { padding: 7px 9px; border-radius: 8px; border-left: 3px solid #22c55e; background: rgba(34,197,94,.12); }
    .next { padding: 7px 9px; border-radius: 8px; background: rgba(139,124,246,.14); }
    .note { margin-top: 10px; font-size: 12px; opacity: .65; }
    .state { padding: 18px 2px 6px; }
    .error { color: #b91c1c; }
    .dark .error { color: #fca5a5; }
    button.action { margin-top: 10px; padding: 7px 12px; font: inherit; border-radius: 8px; border: 1px solid rgba(128,128,128,.45); background: transparent; color: inherit; cursor: pointer; }
    button.action:hover { background: rgba(128,128,128,.18); }
  `;

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function isDarkPage() {
    const rgb = (getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g) || []).map(Number);
    if (rgb.length < 3 || rgb[3] === 0) return matchMedia("(prefers-color-scheme: dark)").matches;
    return 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2] < 128;
  }

  function closePanel() {
    openToken++;
    if (panel) panel.host.remove();
    panel = null;
  }

  function createPanel(anchor, projectName) {
    closePanel();
    const host = el("div");
    host.className = "csr-panel-host";
    const root = host.attachShadow({ mode: "open" });
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(PANEL_CSS);
      root.adoptedStyleSheets = [sheet];
    } catch (e) {
      root.appendChild(el("style", null, PANEL_CSS));
    }
    const box = el("div", "panel" + (isDarkPage() ? " dark" : ""));
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", "Recap");

    const head = el("div", "head");
    const titles = el("div", "titles");
    titles.append(el("div", "project", projectName || "Recap"), el("div", "chat"));
    const refresh = el("button", "icon", "↻");
    refresh.title = "Summarise again";
    refresh.hidden = true;
    const close = el("button", "icon", "✕");
    close.title = "Close";
    close.addEventListener("click", closePanel);
    head.append(titles, refresh, close);
    const body = el("div", "body");
    box.append(head, body);
    root.appendChild(box);

    const r = anchor.getBoundingClientRect();
    const wanted = anchor.classList.contains("csr-top") ? r.left + r.width / 2 - 190 : r.right - 380;
    const left = Math.min(Math.max(8, wanted), Math.max(8, innerWidth - 388));
    box.style.left = left + "px";
    const below = innerHeight - r.bottom - 16;
    if (below >= 280 || below >= r.top - 16) {
      box.style.top = r.bottom + 8 + "px";
      box.style.maxHeight = Math.max(160, below) + "px";
    } else {
      box.style.bottom = innerHeight - r.top + 8 + "px";
      box.style.maxHeight = Math.max(160, r.top - 16) + "px";
    }

    document.documentElement.appendChild(host);
    panel = { host, box, body, refresh, chatLine: titles.querySelector(".chat") };
    return panel;
  }

  function showState(p, text, isError) {
    p.body.replaceChildren(el("p", "state" + (isError ? " error" : ""), text));
  }

  function showSourceLine(p, meta) {
    p.chatLine.replaceChildren();
    const a = el("a", null, meta.title || "Untitled");
    a.href = meta.link;
    const when = new Date(meta.when);
    const date = isNaN(when)
      ? ""
      : " · " + when.toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
    p.chatLine.append((meta.label || "Chat") + ": ", a, date);
  }

  function showRecap(p, entry) {
    const { recap, meta } = entry;
    showSourceLine(p, meta);
    const out = [];

    out.push(el("h3", null, "What it was about"), el("p", null, recap.about || ""));

    if (recap.done && recap.done.length) {
      const ul = el("ul");
      for (const d of recap.done) ul.appendChild(el("li", null, d));
      out.push(el("h3", null, "What got done"), ul);
    }

    out.push(el("h3", null, "⚠️ Pending"));
    if (recap.pending && recap.pending.length) {
      const ul = el("ul", "pending");
      for (const item of recap.pending) {
        const li = el("li");
        li.appendChild(el("div", "item", item.item + (item.unsure ? " (not sure)" : "")));
        const bits = [item.why, item.waiting_on ? "Waiting on: " + item.waiting_on : ""].filter(Boolean);
        if (bits.length) li.appendChild(el("div", "meta", bits.join(" · ")));
        ul.appendChild(li);
      }
      out.push(ul);
    } else {
      out.push(el("p", "clear", "✅ Nothing pending: everything asked for was finished."));
    }

    if (recap.next_step) out.push(el("h3", null, "Suggested next step"), el("p", "next", recap.next_step));
    if (meta.omitted) {
      out.push(el("p", "note", "Long conversation: " + meta.omitted + " messages in the middle were left out of the summary."));
    }
    p.body.replaceChildren(...out);
    p.refresh.hidden = false;
  }

  // Produces the recap for a target: from the saved copy when the conversation has not
  // changed, otherwise by reading it and asking the Claude API. Calls for the same target
  // share one job, so a click during background preparation just waits for it.
  const inflight = new Map();
  function produce(target, name, force, onStage) {
    const key = keyOf(target);
    const stage = onStage || (() => {});
    if (!force && inflight.has(key)) {
      stage("summarising");
      return inflight.get(key);
    }
    const job = (async () => {
      const source = await resolve(target);
      if (!source) return { empty: "Nothing to recap here yet." };
      const cached = cache.get(key);
      if (!force && cached && cached.stamp === source.stamp) return { entry: cached };
      stage("reading", source.meta);
      setLoading(key, true);
      try {
        const { digest, omitted, messageCount } = await source.load();
        if (!messageCount) return { empty: "This conversation is empty." };
        stage("summarising", source.meta);
        let reply;
        try {
          reply = await chrome.runtime.sendMessage({ type: "summarise", digest, title: source.meta.title || name });
        } catch (e) {
          throw new Error("The extension was updated or reloaded. Refresh this page and try again.");
        }
        if (!reply || !reply.ok) {
          const err = new Error((reply && reply.error) || "Something went wrong while summarising.");
          err.code = reply && reply.code;
          throw err;
        }
        const entry = { stamp: source.stamp, recap: reply.recap, meta: { ...source.meta, omitted } };
        cache.set(key, entry);
        chrome.storage.local.set({ ["recap:" + key]: entry }).catch(() => {});
        return { entry };
      } finally {
        setLoading(key, false);
        refreshBlobStates();
      }
    })();
    inflight.set(key, job);
    job.catch(() => {}).then(() => {
      if (inflight.get(key) === job) inflight.delete(key);
    });
    return job;
  }

  // Prepares the recap for the page's own target shortly after you land on it, so the
  // top blob already shows the pending count and opens instantly.
  let autoRecap = false;
  let prefetchTimer = null;
  function schedulePrefetch(target) {
    clearTimeout(prefetchTimer);
    if (!autoRecap) return;
    prefetchTimer = setTimeout(() => {
      if (document.visibilityState !== "visible") return;
      produce(target, pageName(), false).catch(() => {});
    }, 1500);
  }

  async function openPanel(target, anchor, name, force) {
    const p = createPanel(anchor, name);
    const token = ++openToken;
    const stale = () => token !== openToken;
    p.refresh.onclick = () => openPanel(target, anchor, name, true);
    showState(p, "Looking it up…");
    try {
      const result = await produce(target, name, force, (stage, meta) => {
        if (stale()) return;
        if (meta) showSourceLine(p, meta);
        showState(p, stage === "reading" ? "Reading the conversation…" : "Summarising…");
      });
      if (stale()) return;
      if (result.empty) showState(p, result.empty);
      else showRecap(p, result.entry);
    } catch (e) {
      if (stale()) return;
      if (e.code === "no_key") {
        showState(p, "Add a Claude API key to turn conversations into recaps.");
        const btn = el("button", "action", "Open settings");
        btn.addEventListener("click", () => chrome.runtime.sendMessage({ type: "openOptions" }));
        p.body.appendChild(btn);
      } else {
        showState(p, e.message || String(e), true);
      }
    }
  }

  // ---------- wiring ----------

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && panel) closePanel();
  });
  document.addEventListener(
    "mousedown",
    (ev) => {
      if (!panel) return;
      const path = ev.composedPath();
      if (path.includes(panel.host)) return;
      if (path.some((n) => n.classList && (n.classList.contains("csr-blob") || n.classList.contains("csr-top")))) return;
      closePanel();
    },
    true
  );

  let scanTimer = null;
  new MutationObserver(() => {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, 300);
  }).observe(document.body, { childList: true, subtree: true });
  addEventListener("resize", updateTop);

  scan();
  loadCache();
})();
