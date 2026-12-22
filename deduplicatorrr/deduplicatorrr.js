// Built by StashNet's kit/build_page.py from the parts in page/ (page/parts.txt): edit them, not this file.
// DeDuplicatorrr: reviews the groups StashNet's duplicates mode finds and picks the best copy; the user removes the others. StashNet only
// finds them and never changes the library; every change is made here, with Stash's own GraphQL.
// It trusts nothing it's told: StashNet's answer is checked against Stash before anything changes, and only Stash's
// own GraphQL makes the changes.
(function () {
  const api = window.PluginApi;
  if (!api) return;
  const PLUGIN = "deduplicatorrr";
  const PATH = "/plugins/deduplicatorrr";
  const STASHNET = "/plugins/stashnet";
  const DOCS = "https://evolite.github.io/stashnet/";
  const PAGE_DOCS = "features/duplicate-clips/";
  const SAME_LENGTH = 0.1;  // a copy is within 10 % of the keep's length: checked here too, not taken from StashNet
  const CUT_TAG = "Duplicate cut";  // a marker needs a primary tag: where a cut starts gets this one

  // stash-tool-kit: start (kit/tool-kit.js of the StashNet repo, copied by kit/sync.py: edit it there, not here)
  const React = api.React;
  const h = React.createElement;
  const { Link } = api.libraries.ReactRouterDOM;
  // Stash's own react-bootstrap (v1) for buttons, badges, cards, inputs and switches, so they look and behave like
  // Stash's; only the fold boxes are the page's own
  const BS = api.libraries.Bootstrap;
  const { Button, ButtonGroup, Card: BsCard, Dropdown, Form, Modal, ProgressBar } = BS;
  // Stash's toasts for what a click did ("Added …", or what went wrong)
  const NO_TOAST = { success: () => {}, error: (e) => console.error(e) };
  const useToast = () => (api.hooks?.useToast ? api.hooks.useToast() : NO_TOAST);
  const failed = (toast, message) => toast.error(message instanceof Error ? message : new Error(message));

  // Stash's own GraphQL client (PluginApi.utils.StashService), so calls go the way Stash's do; without it (an older
  // Stash), fetch. Nothing is cached: plugins' answers change between calls.
  const STASH = api.utils?.StashService;
  const client = STASH?.getClient && api.libraries.Apollo?.gql ? STASH.getClient() : null;
  const parsed = new Map();
  const document_ = (text) => parsed.get(text) || parsed.set(text, api.libraries.Apollo.gql(text)).get(text);

  async function gql(query, variables) {
    if (client) {
      const mutation = /^\s*mutation\b/.test(query);
      const result = mutation
        ? await client.mutate({ mutation: document_(query), variables, fetchPolicy: "no-cache" })
        : await client.query({ query: document_(query), variables, fetchPolicy: "no-cache" });
      return result.data;
    }
    const response = await fetch(new URL("graphql", document.baseURI), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const body = await response.json();
    if (body.errors) throw new Error(body.errors[0].message);
    return body.data;
  }

  // Stash's job queue as it changes: every listener gets the whole list on each change. jobsSubscribe sends each
  // job's changes as they happen, as on Settings → Tasks; without it, jobQueue is asked every few seconds.
  const JOB_FIELDS = "id status description progress subTasks";
  const jobFeed = (() => {
    const listeners = new Set();
    let jobs = null, stop = null;
    const gone = new Set();  // jobs that ended while jobQueue was being asked: its answer may still list them
    const emit = (next) => { jobs = next; listeners.forEach((listener) => listener(jobs)); };
    const load = () => {
      gone.clear();
      return gql(`{ jobQueue { ${JOB_FIELDS} } }`).then(({ jobQueue }) => emit((jobQueue || []).filter((j) => !gone.has(j.id))));
    };
    function subscribe() {
      const watch = client.subscribe({ query: document_(`subscription { jobsSubscribe { type job { ${JOB_FIELDS} } } }`) })
        .subscribe({
          next: ({ data }) => {
            const { type, job } = data.jobsSubscribe;
            const others = (jobs || []).filter((j) => j.id !== job.id);
            if (type === "REMOVE") { gone.add(job.id); emit(others); }
            else if (type === "ADD" || (jobs || []).some((j) => j.id === job.id)) emit(type === "ADD" ? [...others, job]
              : (jobs || []).map((j) => (j.id === job.id ? job : j)));
          },
          error: () => { stop = null; if (listeners.size) start(); },  // the socket dropped: pick it up again
        });
      void load().catch(() => {});  // after subscribing, so no change falls between the two
      return () => watch.unsubscribe();
    }
    function poll() {
      let timer, alive = true;
      const next = () => load().catch(() => {}).finally(() => {
        if (alive) timer = setTimeout(next, jobs?.length ? 2000 : 5000);
      });
      void next();
      return () => { alive = false; clearTimeout(timer); };
    }
    const start = () => { stop = client?.subscribe ? subscribe() : poll(); };
    return {
      listen(listener) {
        listeners.add(listener);
        if (!stop) start();
        else if (jobs) listener(jobs);
        return () => {
          listeners.delete(listener);
          if (!listeners.size && stop) { stop(); stop = null; jobs = null; }
        };
      },
      // a job was started here: without the subscription, look at once instead of at the next poll
      started: () => { if (!client?.subscribe) void load().catch(() => {}); },
    };
  })();

  const runTask = (name) =>
    gql("mutation($p: ID!, $t: String!) { runPluginTask(plugin_id: $p, task_name: $t) }", { p: PLUGIN, t: name })
      .then((data) => data.runPluginTask);

  // until job `id` has left Stash's queue (done, stopped or failed), or `alive.current` turns false. A job that's
  // queued is listed (as READY), so one not listed within 5 s has already ended.
  function waitForJob(id, alive) {
    jobFeed.started();
    return new Promise((resolve) => {
      let seen = false, done = false, ticks = 0, stop = null;
      const end = () => {
        if (done) return;
        done = true;
        clearInterval(timer);
        stop?.();
        resolve();
      };
      const timer = setInterval(() => {
        if (!alive.current || (!seen && ++ticks >= 5)) end();
      }, 1000);
      stop = jobFeed.listen((jobs) => {
        const queued = jobs.some((job) => job.id === String(id));
        seen ||= queued;
        if (seen && !queued) end();
      });
      if (done) stop();
    });
  }

  const number = (value) => Number(value || 0).toLocaleString("en-US");
  const missing = (check) => check.total - check.ok;
  const BADGES = { ok: ["success", "OK"], warn: ["warning", "Fix"], run: ["warning", "Run"], info: ["info", "Info"] };

  // a row's state as Stash's own icons: OK its green check (SuccessIcon), Fix the exclamation of a failed job, Run a
  // play button, Info the info circle; badges with their own word (On, Off, Choose) stay words
  function Badge({ state, children }) {
    const [variant, label] = BADGES[state];
    const icon = !children && STATE_ICONS[state]?.();
    if (icon && Icon) return h("span", { className: "dupr-state", title: label, role: "img", "aria-label": label }, icon);
    return h(BS.Badge, { variant }, children || label);
  }
  const stateIcon = (icon, colour) => icon && h(Icon, { icon, fixedWidth: true, ...colour });
  const STATE_ICONS = {
    ok: () => stateIcon(REGULAR.faCircleCheck || REGULAR.faCheckCircle, { color: "#0f9960" }),
    warn: () => stateIcon(SOLID.faCircleExclamation || SOLID.faExclamationCircle, { className: "text-warning" }),
    run: () => stateIcon(SOLID.faCirclePlay || SOLID.faPlayCircle, { className: "text-warning" }),
    info: () => stateIcon(SOLID.faCircleInfo || SOLID.faInfoCircle, { className: "text-info" }),
  };

  // the page's name, a link to the plugin's other page, and its docs
  // the version comes from the plugin's own answer (health), so a screenshot shows what actually runs. With `repo`
  // (its GitHub repo, "owner/name"), once after an update What's new shows the release's Highlights; that asks GitHub,
  // so the plugin's .yml needs `ui: csp: connect-src: [https://api.github.com]`. A newer version in the plugin's
  // source says so beside the version, linking to Settings → Plugins, where Stash installs it.
  function Title({ text, docs, to, toLabel, version, repo }) {
    const update = useUpdate();
    return h("div", { className: "dupr-title" },
      h("h3", null, text, version && h("small", { className: "text-muted dupr-version" }, ` ${version}`),
        update && h("small", { className: "dupr-version" }, " · ",
          h(Link, { to: "/settings?tab=plugins", title: "Stash installs it: in Settings → Plugins, press Check for updates, then Update" }, `${update} is available`))),
      h("div", { className: "dupr-links" },
        h(Link, { to }, toLabel),
        h("a", { href: docs, target: "_blank", rel: "noopener noreferrer" }, "Docs")),
      repo && h(WhatsNew, { repo, name: text }));
  }

  // whether version a is newer than b ("0.4.1" > "0.3.0")
  function newer(a, b) {
    const pa = String(a).replace(/^v/, "").split(".").map(Number), pb = String(b).replace(/^v/, "").split(".").map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
    return false;
  }

  // GitHub is asked rarely and briefly, only for What's new: a request that takes over 3 seconds is given up, and
  // nothing is shown when it fails.
  const GITHUB_WAIT_MS = 3000;
  const github = (path) => {
    const stop = new AbortController(), timer = setTimeout(() => stop.abort(), GITHUB_WAIT_MS);
    return fetch(`https://api.github.com/repos/${path}`, { signal: stop.signal }).finally(() => clearTimeout(timer));
  };

  // the version the plugin's source (its plugin index) has, when it's newer than the one running; null otherwise.
  // Asking Stash for source_package makes it check the index there and then (its plugins page only asks once you
  // press Check for updates).
  function useUpdate() {
    const running = usePluginVersion();
    const [latest, setLatest] = React.useState(null);
    React.useEffect(() => {
      let alive = true;
      gql("{ installedPackages(type: Plugin) { package_id source_package { version } } }").then(({ installedPackages }) => {
        if (alive) setLatest((installedPackages || []).find((p) => p.package_id === PLUGIN)?.source_package?.version || null);
      }).catch(() => {});
      return () => { alive = false; };
    }, []);
    return latest && running && newer(latest, running) ? latest : null;
  }

  // the bullets under "### Highlights" in a release's notes
  const highlights = (body) => {
    const section = /^#{2,3}\s*Highlights\s*$([\s\S]*?)(?=^#{1,3}\s|^\*\*Full Changelog|(?![\s\S]))/m.exec(body || "");
    return section ? section[1].split("\n").map((line) => /^\s*[-*]\s+(.+)/.exec(line)?.[1]).filter(Boolean) : [];
  };
  const SEEN = "dupr-seen-version";  // the version whose What's new was shown (or that was installed first)

  // What's new, once after an update: the Highlights of the release the plugin now runs, from its GitHub release, in
  // Stash's own dialog. Nothing on a first install, or when the release has none.
  function WhatsNew({ repo, name }) {
    const installed = usePluginVersion();
    const [notes, setNotes] = React.useState(null);
    const remember = () => { try { window.localStorage.setItem(SEEN, installed); } catch (e) { /* private mode */ } };
    React.useEffect(() => {
      if (!installed) return undefined;
      let seen = null, alive = true;
      try { seen = window.localStorage.getItem(SEEN); } catch (e) { return undefined; }
      if (!seen) { remember(); return undefined; }
      if (!newer(installed, seen)) return undefined;
      // a release without Highlights counts as seen; one GitHub didn't answer for is asked again next time
      github(`${repo}/releases/tags/v${installed}`)
        .then((r) => (r.status === 404 ? {} : r.ok ? r.json() : Promise.reject(new Error(`GitHub answered ${r.status}`))))
        .then((release) => {
          const list = highlights(release.body);
          if (!alive) return;
          if (list.length) setNotes({ list, url: release.html_url });
          else remember();
        }).catch(() => {});
      return () => { alive = false; };
    }, [installed]);
    if (!notes) return null;
    const done = () => { remember(); setNotes(null); };
    return h(Modal, { show: true, onHide: done, className: "ModalComponent" },
      h(Modal.Header, null, h("span", null, `What's new in ${name} ${installed}`)),
      h(Modal.Body, null,
        h("ul", { className: "mb-2" }, notes.list.map((line, i) => h("li", { key: i }, line))),
        h("a", { href: notes.url, target: "_blank", rel: "noopener noreferrer" }, "All release notes")),
      h(Modal.Footer, null, h(Button, { variant: "secondary", onClick: done }, "Got it")));
  }

  // a row's check is being made: Stash's own LoadingIndicator, where the badge goes
  const Loading = api.components?.LoadingIndicator;
  // in the box a state icon takes, so a name doesn't move when its check is done
  function Busy() {
    if (!Loading && !BS.Spinner) return h(Badge, { state: "info" }, "…");
    return h("span", { className: "dupr-state" }, Loading ? h(Loading, { inline: true, small: true, message: "" })
      : h(BS.Spinner, { animation: "border", size: "sm", role: "status" }));
  }

  // One line of a card: badge, name with its description under it, value, buttons. The ? to its docs ends the
  // description, as on Stash's settings (after the name when there's none). `below`: a full-width line under it.
  // Every row has the same columns: state (empty when it has none), name, value, actions.
  function Row({ state, name, sub, value, docs, below, busy, children }) {
    const help = docs && h(Help, { docs, about: typeof name === "string" ? name : "this row" });
    return h("div", { className: "dupr-row" },
      h("div", null, busy ? h(Busy) : state && h(Badge, { state })),
      h("div", null, name, !sub && help, sub && h("div", { className: "small text-muted" }, sub, help)),
      h("div", { className: "dupr-value" }, value),
      h("div", { className: "dupr-actions" }, children),
      below && h("div", { className: "dupr-below" }, below));
  }

  // The user's theme as Stash draws it: read from hidden elements with Stash's own classes, and kept as variables
  // on the page, so every colour, line and corner here follows the theme (a theme styles .btn-primary and .card,
  // often not Bootstrap's --primary variable). After a hard reload the page can draw before the theme's stylesheet
  // has loaded, so it's read again when the page has loaded and whenever a stylesheet is added or loads.
  function readTheme(el, prefix) {
    if (!el || el.dataset.theme) return;
    el.dataset.theme = "read";
    const read = () => { if (el.isConnected) readThemeNow(el, prefix); else watch.disconnect(); };
    const again = () => requestAnimationFrame(read);
    const listen = (node) => { if (node.tagName === "LINK") node.addEventListener("load", again, { once: true }); };
    const watch = new MutationObserver((changes) => {
      changes.forEach((change) => change.addedNodes.forEach(listen));
      again();
    });
    watch.observe(document.head, { childList: true });
    document.querySelectorAll("link[rel='stylesheet']").forEach(listen);
    if (document.readyState !== "complete") window.addEventListener("load", again, { once: true });
    read();
  }

  function readThemeNow(el, prefix) {
    const probe = (tag, className) => {
      const e = document.createElement(tag);
      e.className = className;
      e.style.cssText = "position:absolute;visibility:hidden;pointer-events:none";
      el.appendChild(e);
      const s = getComputedStyle(e);
      const out = { bg: s.backgroundColor, color: s.color, border: s.borderTopColor, radius: s.borderTopLeftRadius };
      e.remove();
      return out;
    };
    const button = probe("button", "btn btn-primary"), card = probe("div", "card");
    const vars = {
      accent: button.bg, "accent-text": button.color, card: card.bg, line: card.border, radius: card.radius,
      muted: probe("span", "text-muted").color, success: probe("span", "text-success").color,
      warning: probe("span", "text-warning").color, danger: probe("span", "text-danger").color,
    };
    for (const [name, value] of Object.entries(vars)) if (value) el.style.setProperty(`--${prefix}-${name}`, value);
  }

  // Only one of the kit's dropdowns is open at a time: opening one closes the one that was open. A click outside closes
  // it too (Stash's own Dropdown does that), so every dropdown on a page closes the others.
  let closeOpenMenu = null;
  function useOneOpen() {
    const [show, setShow] = React.useState(false);
    const close = React.useCallback(() => setShow(false), []);
    React.useEffect(() => () => { if (closeOpenMenu === close) closeOpenMenu = null; }, [close]);
    const toggle = (next) => {
      if (next && closeOpenMenu && closeOpenMenu !== close) closeOpenMenu();
      if (next) closeOpenMenu = close;
      else if (closeOpenMenu === close) closeOpenMenu = null;
      setShow(next);
    };
    return [show, toggle];
  }

  // Several on/off choices: Stash's dropdown with one of Stash's switches per line (never two on a line), grouped
  // under small headers by each option's `group`. The button says what's on, by each option's `text` (or name).
  function Toggles({ label, options, isOn, onPick }) {
    const [show, toggle] = useOneOpen();
    const on = options.filter((option) => isOn(option.value));
    const said = on.length === options.length && options.length > 2 ? "All" : on.length ? on.map((o) => o.text || o.name).join(", ") : "None";
    let group;
    const lines = [];
    for (const option of options) {
      if (option.group && option.group !== group) lines.push(h(Dropdown.Header, { key: `group-${option.group}` }, option.group));
      group = option.group;
      // the reason a choice is greyed out goes on its line: a disabled switch can't show a tooltip
      lines.push(h("div", { key: String(option.value), className: "dupr-toggle", title: option.title },
        h(Form.Check, {
          type: "switch", id: `dupr-${label}-${option.value}`.replace(/\W+/g, "-"),
          label: option.name, checked: isOn(option.value), disabled: option.disabled,
          onChange: () => onPick(option.value),
        })));
    }
    return h(Dropdown, { className: "dupr-toggles", show, onToggle: (next) => toggle(next) },
      h(Dropdown.Toggle, { size: "sm", variant: "secondary", "aria-label": `${label}: ${said}` }, said),
      // fixed, so a card that hides what overflows it doesn't cut the menu off
      h(Dropdown.Menu, { alignRight: true, popperConfig: { strategy: "fixed" }, role: "group", "aria-label": label }, lines));
  }

  // Buttons side by side for a setting's choices: one is on (radio), or with `multi` any of them (Toggles).
  function Segments({ label, options, isOn, onPick, multi }) {
    if (multi) return h(Toggles, { label, options, isOn, onPick });
    return h(ButtonGroup, { size: "sm", className: "dupr-segments", role: "radiogroup", "aria-label": label },
      options.map((option) => h(Button, {
        key: String(option.value), title: option.title, role: "radio", "aria-checked": isOn(option.value),
        disabled: option.disabled, variant: isOn(option.value) ? "primary" : "secondary",
        onClick: () => onPick(option.value),
      }, option.name)));
  }

  // A "?" that opens the docs about what's next to it, with Stash's own question-mark icon.
  const Icon = api.components?.Icon || api.libraries?.ReactFontAwesome?.FontAwesomeIcon;
  const SOLID = api.libraries?.FontAwesomeSolid || {}, REGULAR = api.libraries?.FontAwesomeRegular || {};
  const { faCircleQuestion, faQuestionCircle } = SOLID;
  const QUESTION = faCircleQuestion || faQuestionCircle;
  function Help({ docs, about }) {
    if (!docs) return null;
    return h("a", {
      href: `${DOCS}${docs}`, target: "_blank", rel: "noopener noreferrer",
      title: `Docs: ${about}`, "aria-label": `Docs: ${about}`,
    }, Icon && QUESTION ? h(Icon, { icon: QUESTION }) : "?");
  }
  const Heading = ({ text, docs, className }) => h("h5", { className }, text, h(Help, { docs, about: text }));
  // the section a fold is in, so "Steps" of Performers and of Visual search remember their state apart
  const SectionName = React.createContext("");
  // one part of the page: a heading, then its cards (each with an h6 title)
  const Section = ({ title, docs, children }) => h("section", { className: "dupr-section" },
    h(Heading, { text: title, docs }), h(SectionName.Provider, { value: title }, children));

  // whether a fold was last left open, kept in the browser (localStorage) across reloads
  function useRemembered(key) {
    const [open, setOpen] = React.useState(() => {
      try { return window.localStorage.getItem(key) === "open"; } catch (e) { return false; }
    });
    const remember = (next) => {
      setOpen(next);
      try { window.localStorage.setItem(key, next ? "open" : "closed"); } catch (e) { /* private mode: not kept */ }
    };
    return [open, remember];
  }

  function Card({ title, docs, children }) {
    const rows = React.Children.toArray(children);
    if (!rows.length) return null;
    return h(React.Fragment, null,
      title && h("h6", { className: "text-muted mt-3" }, title, h(Help, { docs, about: title })),
      h(BsCard, { className: "dupr-card" }, rows));
  }

  // the state that needs the most: Fix, then Run, then Info, then OK
  const worstState = (states) => ["warn", "run", "info", "ok"].find((state) => states.includes(state)) || "ok";
  const needsYou = (state) => state === "warn" || state === "run";

  // a box that folds open: badge, name, what's chosen or in it, and ▾
  function FoldHead({ badge, name, summary, open, onToggle, attention, disabled }) {
    return h("button", {
      type: "button", className: `dupr-feature dupr-feature-closed${open ? " dupr-open" : ""}${attention ? " dupr-feature-choose" : ""}`,
      "aria-expanded": open, onClick: onToggle, disabled,
    }, badge, h("span", { className: "dupr-feature-name" }, name),
      h("span", { className: "text-muted dupr-feature-choice" }, summary),
      h(Icon, { icon: open ? SOLID.faChevronUp : SOLID.faChevronDown, className: "text-muted", fixedWidth: true }));
  }

  // A card folded to one line, like a feature's box: the worst state in it, its name and a summary. It opens and
  // closes on a click and stays as you last left it; it's also open while you work in it (`attention`: adding or
  // removing an index). One whose rows say Fix or Run is only marked, never opened by itself: checks answer
  // seconds after the page draws, and opening then would move the page.
  // `badge`: another badge than the state's (a gear for settings); `remember: false` for folds that come and go (one
  // per result), which start closed and aren't kept in the browser.
  function Fold({ name, state, summary, attention, busy, badge, remember = true, children }) {
    const section = React.useContext(SectionName);
    const [kept, keep] = useRemembered(`dupr-fold:${section}/${name}`);
    const [now, setNow] = React.useState(false);
    const [open, setOpen] = remember ? [kept, keep] : [now, setNow];
    const shown = open || attention;
    return h("div", { className: "dupr-fold" },
      // closed, Info rows (fine, only telling) count as OK: the badge says Fix or Run, or OK
      h(FoldHead, { badge: badge || (busy ? h(Busy) : h(Badge, { state: needsYou(state) ? state : "ok" })), name, summary,
        open: shown, attention: needsYou(state), onToggle: () => setOpen(!shown) }),
      shown && h(BsCard, { className: "dupr-card" }, children));
  }

  // what a row says in a fold's summary: its name and value, when both are text
  function rowSummary(row) {
    const { name, value, check } = row.props || {};
    let shown = value ?? (check ? number(missing(check)) : null);
    if (row.props?.busy && value == null) shown = "…";
    return typeof name === "string" && (typeof shown === "string" || typeof shown === "number") ? `${name} ${shown}` : null;
  }

  // Card's rows in a Fold; the summary, unless given, is each row's name and value. While its checks are still
  // being made (`checking`) and it has no rows yet, its line is there already, so the page doesn't move when they come.
  function FoldCard({ title, summary, checking, children }) {
    const rows = React.Children.toArray(children);
    if (!rows.length) {
      return checking ? h("div", { className: "dupr-fold", role: "status" }, h(FoldHead, {
        badge: h(Busy), name: title, summary: "Checking…", open: false, disabled: true,
      })) : null;
    }
    return h(Fold, {
      name: title, busy: rows.some((row) => row.props?.busy),
      state: worstState(rows.map((row) => row.props?.state).filter(Boolean)),
      summary: summary || rows.map(rowSummary).filter(Boolean).join(" · "),
    }, rows);
  }

  // A button for work Stash queues: it stays "Queued" until the job is done and the page has been checked again.
  function TaskButton({ label, run, done, job, title, disabled, variant = "secondary" }) {
    const [state, setState] = React.useState(null);
    const alive = React.useRef(true);
    React.useEffect(() => () => { alive.current = false; }, []);
    React.useEffect(() => { if (job) void follow(() => job, "Running"); }, [job]);
    async function follow(start, label = "Queued") {
      setState(label);
      try {
        await waitForJob(await start(), alive);
        if (alive.current) await done();
        if (alive.current) setState(null);
      } catch (error) {
        if (alive.current) setState(error.message);
      }
    }
    return h(Button, {
      size: "sm", variant: variant,  // an action, as Stash's task buttons; danger for one that replaces something
      disabled: disabled || state === "Queued" || state === "Running",
      title,
      onClick: () => follow(run),
    }, state || label);
  }

  // Asks before something that can't be undone easily, in Stash's own dialog: Cancel, and the action (danger by default)
  function Confirm({ title, text, action, variant = "danger", onCancel, onConfirm }) {
    return h(Modal, { show: true, onHide: onCancel },
      h(Modal.Header, { closeButton: true }, h(Modal.Title, null, title)),
      h(Modal.Body, null, text),
      h(Modal.Footer, null,
        h(Button, { variant: "secondary", onClick: onCancel }, "Cancel"),
        h(Button, { variant: variant, onClick: onConfirm }, action)));
  }

  // Stash's own task queue, as Settings → Tasks shows it: only while something is queued or running. `onFinished`
  // hears the descriptions of the tasks that ended (a page checks again, as they may have changed what it counts).
  function StashTasks({ onFinished, actions, docs = "features/dupr-page/#tasks" }) {
    const [jobs, setJobs] = React.useState([]);
    const seen = React.useRef(new Map());
    const heard = React.useRef(onFinished);
    heard.current = onFinished;
    React.useEffect(() => jobFeed.listen((now) => {
      const ids = new Set(now.map((job) => job.id));
      const ended = [...seen.current].filter(([id]) => !ids.has(id)).map(([, description]) => description);
      if (ended.length) heard.current?.(ended);
      seen.current = new Map(now.map((job) => [job.id, String(job.description)]));
      setJobs(now);
    }), []);
    if (!jobs.length && !actions) return null;
    return h(Section, { title: "Tasks", docs: docs }, h(Card, null,
      actions,
      jobs.map((job) => {
        const percent = job.progress == null ? null : Math.round(job.progress * 100);
        const name = String(job.description).replace("Running plugin task: ", "");
        return h(Row, {
          key: job.id, state: job.status === "RUNNING" ? "run" : "info", name,
          sub: h(React.Fragment, null,
            percent != null && h(ProgressBar, { now: percent, className: "dupr-progress", "aria-hidden": true }),
            (job.subTasks || []).slice(-1).join("") || (job.status === "READY" ? "Waiting" : null)),
          value: jobValue(job, percent),
        }, h(Button, {  // Stash's own Stop in its task list: an icon, off while stopping
          className: "minimal stop", size: "sm", title: "Stop", "aria-label": "Stop", disabled: job.status === "STOPPING",
          onClick: () => gql("mutation($id: ID!) { stopJob(job_id: $id) }", { id: job.id }).catch(() => {}),
        }, h(Icon, { icon: SOLID.faTimes })));
      }),
      h("div", { className: "small text-muted dupr-tasks-link" },
        h(Link, { to: "/settings?tab=tasks" }, "All tasks and their log in Settings → Tasks"))));
  }

  // the plugin's installed version, as Stash lists it, for the title (null until known)
  function usePluginVersion() {
    const [version, setVersion] = React.useState(null);
    React.useEffect(() => {
      let alive = true;
      gql("{ plugins { id version } }").then(({ plugins }) => {
        if (alive) setVersion((plugins || []).find((p) => p.id === PLUGIN)?.version || null);
      }).catch(() => {});
      return () => { alive = false; };
    }, []);
    return version;
  }

  // a Stash task's state, for its row
  function jobValue(job, percent) {
    if (job.status === "STOPPING") return "Stopping…";
    if (percent != null) return `${percent}%`;
    return job.status === "READY" ? "Queued" : "Running";
  }

  // A switch that saves one setting when it's clicked; greyed out while it saves, or when `disabled`.
  function Switch({ id, label, on, disabled, onChange }) {
    const [busy, setBusy] = React.useState(false);
    return h(Form.Check, {
      type: "switch", id, label: "", "aria-label": label, checked: on, disabled: busy || disabled,
      onChange: async () => { setBusy(true); try { await onChange(!on); } finally { setBusy(false); } },
    });
  }

  // entries under Settings > Tools, drawn like Stash's own there ([path, label] each); a plugin can't add to the
  // settings sidebar. The first section there holds the playground link; Stash draws Scene Tools with the same one.
  const isTools = (node) => React.Children.toArray(node).some((child) => child.props &&
    (child.props.heading?.props?.href === "/playground" || isTools(child.props.children)));
  function addToolsEntries(entries) {
    api.patch.before("SettingsToolsSection", function (props) {
      if (!isTools(props.children)) return [props];
      const entry = (to, label) => h("div", { key: to, className: "setting" },
        h("div", null, h("h3", null, h(Link, { to }, h("button", { type: "button", className: "btn btn-primary" },
          label)))),
        h("div"));
      return [{ ...props, children: h(React.Fragment, null, props.children, ...entries.map(([to, label]) => entry(to, label))) }];
    });
  }
  // stash-tool-kit: end

  const icon = (i, props) => (Icon && i ? h(Icon, { icon: i, fixedWidth: true, ...props }) : null);

  // stashnet-client: start (kit/stashnet-client.js of the StashNet repo, copied by kit/sync.py: edit it there, not here)
  const STASHNET_PATH = "/plugins/stashnet";  // StashNet's page, for a link to it
  const STASHNET_DOCS = "https://evolite.github.io/stashnet/";
  const STASHNET_ASK = 'mutation StashNetAsk($args: Map) { runPluginOperation(plugin_id: "stashnet", args: $args) }';

  // { ask(args), health(), can(capability, minApi) } over `run(query, variables)`, which returns the mutation's
  // data (the tool-page kit's gql, or Apollo's client.mutate(...).then((r) => r.data)). health() is asked once and
  // shared until refresh is true; a failed ask isn't kept.
  function stashNetClient(run) {
    const ask = (args) => run(STASHNET_ASK, { args }).then((data) => data.runPluginOperation);
    let asked = null;
    const health = (refresh = false) => {
      if (refresh || !asked) asked = ask({ mode: "health" }).catch((e) => { asked = null; throw e; });
      return asked;
    };
    // whether StashNet's health answer offers a capability (a mode or a feature): detect features from the answer,
    // and only raise minApi for a change that breaks
    const can = (answer, capability, minApi = 2) =>
      (answer?.api ?? 0) >= minApi && (answer?.capabilities || []).includes(capability);
    return { ask, health, can };
  }

  // Every problem StashNet answers with (docs: developers/plugin-api-troubleshooting), in plain words with where to
  // fix it. The words name StashNet's own pages, so any plugin can show them.
  const STASHNET_PROBLEMS = {
    needs_numpy: ["StashNet couldn't install numpy, which it needs. It installs it once, with internet.", "getting-started/installation/"],
    ml_unreachable: ["StashNet can't reach the ML server. Is it running? Its address is in StashNet's plugin settings.", "getting-started/configuration/"],
    faces_model: ["The ML server can't run the performer model.", "getting-started/configuration/"],
    search_model: ["The ML server can't run the search model.", "getting-started/configuration/"],
    ocr_model: ["The ML server can't run the text reading model. Update it.", "features/text-reading/"],
    gallery_empty: ["StashNet has learned no performers yet. Run Update performer gallery on the StashNet page, or add a performer index.", "features/performers/"],
    not_learned: ["StashNet doesn't know this performer's face yet. Give them a clear profile picture or add them to scenes, then run Update performer gallery on the StashNet page.", "features/performers/"],
    no_face: ["No face is clear enough in this picture.", "features/performers/"],
    index_empty: ["StashNet has indexed nothing yet. Run Update search index on the StashNet page.", "features/similar/"],
    nothing_liked: ["Nothing rated, O-counted or hearted is in StashNet's search index yet.", "features/similar/#for-you"],
    has_markers: ["This scene already has markers. Suggestions are only made for scenes without.", null],
    no_markers: ["StashNet has no markers to learn from: too few in its search index share a primary tag. Add markers, then run Update search index on the StashNet page, or ask for tags by name.", "features/visual-search/"],
    unreadable: ["No picture can be read from this item: its file is gone or broken.", null],
    not_indexed: ["This was added since StashNet's last index update. Run Update search index on the StashNet page.", "features/similar/"],
    not_checked: ["StashNet hasn't checked your tags yet. Press Check tags.", "developers/plugin-api/#doubts"],
    not_video: ["This is a still image, or a scene without a file.", null],
    ocr_off: ["Text reading is off. Turn it on under Features on the StashNet page.", "features/text-reading/"],
    faces_off: ["Performers is off. Turn it on under Features on the StashNet page.", "features/performers/"],
    search_off: ["Visual search is off. Turn it on under Features on the StashNet page.", "features/similar/"],
    nothing_read: ["StashNet hasn't read any text yet. Run Read text on the StashNet page.", "features/text-reading/"],
    not_read: ["This was added or changed since StashNet last read text. Run Read text on the StashNet page.", "features/text-reading/"],
    too_long: ["This is longer than Text reading's longest scene or clip, so its text isn't read.", "features/text-reading/"],
    type_not_indexed: ["That kind isn't in StashNet's search index. Add it under Features → Visual search → Index.", "features/similar/"],
    index_unreachable: ["Couldn't download the index. Check the link.", "developers/index-format/"],
    not_an_index: ["That file isn't a performer index or a catalog.", "developers/index-format/"],
    wrong_model: ["That index was made with another model, so StashNet can't use it.", "developers/index-format/"],
    index_damaged: ["The download was damaged: it doesn't match the catalog. Try again later.", "developers/index-format/"],
    site_taken: ["Another performer index already uses that site.", "developers/index-format/"],
    catalog_unreachable: ["That catalog can't be reached right now, or isn't a catalog. Try again later.", "developers/index-format/"],
    not_removable: ["StashNet didn't add that folder, so it leaves it alone. Remove it by hand.", "developers/index-format/"],
    not_a_url: ["That isn't a web address: it starts with http:// or https://.", null],
  };

  // { text, docs } for a problem StashNet answered with; one it doesn't know yet (a newer StashNet) gets a general
  // sentence and the troubleshooting page, never the code itself
  function stashNetProblem(problem) {
    const [text, docs] = STASHNET_PROBLEMS[problem] || ["StashNet can't answer this right now. Its page says why.", "developers/plugin-api-troubleshooting/"];
    return { text, docs: docs && `${STASHNET_DOCS}${docs}` };
  }
  // stashnet-client: end
  const StashNet = stashNetClient(gql);
  const stashnet = StashNet.ask;

  // what each item looks like, from Stash: one query per type
  const FIELDS = {
    image: ["findImages", "images", "id title rating100 o_counter studio { id } tags { id } performers { id } paths { thumbnail preview } visual_files { __typename ... on VideoFile { id path duration width height bit_rate size fingerprints { type value } } ... on ImageFile { id path width height size fingerprints { type value } } }"],
    scene: ["findScenes", "scenes", "id title rating100 o_counter play_count studio { id } tags { id } performers { id } scene_markers { seconds end_seconds } paths { screenshot preview } files { id path duration width height bit_rate size fingerprints { type value } }"],
    marker: ["findSceneMarkers", "scene_markers", "id title seconds end_seconds screenshot preview primary_tag { name } scene { id title files { duration width height } }"],
  };
  async function details(refs) {
    const ids = {};
    refs.forEach((r) => (ids[r.type] ||= new Set()).add(r.id));
    const out = {};
    await Promise.all(Object.entries(ids).map(async ([type, set]) => {
      const [query, list, fields] = FIELDS[type];
      const data = await gql(`query($i: [ID!]) { ${query}(ids: $i, filter: { per_page: -1 }) { ${list} { ${fields} } } }`, { i: [...set] });
      data[query][list].forEach((row) => { out[`${type}:${row.id}`] = { type, ...row }; });
    }));
    return out;
  }

  const key = (r) => `${r.type}:${r.id}`;

  // ---- StashNet's answer, checked: only well-formed items of the types asked for are kept
  const TYPES = new Set(["image", "scene", "marker"]);
  const ref = (r) => (r && TYPES.has(r.type) && /^\d+$/.test(String(r.id)) ? { type: r.type, id: String(r.id) } : null);
  function cleanGroups(answer, scope) {
    if (!answer || !Array.isArray(answer.groups)) throw new Error("StashNet's answer has no groups");
    const inScope = (r) => r && scope.includes(r.type);
    return answer.groups.map((g) => ({
      keep: inScope(ref(g.keep)) ? ref(g.keep) : null,
      copies: (g.copies || []).map((c) => ref(c) && { ...ref(c), ...(c.mirrored === true ? { mirrored: true } : {}) }).filter(inScope),
      cuts: (g.cuts || []).map((c) => (ref(c) && Number.isFinite(c.at) && c.at >= 0
        ? { ...ref(c), at: c.at, ...(c.mirrored === true ? { mirrored: true } : {}) } : null)).filter(inScope),
      markers: (g.markers || []).map(ref).filter((r) => r?.type === "marker"),
    })).filter(hasDuplicates);
  }
  // a group worth showing: a keep with anything else, or markers only (two or more of the same moment)
  const hasDuplicates = (g) => (g.keep && g.copies.length + g.cuts.length + g.markers.length) || (!g.keep && g.markers.length > 1);

  // ---- what Stash says now: every change is checked against this, just before it's made
  const fileOf = (item) => (item?.visual_files || item?.files || [])[0];
  const lengthOf = (item) => (item?.type === "marker" ? null : fileOf(item)?.duration);
  const isVideo = (item) => item && (item.type === "scene" ? Boolean(item.files?.length) : fileOf(item)?.__typename === "VideoFile");
  const isStill = (item) => item?.type === "image" && fileOf(item)?.__typename === "ImageFile";
  const SAME_SHAPE = 0.03;  // a still copy has the keep's width:height within 3 %: a resize keeps it, a crop doesn't
  function sameItem(keep, copy) {
    if (!keep || !copy) return "it's no longer in Stash";
    if (key(keep) === key(copy)) return "it's the one kept";
    if (isStill(keep) && isStill(copy)) {
      const a = fileOf(keep), b = fileOf(copy);
      const ra = a.width / a.height, rb = b.width / b.height;
      if (!ra || !rb || Math.abs(ra - rb) > SAME_SHAPE * Math.max(ra, rb)) return `the shapes differ (${a.width}×${a.height} and ${b.width}×${b.height})`;
      return null;
    }
    if (!isVideo(keep) || !isVideo(copy)) return "one is a picture, the other a video";
    const a = lengthOf(keep), b = lengthOf(copy);
    if (!a || !b || Math.abs(a - b) > SAME_LENGTH * Math.max(a, b)) return `the lengths differ (${clock(a)} and ${clock(b)})`;
    return null;
  }
  // a second opinion from Stash's own perceptual hash (phash) of each file: shown, never used to decide
  const STASH_AGREES = 8;  // most differing bits of 64, as "Medium" in Stash's Duplicate Checker
  const phashOf = (item) => (fileOf(item)?.fingerprints || []).find((f) => f.type === "phash")?.value;
  function stashAgrees(keep, copy) {
    const a = phashOf(keep), b = phashOf(copy);
    if (!a || !b || !/^[0-9a-f]+$/i.test(a + b)) return null;
    let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`), bits = 0;
    for (; x; x >>= 1n) bits += Number(x & 1n);
    return bits <= STASH_AGREES;
  }

  // What a copy's tile says about how it differs from the one kept: from StashNet's mirrored flag and the files' own
  // fields, nothing fetched. Each is [label, tooltip, className].
  const extension = (item) => (fileOf(item)?.path || "").split(".").pop().toLowerCase();
  const apartBy = (a, b, share) => Boolean(a && b) && Math.abs(a - b) > share * Math.max(a, b);
  // resized, or the same size of picture saved at another quality
  function qualityChip(a, b, video) {
    if (a.width && b.width && (a.width !== b.width || a.height !== b.height)) return ["Resized", `${b.width}×${b.height} against ${a.width}×${a.height}`];
    if (!(video ? apartBy(a.bit_rate, b.bit_rate, 0.1) : apartBy(a.size, b.size, 0.05))) return null;
    return [video ? "Re-encoded" : "Re-saved", "The same size of picture, saved at another quality"];
  }
  function formatChip(keep, copy) {
    const from = extension(keep), to = extension(copy);
    return from && to && from !== to ? ["Other format", `.${to} against .${from}`] : null;
  }
  function lengthChip(keep, copy) {
    const gap = Math.round((lengthOf(copy) || 0) - (lengthOf(keep) || 0));
    return gap ? [`${gap < 0 ? "Shorter" : "Longer"} by ${clock(Math.abs(gap))}`, "A few seconds more or less at the start or end"] : null;
  }
  function phashChip(keep, copy) {
    const agrees = stashAgrees(keep, copy);
    if (agrees == null) return null;
    return agrees ? ["Stash's phash agrees", "Stash's own perceptual hash of the two files is nearly the same", "text-success"]
      : ["Stash's phash differs", "Stash's own perceptual hash of the two files differs. That's common for real copies too: Stash hashes frames spread over the whole video, so a copy a few seconds shorter, or a mirrored one, hashes differently"];
  }
  function chipsOf(keep, copy, mirrored, whole) {
    const a = fileOf(keep), b = fileOf(copy);
    if (!a || !b) return [];
    return [
      mirrored ? ["Mirrored", "The picture is flipped left to right"] : null,
      qualityChip(a, b, isVideo(copy)),
      formatChip(keep, copy),
      whole && isVideo(copy) ? lengthChip(keep, copy) : null,
      whole ? phashChip(keep, copy) : null,  // a phash is of a whole video: a cut never matches
    ].filter(Boolean);
  }

  // Removing, as Stash's own Delete dialog asks: delete the file or not, and the generated files or not. A merged scene
  // copy whose file stays becomes an extra file of the kept scene; any other copy is re-added at the next Scan. The
  // boxes start as Stash's own Delete dialog's do (its delete defaults); without them, Delete file starts off.
  const REMOVE_CHOICE = { deleteFile: false, deleteGenerated: true };
  let stashDefaults = null;
  async function removeDefaults() {
    if (!stashDefaults) {
      stashDefaults = gql("{ configuration { defaults { deleteFile deleteGenerated } } }")
        .then((d) => ({ deleteFile: d.configuration.defaults.deleteFile ?? false, deleteGenerated: d.configuration.defaults.deleteGenerated ?? true }))
        .catch(() => REMOVE_CHOICE);
    }
    return stashDefaults;
  }

  const ids = (list) => (list || []).map((x) => x.id);
  const union = (...lists) => [...new Set(lists.flat())];
  // one after the other, never at once; the answers in order
  const inTurn = (list, work) => list.reduce(async (done, item) => [...await done, await work(item)], Promise.resolve([]));
  // what moves from the copy to the keep, as Stash's update input
  function moved(keep, copy, settings) {
    const input = { id: keep.id };
    if (settings.moveTags) {
      input.tag_ids = union(ids(keep.tags), ids(copy.tags));
      input.performer_ids = union(ids(keep.performers), ids(copy.performers));
      if (!keep.studio && copy.studio) input.studio_id = copy.studio.id;
    }
    if (settings.moveCounts && !keep.rating100 && copy.rating100) input.rating100 = copy.rating100;  // Stash's merge: the kept one's own rating, else the copy's
    return input;
  }

  // whether Stash's update would change the keep: each update also runs every plugin that reacts to edits, so one that
  // changes nothing is left out
  const changes = (keep, input) => Boolean(input.studio_id || input.rating100)
    || (input.tag_ids || []).length > ids(keep.tags).length || (input.performer_ids || []).length > ids(keep.performers).length;

  // a cut that adds nothing, so it's offered as a copy: of a scene that already has a marker over part of the cut (the
  // scene has it, and the moment is marked), or of a clip (a clip can't have markers; all of the cut is in it).
  // A marker without an end runs MARKER_LENGTH seconds, as StashNet takes it.
  const MARKER_LENGTH = 20;
  const markerIn = (scene, at, length) => (scene?.scene_markers || []).find((m) =>
    m.seconds <= at + length && (m.end_seconds ?? m.seconds + MARKER_LENGTH) >= at);
  // `cut` sits inside `whole` from `at` seconds: both videos, the cut shorter
  function fitsInside(whole, cut, at) {
    if (!whole || !cut) return "it's no longer in Stash";
    if (!isVideo(whole) || !isVideo(cut)) return "one of them isn't a video";
    const length = lengthOf(cut), all = lengthOf(whole);
    if (!length || !all || length >= all || !Number.isFinite(at) || at < 0 || at + length > all + 2) return "the shorter one doesn't fit inside it";
    return null;
  }
  function markedCut(keep, cut, at) {
    return fitsInside(keep, cut, at)
      || (keep.type === "scene" && !markerIn(keep, at, lengthOf(cut)) ? "the scene has no marker over it" : null);
  }

  // why this copy mustn't be removed, as Stash has both now; null when it may be
  function whyNot(keep, copy, copyRef) {
    if (copyRef.marked) return markedCut(keep, copy, copyRef.at);
    if (copyRef.holds) return fitsInside(copy, keep, copyRef.at);
    return sameItem(keep, copy);
  }
  // Stash's own merge: the copy's file becomes an extra file of the keep, so a Scan doesn't bring it back
  async function mergeScene(keep, copy, settings, choice) {
    await gql("mutation($i: SceneMergeInput!) { sceneMerge(input: $i) { id } }", { i: {
      source: [copy.id], destination: keep.id, values: moved(keep, copy, settings),
      play_history: settings.moveCounts, o_history: settings.moveCounts } });
    if (choice.deleteFile) await gql("mutation($i: [ID!]!) { deleteFiles(ids: $i) }", { i: ids(copy.files) });
  }
  // the copy's O's, added to the keep (50 at most)
  async function moveOs(keep, copy, settings) {
    const os = settings.moveCounts ? Math.min(copy.o_counter || 0, 50) : 0;
    if (!os) return;
    if (keep.type === "scene") {
      const now = new Date().toISOString();
      await gql("mutation($i: ID!, $n: [Timestamp!]) { sceneAddO(id: $i, times: $n) { count } }", { i: keep.id, n: Array.from({ length: os }, () => now) });
    } else if (keep.type === "image") {
      await inTurn(Array.from({ length: os }), () => gql("mutation($i: ID!) { imageIncrementO(id: $i) }", { i: keep.id }));
    }
  }

  async function removeCopy(keepRef, copyRef, settings, choice = REMOVE_CHOICE) {
    const now = await details([keepRef, copyRef]);
    const keep = now[key(keepRef)], copy = now[key(copyRef)];
    const wrong = whyNot(keep, copy, copyRef);
    if (wrong) throw new Error(`Not removed: ${wrong}`);
    if (keep.type === "scene" && copy.type === "scene" && !copyRef.marked && !copyRef.holds) return mergeScene(keep, copy, settings, choice);
    const input = moved(keep, copy, settings);
    const update = keep.type === "scene" ? "sceneUpdate(input: $i) { id }" : "imageUpdate(input: $i) { id }";
    const updateType = keep.type === "scene" ? "SceneUpdateInput" : "ImageUpdateInput";
    if (changes(keep, input)) await gql(`mutation($i: ${updateType}!) { ${update} }`, { i: input });
    await moveOs(keep, copy, settings);
    const destroy = copy.type === "scene" ? ["sceneDestroy", "SceneDestroyInput"] : ["imageDestroy", "ImageDestroyInput"];
    await gql(`mutation($i: ${destroy[1]}!) { ${destroy[0]}(input: $i) }`, { i: { id: copy.id, delete_file: choice.deleteFile, delete_generated: choice.deleteGenerated } });
  }

  let cutTag = null;
  async function markCut(keepRef, cutRef, at) {
    const now = await details([keepRef, cutRef]);
    const keep = now[key(keepRef)], cut = now[key(cutRef)];
    if (!keep || !cut) throw new Error("Not marked: it's no longer in Stash");
    if (keep.type !== "scene") throw new Error("Not marked: markers are only on scenes");
    const length = lengthOf(cut), whole = lengthOf(keep);
    if (!length || !whole || length >= whole || at < 0 || at + length > whole + 2) throw new Error("Not marked: the cut doesn't fit inside the scene");
    if ((keep.scene_markers || []).some((m) => Math.abs(m.seconds - at) < 2)) return "already marked";
    if (!cutTag) {
      const found = await gql("query($n: String!) { findTags(tag_filter: { name: { value: $n, modifier: EQUALS } }) { tags { id } } }", { n: CUT_TAG });
      cutTag = found.findTags.tags[0]?.id || (await gql("mutation($n: String!) { tagCreate(input: { name: $n }) { id } }", { n: CUT_TAG })).tagCreate.id;
    }
    await gql("mutation($i: SceneMarkerCreateInput!) { sceneMarkerCreate(input: $i) { id } }", { i: {
      scene_id: keep.id, seconds: at, end_seconds: at + length, title: cut.title || base(fileOf(cut)?.path),
      primary_tag_id: cutTag, tag_ids: ids(cut.tags) } });
    return "marked";
  }

  // ---- what's remembered, in DeDuplicatorrr's own plugin settings: the options, and pairs that aren't duplicates
  async function loadSaved() {
    const data = await gql(`{ configuration { plugins(include: ["${PLUGIN}"]) } }`);
    const saved = data.configuration.plugins?.[PLUGIN] || {};
    const parse = (text, fallback) => { try { return JSON.parse(text) ?? fallback; } catch { return fallback; } };
    return { options: parse(saved.options, {}), apart: new Set(parse(saved.notDuplicates, [])) };
  }
  async function save(changes) {
    const data = await gql(`{ configuration { plugins(include: ["${PLUGIN}"]) } }`);
    await gql("mutation($p: ID!, $i: Map!) { configurePlugin(plugin_id: $p, input: $i) }",
      { p: PLUGIN, i: { ...data.configuration.plugins?.[PLUGIN], ...changes } });
  }
  // how many duplicates a group holds: its copies, cuts and markers
  const duplicates = (g) => g.copies.length + g.cuts.length + g.markers.length;
  const byCode = (x, y) => (x < y ? -1 : 1);  // the order remembered pairs are stored in
  const pair = (a, b) => [key(a), key(b)].sort(byCode).join("|");
  const groupKey = (g) => (g.keep ? key(g.keep) : key(g.markers[0]));
  function withoutApart(groups, apart) {
    return groups.map((g) => g.keep ? { ...g,
      copies: g.copies.filter((c) => !apart.has(pair(g.keep, c))),
      cuts: g.cuts.filter((c) => !apart.has(pair(g.keep, c))),
      markers: g.markers.filter((m) => !apart.has(pair(g.keep, m))) } : g)
      .filter(hasDuplicates);
  }
  const clock = (s) => {
    if (s == null) return "";
    s = Math.round(s);
    const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = String(s % 60).padStart(2, "0");
    return hh ? `${hh}:${String(mm).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
  };
  function bytes(n) {
    if (n == null) return "";
    if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
    return n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`;
  }
  const rate = (n) => (n ? `${(n / 1e6).toFixed(1)} Mb/s` : "");
  const base = (p) => (p || "").split("/").pop();
  const folder = (p) => (p || "").split("/").slice(0, -1).join("/");
  const TYPE_NAMES = { clip: "Clip", picture: "Picture", scene: "Scene", marker: "Marker" };
  // what Look in offers: Stash's images split into clips (videos) and pictures, as StashNet names them
  const KINDS = [["clip", "Clips"], ["picture", "Pictures"], ["scene", "Scenes"], ["marker", "Markers"]];
  const KIND_HINTS = { clip: "Videos that Stash lists under Images.",
    picture: "Photos and other still pictures under Stash's Images. A picture is only ever a copy of another picture.",
    scene: "Stash's scenes.", marker: "Stash's scene markers. Never removed: they only show where a video comes from." };
  function kindOf(item) {
    if (item?.type !== "image") return item?.type;
    return fileOf(item)?.__typename === "ImageFile" ? "picture" : "clip";
  }
  const typeOfKind = (kind) => (kind === "clip" || kind === "picture" ? "image" : kind);
  const typesOf = (kinds) => [...new Set(kinds.map(typeOfKind))];

  // one item as the page shows it: picture, preview, link, file facts
  function view(item) {
    if (!item) return null;
    if (item.type === "marker") {
      const f = item.scene?.files?.[0] || {};
      return {
        title: item.title || item.primary_tag?.name || "Marker", link: `/scenes/${item.scene.id}?t=${item.seconds}`,
        picture: item.screenshot, preview: item.preview,
        facts: [["In", item.scene.title || `Scene ${item.scene.id}`], ["At", clock(item.seconds)],
          ["Resolution", f.width ? `${f.width}×${f.height}` : ""]],
      };
    }
    const f = (item.visual_files || item.files || [])[0] || {};
    return {
      title: item.title || base(f.path), link: item.type === "scene" ? `/scenes/${item.id}` : `/images/${item.id}`,
      picture: item.paths?.thumbnail || item.paths?.screenshot, preview: item.paths?.preview,
      path: f.path, size: f.size, height: f.height, length: f.duration, bitrate: f.bit_rate,
      facts: [["Length", clock(f.duration)], ["Resolution", f.width ? `${f.width}×${f.height}` : ""],
        ["Bitrate", rate(f.bit_rate)], ["Size", bytes(f.size)]],
    };
  }


  // a picture that plays its preview while the pointer is on it
  function Thumb({ v, badge }) {
    const [hover, setHover] = React.useState(false);
    return h("div", { className: "dupes-thumb", onMouseEnter: () => setHover(true), onMouseLeave: () => setHover(false) },
      hover && v.preview
        ? h("video", { src: v.preview, autoPlay: true, muted: true, loop: true, playsInline: true })
        : v.picture && h("img", { src: v.picture, alt: "", loading: "lazy" }),
      badge);
  }

  // one badge per role, the same on the tiles, the group lines and the legend
  const ROLES = {
    keep: [null, "Keep", "The one that stays: the longest, then the best quality. Choose another with Keep this one instead."],
    copy: ["warning", "Copy", "The same video, within 10 % of the keep's length, or the same picture; or a cut of a clip, or of a scene that has a marker over it. It's removed; its tags and counts are merged into the one kept."],
    cut: ["info", "Cut", "A shorter part of the keep, from where it says. Never removed; with Mark where cuts start on, a marker can show where it starts."],
    marker: ["secondary", "Marker", "A marker showing the same moment. Never removed."],
  };
  function RoleBadge({ role, className = "" }) {
    const [variant, label] = ROLES[role];
    return h(BS.Badge, { variant, className: variant ? className : `dupes-keep-badge ${className}` }, label);
  }

  // Stash's own Delete dialog, for removing copies: its markup, its wording and its two choices
  function RemoveDialog({ show, count, files, merged, busy, onHide, onRemove }) {
    const [choice, setChoice] = React.useState(REMOVE_CHOICE);
    React.useEffect(() => { if (show) void removeDefaults().then(setChoice); }, [show]);  // fresh each time it opens
    const flip = (name) => setChoice((c) => ({ ...c, [name]: !c[name] }));
    const one = count === 1;
    return h(Modal, { className: "ModalComponent", keyboard: false, show, onHide },
      h(Modal.Header, null, icon(SOLID.faTrashAlt || SOLID.faTrash), h("span", null, one ? "Remove Copy" : `Remove ${count} Copies`)),
      h(Modal.Body, null,
        h("p", null, one
          ? "Are you sure you want to remove this copy? Unless the file is also deleted, it will be re-added when scan is performed (a scene copy's file stays as an extra file of the kept scene)."
          : "Are you sure you want to remove these copies? Unless the files are also deleted, they will be re-added when scan is performed (a scene copy's file stays as an extra file of the kept scene)."),
        merged && h("p", null, merged),
        choice.deleteFile && files?.length > 0 && h(React.Fragment, null,
          h("p", null, `The following ${files.length === 1 ? "file" : "files"} will be deleted permanently:`),
          h("ul", { className: "dupes-files" }, files.slice(0, 20).map((f) => h("li", { key: f }, f)),
            files.length > 20 && h("li", { className: "text-muted" }, `…and ${files.length - 20} more`))),
        h(Form, null,
          h(Form.Check, { id: "dupr-delete-file", checked: choice.deleteFile, label: "Delete file", onChange: () => flip("deleteFile") }),
          h(Form.Check, { id: "dupr-delete-generated", checked: choice.deleteGenerated, label: "Delete generated supporting files", onChange: () => flip("deleteGenerated") }))),
      h(Modal.Footer, { className: "ModalFooter" }, h("div"),
        h("div", null,
          h(Button, { variant: "secondary", disabled: busy, onClick: onHide }, "Cancel"),
          h(Button, { variant: "danger", className: "ml-2", disabled: busy, onClick: () => onRemove(choice) }, "Remove"))));
  }
  function mergedLine(settings, each) {
    const what = [settings.moveTags && "tags, performers and studio", settings.moveCounts && "ratings and counts"].filter(Boolean).join(", ");
    if (!what) return null;
    const where = each ? " in each group" : "";
    return `Their ${what} are merged into the one kept${where} first.`;
  }
  const filesOf = (item) => (item?.files || item?.visual_files || []).map((f) => f.path).filter(Boolean);

  // one item of a group: its role, picture, facts; the keep is chosen here
  function Tile({ item, role, at, keep, onKeep, better, chips, marked, holds }) {
    const v = view(item);
    if (!v) return null;
    return h("div", { className: `dupes-tile${keep ? " keep" : ""}` },
      h(Thumb, { v, badge: h(RoleBadge, { role, className: "dupes-role" }) }),
      h("div", { className: "dupes-tile-body" },
        h(Link, { to: v.link, className: "dupes-title", title: v.title }, v.title),
        h("div", { className: "small text-muted" }, TYPE_NAMES[kindOf(item)], item.type === "image" && " · an Image in Stash",
          role === "cut" && ` · starts at ${clock(at)} in the keep`,
          marked && ` · from ${clock(at)} in the keep${marked === "marked" ? ", already marked" : ", all of it"}`,
          holds && ` · has all of the one kept, from ${clock(at)}`),
        chips?.length > 0 && h("div", { className: "dupes-chips" }, chips.map(([label, tip, className]) =>
          h("span", { key: label, className: ["dupes-chip small", className].filter(Boolean).join(" "), title: tip }, label))),
        h("dl", { className: "dupes-facts" }, v.facts.filter(([, value]) => value).map(([name, value]) => h(React.Fragment, { key: name },
          h("dt", { className: "text-muted" }, name),
          h("dd", { className: better?.[name] === false ? "text-muted" : "" }, value)))),
        v.path && h("div", { className: "small text-muted dupes-path", title: v.path }, folder(v.path)),
        role !== "marker" && h(Form.Check, {
          type: "radio", id: `keep-${key(item)}`, name: `keep-of-${onKeep.group}`, checked: keep,
          onChange: () => onKeep(item), label: keep ? "Keeping this one" : "Keep this one instead", className: "mt-2",
        })));
  }

  // how a copy compares with the keep: a lower value is muted
  function compare(keepView, v) {
    if (!keepView || !v) return {};
    return {
      Resolution: (v.height || 0) >= (keepView.height || 0),
      Bitrate: (v.bitrate || 0) >= (keepView.bitrate || 0),
      Length: (v.length || 0) >= (keepView.length || 0) - 1,
    };
  }

  // what's removed and what stays a cut, for the keep chosen. Keeping a shorter part: the keep and its whole copies
  // become copies that hold it, from where it starts; the other parts stay cuts
  function rolesFor(group, keepKey) {
    const members = [group.keep, ...group.copies].filter(Boolean);
    const pieces = [...group.copies.filter((c) => c.marked), ...group.cuts];  // shorter parts of the keep, from `at`
    const keepRef = [...members, ...group.cuts].find((m) => key(m) === keepKey);
    if (!pieces.includes(keepRef)) return { keepRef, copies: members.filter((m) => key(m) !== keepKey), cuts: group.cuts };
    const copies = members.filter((m) => !m.marked).map((m) => ({ type: m.type, id: m.id, holds: true, at: keepRef.at, mirrored: m.mirrored }));
    return { keepRef, copies, cuts: pieces.filter((c) => key(c) !== keepKey) };
  }
  const counted = (n, one, many) => n > 0 && `${n} ${n === 1 ? one : many}`;
  const theCopies = (n) => (n === 1 ? "the copy" : `${n} copies`);
  // what the group holds, as the legend names it: a copy, else a cut, else only markers
  function mainRole(copies, cuts) {
    if (copies.length) return "copy";
    return cuts.length ? "cut" : "marker";
  }

  function Group({ group, items, index, settings, onDone, onApart }) {
    const toast = useToast();
    const [keepKey, setKeep] = React.useState(group.keep ? key(group.keep) : null);
    const keepItem = items[keepKey];
    const { keepRef, copies, cuts } = rolesFor(group, keepKey);
    const flipped = (ref) => Boolean(ref.mirrored) !== Boolean(keepRef?.mirrored);  // StashNet's flag is against its keep
    const keepView = view(keepItem);
    const choose = (item) => setKeep(key(item));
    choose.group = index;
    const title = keepView?.title || "Markers that show the same moment";
    const parts = [counted(copies.length, "copy", "copies"), counted(group.cuts.length, "cut", "cuts"),
      counted(group.markers.length, "marker", "markers")].filter(Boolean);
    const [busy, setBusy] = React.useState(false);
    const keptAsFound = keepKey === (group.keep && key(group.keep));  // cut positions are into StashNet's keep
    const [asking, setAsking] = React.useState(false);
    async function run(work, done) {
      setBusy(true);
      try { toast.success(await work() || done); onDone(index); }
      catch (e) { toast.error(e.message || String(e)); }
      finally { setBusy(false); }
    }
    const remove = (choice) => run(async () => {
      await inTurn(copies, (c) => removeCopy(keepItem, c, settings, choice));
    }, `Removed ${theCopies(copies.length)} of “${title}”`);
    const mark = () => run(async () => {
      const results = await inTurn(group.cuts, (c) => markCut(group.keep, c, c.at));
      return results.every((r) => r === "already marked") ? "Already marked" : null;
    }, `Marked where ${group.cuts.length === 1 ? "the cut starts" : "the cuts start"} in “${title}”`);
    const apart = () => run(() => onApart([...copies, ...cuts, ...group.markers].map((m) => pair(keepItem || group.markers[0], m))),
      "Remembered: these aren't duplicates");
    const saved = copies.reduce((sum, c) => sum + (view(items[key(c)])?.size || 0), 0);

    return h(Fold, {
      name: title, summary: parts.join(" · "), remember: false,
      badge: h(RoleBadge, { role: mainRole(copies, group.cuts) }),
    },
      h("div", { className: "dupes-tiles" },
        keepItem && h(Tile, { item: keepItem, role: "keep", keep: true, onKeep: choose }),
        copies.map((c) => h(Tile, { key: key(c), item: items[key(c)], role: "copy", onKeep: choose, better: compare(keepView, view(items[key(c)])), marked: c.marked, holds: c.holds, at: c.at,
          chips: chipsOf(keepItem, items[key(c)], flipped(c), !c.marked && !c.holds) })),
        cuts.map((c) => h(Tile, { key: key(c), item: items[key(c)], role: "cut", at: c.at, onKeep: choose })),
        group.markers.map((m) => h(Tile, { key: key(m), item: items[key(m)], role: "marker", onKeep: choose }))),
      h("div", { className: "dupes-group-actions" },
        copies.length > 0 && h(Button, { size: "sm", variant: "danger", disabled: busy, onClick: () => setAsking(true) },
          copies.length === 1 ? "Remove the copy…" : `Remove the ${copies.length} copies…`),
        settings.markCuts && group.cuts.length > 0 && group.keep?.type === "scene" && h("span", {
          title: keptAsFound ? undefined : "Where a cut starts is known only in the keep StashNet chose: choose that one to mark" },
          h(Button, { size: "sm", variant: "secondary", disabled: busy || !keptAsFound, onClick: mark },
            group.cuts.length === 1 ? "Mark where the cut starts" : "Mark where the cuts start")),
        h(Button, { size: "sm", variant: "secondary", disabled: busy, onClick: apart }, "Not duplicates"),
        saved > 0 && h("span", { className: "small text-muted ml-auto" }, `Frees ${bytes(saved)}`)),
      h(RemoveDialog, { show: asking, count: copies.length, busy, merged: mergedLine(settings),
        files: copies.flatMap((c) => filesOf(items[key(c)])), onHide: () => setAsking(false),
        onRemove: (choice) => { setAsking(false); void remove(choice); } }));
  }



  // resolves when Stash's job `id` has left the queue: "stopped" when it was stopped on the way
  async function jobEnds(id) {
    let stopped = false;
    for (;;) {
      const { jobQueue } = await gql("{ jobQueue { id status } }");
      const job = (jobQueue || []).find((j) => String(j.id) === String(id));
      if (!job) return stopped ? "stopped" : "done";
      stopped = stopped || ["STOPPING", "CANCELLED"].includes(job.status);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  // a Run in progress, with how long so far
  function Waiting({ since }) {
    const [now, setNow] = React.useState(Date.now());
    React.useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
    const seconds = Math.round((now - since) / 1000);
    return h(Card, null,
      h(Row, { busy: true, name: "Finding duplicates…", value: clock(seconds) }));
  }



  function DuplicatesPage() {
    const toast = useToast();
    const [scope, setScope] = React.useState(null);  // what to compare: what StashNet's index holds, at first
    const [indexed, setIndexed] = React.useState(null);  // StashNet's search.types: only those can be compared
    const [canTask, setCanTask] = React.useState(false);  // StashNet has the Find duplicates task (0.26 and later)
    const [state, setState] = React.useState({});  // nothing is looked for until Run is pressed

    const [settings, setSettings] = React.useState({ moveTags: true, moveCounts: true, markCuts: false });
    const [apart, setApart] = React.useState(new Set());
    React.useEffect(() => {
      (async () => {
        const health = await StashNet.health().catch(() => null);
        if (!StashNet.can(health, "duplicates")) {
          throw new Error("Needs StashNet with its duplicates call (API 2 or later), and Visual search on.");
        }
        // duplicates come from StashNet's search index: Visual search must be on, and working
        if (health.features?.search === false) throw new Error("StashNet's Visual search is off: turn it on under Features on the StashNet page, and run Update search index.");
        if (health.search?.problem) throw new Error(stashNetProblem(health.search.problem).text);
        if (!health.search?.pictures) throw new Error("StashNet's search index is empty: run Update search index on the StashNet page first.");
        const saved = await loadSaved();
        setSettings((s) => ({ ...s, ...saved.options }));
        setApart(saved.apart);
        const types = (Array.isArray(health.search?.types) ? health.search.types : [...TYPES]).filter((t) => TYPES.has(t));
        setIndexed(types);
        setScope(KINDS.map(([kind]) => kind).filter((kind) => types.includes(typeOfKind(kind))));
        setCanTask(StashNet.can(health, "find_duplicates"));
      })().catch((e) => setState({ error: e.message }));
    }, []);
    const [done, setDone] = React.useState(new Set());
    const [confirm, setConfirm] = React.useState(false);

    async function run() {
      if (!scope.some((t) => t !== "marker")) {  // a marker only shows where a clip, picture or scene comes from
        setState({ error: "Nothing to compare: choose Clips, Pictures or Scenes. Markers only show where a video comes from." });
        return;
      }
      const started = Date.now();
      setState({ loading: true, since: started });
      setDone(new Set());
      setIndexChanged(false);
      const of = typesOf(scope.filter((t) => t !== "marker")), against = typesOf(scope);
      try {
        // the slow part as a StashNet job (find_duplicates), so Stash's task list shows it; the call then answers fast
        if (canTask) {
          const { runPluginTask: job } = await gql("mutation($a: Map) { runPluginTask(plugin_id: \"stashnet\", description: \"Find duplicates\", args_map: $a) }",
            { a: { mode: "find_duplicates", of, against } });
          if (await jobEnds(job) === "stopped") { setState({}); toast.success("Stopped"); return; }
        }
        const answer = await stashnet({ mode: "duplicates", of, against });
        if (answer?.problem) throw new Error(stashNetProblem(answer.problem).text);
        const groups = cleanGroups(answer, against);
        const items = await details(groups.flatMap((g) => [g.keep, ...g.copies, ...g.cuts, ...g.markers]).filter(Boolean));
        // what Stash no longer has is left out
        // and what isn't a chosen kind: a clip or a picture is known from Stash's file
        const there = (r) => r && items[key(r)] && scope.includes(kindOf(items[key(r)]));
        const found = groups.map((g) => ({ ...g, keep: there(g.keep) ? g.keep : null, copies: g.copies.filter(there),
          cuts: g.cuts.filter(there), markers: g.markers.filter(there) }))
          .map((g) => {
            const keep = g.keep && items[key(g.keep)];
            if (!isVideo(keep)) return g;
            const marked = g.cuts.filter((c) => !markedCut(keep, items[key(c)], c.at));
            return { ...g, copies: [...g.copies, ...marked.map((c) => ({ ...c, marked: keep.type === "scene" ? "marked" : "inside" }))],
              cuts: g.cuts.filter((c) => !marked.includes(c)),
              markers: g.markers.filter((m) => String(items[key(m)]?.scene?.id) !== String(keep.id)) };
          })
          .filter(hasDuplicates)
          .sort((a, b) => duplicates(b) - duplicates(a));  // most duplicates first; ties keep StashNet's order
        setState({ groups: found, items, scope: scope.join(), took: (Date.now() - started) / 1000 });
      } catch (e) {
        setState({ error: e.message });
      }
    }
    // StashNet's index changed while the page was open: what Run found may be out of date
    const [indexChanged, setIndexChanged] = React.useState(false);
    const tasksEnded = React.useCallback((ended) => {
      if (ended.some((description) => /Update search index/i.test(description))) setIndexChanged(true);
    }, []);
    const version = usePluginVersion();
    const stale = state.groups && (state.scope !== scope?.join() || indexChanged);

    const shown = withoutApart(state.groups || [], apart);
    const groups = shown.filter((g) => !done.has(groupKey(g)));
    const count = (pick) => groups.reduce((n, g) => n + pick(g).length, 0);
    const copies = count((g) => g.copies), cuts = count((g) => g.cuts), markers = count((g) => g.markers);
    const set = (name) => (on) => {
      const next = { ...settings, [name]: on };
      setSettings(next);
      save({ options: JSON.stringify(next) }).catch((e) => toast.error(e.message));
    };
    const finish = (i) => setDone(new Set([...done, i]));
    async function markApart(pairs) {
      const next = new Set([...apart, ...pairs]);
      await save({ notDuplicates: JSON.stringify([...next]) });
      setApart(next);
    }
    const [removing, setRemoving] = React.useState(null);
    async function removeAll(choice) {
      setConfirm(false);
      const todo = groups.filter((g) => g.keep && g.copies.length);
      const total = todo.reduce((n, g) => n + g.copies.length, 0);
      let removed = 0;
      const skipped = [], finished = new Set(done);
      for (const g of todo) {
        let left = 0;
        for (const c of g.copies) {  // counted by copy: one group can hold them all
          setRemoving(`${removed + skipped.length} of ${total} done`);
          try {
            await removeCopy(g.keep, c, settings, choice); removed += 1;
          } catch (e) { left += 1; skipped.push(`${view(state.items[key(c)])?.title || key(c)}: ${e.message}`); }
        }
        if (!left && !g.cuts.length && !g.markers.length) finished.add(groupKey(g));
        setDone(new Set(finished));  // a finished group goes from the list right away
      }
      setRemoving(null);
      if (removed) toast.success(`Removed ${removed} ${removed === 1 ? "copy" : "copies"}`);
      if (skipped.length) toast.error(`${skipped.length} not removed. ${skipped.slice(0, 3).join(" · ")}${skipped.length > 3 ? " …" : ""}`);
    }

    return h("div", { className: "container-fluid dupr-page", ref: (el) => readTheme(el, "dupr") },
      h(Title, { text: "DeDuplicatorrr", docs: `${DOCS}${PAGE_DOCS}`, to: STASHNET, toLabel: "← StashNet", version, repo: "evolite/deduplicatorrr" }),

      h(Card, null,
        // the same rows as everywhere: the role's badge as the name, what it means under it
        [["keep", groups.length], ["copy", copies], ["cut", cuts], ["marker", markers]].map(([role, n]) =>
          h(Row, { key: role, name: h(RoleBadge, { role }), sub: ROLES[role][2], value: state.groups ? n : "–" }))),

      h(Section, { title: "Compare", docs: PAGE_DOCS },
        h(Fold, {
          name: "Look in", badge: h("span", { className: "dupr-state" }, icon(SOLID.faMagnifyingGlass || SOLID.faSearch)),
          summary: scope ? KINDS.filter(([type]) => scope.includes(type)).map(([, label]) => label).join(", ") || "Nothing" : "Checking…",
        }, KINDS.map(([type, label]) => {
          const missing = indexed && !indexed.includes(typeOfKind(type));
          return h(Row, {
            key: type, state: "info",
            name: h(React.Fragment, null, icon({ clip: SOLID.faFilm, picture: SOLID.faImage, scene: SOLID.faVideo, marker: SOLID.faLocationDot || SOLID.faMapMarkerAlt }[type], { className: "mr-1" }), label),
            sub: missing ? "Not in StashNet's index: add it under Features on the StashNet page (Visual search → Index)." : KIND_HINTS[type],
          }, h(Switch, {
            id: `dupes-look-${type}`, label, on: !!scope?.includes(type), disabled: !indexed?.includes(typeOfKind(type)),
            onChange: () => scope && setScope(scope.includes(type) ? scope.filter((t) => t !== type) : [...scope, type]),
          }));
        }))),

      h(Fold, {
        name: "When an item is removed", badge: h("span", { className: "dupr-state" }, icon(SOLID.faGear || SOLID.faCog)),
        summary: [
          (settings.moveTags || settings.moveCounts ? `${[settings.moveTags && "Tags and performers", settings.moveCounts && "ratings and counts"].filter(Boolean).join(", ")} are merged into the one kept` : "Nothing is merged").replace(/^ratings/, "Ratings"),
          settings.markCuts ? "cuts can be marked" : "cuts aren't marked"].join(" · "),
      },
        h(Row, { state: "info", name: "Merge tags, performers and studio", sub: "The one kept gets the copy's tags and performers as well as its own, and its studio if it has none." }, h(Switch, { id: "dupes-tags", label: "Merge tags, performers and studio", on: settings.moveTags, onChange: set("moveTags") })),
        h(Row, { state: "info", name: "Merge rating, O-count and play count", sub: "The one kept keeps its own rating, or gets the copy's if it has none, as Stash's merge does; O-counts and play counts are added together." }, h(Switch, { id: "dupes-counts", label: "Merge rating, O-count and play count", on: settings.moveCounts, onChange: set("moveCounts") })),
        h(Row, { state: "info", name: "Mark where cuts start", sub: "Cut groups get a button that adds a marker to the full scene where the shorter part starts. Off: cuts are only shown." }, h(Switch, { id: "dupes-mark-cuts", label: "Mark where cuts start", on: settings.markCuts, onChange: set("markCuts") }))),

      h("div", { className: "dupes-groups-head mt-4" },
        h(Heading, { text: "Groups", docs: PAGE_DOCS, className: "mb-0" }),
        state.groups && h("span", { className: "text-muted" }, `${groups.length} to review`,
          stale ? ` · ${indexChanged ? "StashNet's index has changed" : "Look in has changed"}: run again`
            : state.took != null && ` · found in ${state.took < 60 ? `${Math.max(1, Math.round(state.took))} s` : clock(state.took)}`),
        h(Button, { size: "sm", variant: "secondary", className: "ml-auto", disabled: !scope || state.loading, onClick: run,
          title: "Asks StashNet which videos and pictures are the same" },
          state.loading ? "Running…" : state.groups ? "Run again" : "Run"),
        copies > 0 && h(Button, { variant: "danger", size: "sm", onClick: () => setConfirm(true) }, `Remove all ${copies} copies…`)),

      state.loading && h(Waiting, { since: state.since }),
      state.error && h(Card, null, h(Row, { state: "warn", name: "StashNet couldn't answer", sub: state.error })),
      state.groups && !groups.length && h(Card, null, h(Row, { state: "ok", name: "Nothing left to review." })),
      removing && h(Card, null, h(Row, { busy: true, name: `Removing… ${removing}`, sub: "Keep this page open: closing or refreshing it stops after the current copy." })),
      groups.map((g) => h(Group, { key: groupKey(g), index: groupKey(g), group: g, items: state.items, settings, onDone: finish, onApart: markApart })),
      h(StashTasks, { onFinished: tasksEnded, docs: PAGE_DOCS }),

      h(RemoveDialog, { show: confirm, count: copies, busy: Boolean(removing),
        merged: [`${copies} copies in ${groups.filter((g) => g.copies.length).length} groups.`, mergedLine(settings, true),
          "Each copy is checked against Stash first: one that's gone or no longer the same is left alone."].filter(Boolean).join(" "),
        files: groups.flatMap((g) => g.copies.flatMap((c) => filesOf(state.items[key(c)]))),
        onHide: () => setConfirm(false), onRemove: removeAll }));
  }

  api.register.route(PATH, DuplicatesPage);

  addToolsEntries([[PATH, "DeDuplicatorrr"]]);
})();
