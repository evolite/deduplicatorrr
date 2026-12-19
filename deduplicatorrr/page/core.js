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
      if (ended.length) heard.current(ended);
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

  // A switch that saves one setting when it's clicked; greyed out while it saves.
  function Switch({ id, label, on, onChange }) {
    const [busy, setBusy] = React.useState(false);
    return h(Form.Check, {
      type: "switch", id, label: "", "aria-label": label, checked: on, disabled: busy,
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
    unknown_tag: ["Stash has no tag by that name or alias. Check the spelling.", "features/tag-review/"],
    too_few: ["Fewer than 10 scenes, markers and images with this tag are in StashNet's search index: too little to learn from. Pick a tag with more, or run Update search index on the StashNet page.", "features/tag-review/"],
    has_markers: ["This scene already has markers. Suggestions are only made for scenes without.", null],
    no_examples: ["Nothing with this tag is in StashNet's search index, so there is nothing to learn from. Tag some scenes or add markers, then run Update search index on the StashNet page.", "features/tag-review/"],
    unreadable: ["No picture can be read from this item: its file is gone or broken.", null],
    not_indexed: ["This was added since StashNet's last index update. Run Update search index on the StashNet page.", "features/similar/"],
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

