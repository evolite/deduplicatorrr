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
    return h(BsCard, { className: "dupr-card mt-2" },
      h(Row, { bare: true, name: "Finding duplicates…", value: clock(seconds) }));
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
        if (health.features?.search === false) throw new Error("StashNet's Visual search is off: turn it on under StashNet → Features → Visual search, and run Update index.");
        if (health.search?.problem) throw new Error(stashNetProblem(health.search.problem).text);
        if (!health.search?.pictures) throw new Error("StashNet's search index is empty: run Update index on the StashNet page first.");
        const saved = await loadSaved();
        setSettings((s) => ({ ...s, ...saved.options }));
        setApart(saved.apart);
        const types = (Array.isArray(health.search?.types) ? health.search.types : TYPES).filter((t) => TYPES.includes(t));
        setIndexed(types);
        setScope(KINDS.map(([kind]) => kind).filter((kind) => types.includes(typeOfKind(kind))));
        setCanTask(StashNet.can(health, "find_duplicates"));
      })().catch((e) => setState({ error: e.message }));
    }, []);
    const [done, setDone] = React.useState(new Set());
    const [confirm, setConfirm] = React.useState(false);

    async function run() {
      if (!scope.some((t) => t !== "marker")) {  // markers are only compared with videos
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
          .filter((g) => (g.keep && g.copies.length + g.cuts.length + g.markers.length) || (!g.keep && g.markers.length > 1))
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
      let removed = 0;
      const skipped = [], finished = new Set(done);
      for (const g of todo) {
        setRemoving(`${removed} of ${copies} removed`);
        let left = 0;
        for (const c of g.copies) {
          try {
            await removeCopy(g.keep, c, settings, choice); removed += 1;
          } catch (e) { left += 1; skipped.push(`${view(state.items[key(c)])?.title || key(c)}: ${e.message}`); }
        }
        if (!left && !g.cuts.length && !g.markers.length) finished.add(groupKey(g));
      }
      setDone(finished);
      setRemoving(null);
      if (removed) toast.success(`Removed ${removed} ${removed === 1 ? "copy" : "copies"}`);
      if (skipped.length) toast.error(`${skipped.length} not removed. ${skipped.slice(0, 3).join(" · ")}${skipped.length > 3 ? " …" : ""}`);
    }

    return h("div", { className: "container-fluid dupr-page dupes-page", ref: (el) => readTheme(el, "dupr") },
      h(Title, { text: "DeDuplicatorrr", docs: `${DOCS}${PAGE_DOCS}`, to: STASHNET, toLabel: "← StashNet", version , repo: "evolite/deduplicatorrr" }),

      h(BsCard, { className: "dupr-card dupes-legend mt-3" },
        [["keep", groups.length], ["copy", copies], ["cut", cuts], ["marker", markers]].map(([role, n]) =>
          h("div", { key: role, className: "dupr-row" },
            h("div", null, h(RoleBadge, { role })),
            h("div", { className: "small text-muted" }, ROLES[role][2]),
            h("div", { className: "dupr-value" }, state.groups ? n : "–"),
            h("div")))),

      h("h6", { className: "text-muted mt-3" }, "Compare", h(Help, { docs: PAGE_DOCS, about: "what is compared" })),
      h(BsCard, { className: "dupr-card" },
        h(Row, { bare: true, name: "Look in", sub: "Clips and Pictures are both Images in Stash: a clip is a video there, a picture a photo. A picture is only ever a copy of another picture. Markers are never removed: they only show where a video comes from." },
          h("div", { className: "dupes-kinds" }, [KINDS.slice(0, 2), KINDS.slice(2)].map((part, n) => h("div", { key: n, className: "dupes-kind-part" },
            h("span", { className: "small text-muted dupes-kind-label" }, n === 0 ? "Images" : "Scenes"),
            part.map(([type, label]) => h(Form.Check, {  // Stash's own switches, as on its Settings pages
              key: type, type: "switch", id: `dupr-kind-${type}`, disabled: !indexed?.includes(typeOfKind(type)),
              title: indexed && !indexed.includes(typeOfKind(type)) ? "Not in StashNet's index: add it under StashNet → Features → Visual search → Index" : KIND_HINTS[type],
              checked: !!scope?.includes(type),
              onChange: () => scope && setScope(scope.includes(type) ? scope.filter((t) => t !== type) : [...scope, type]),
              label: h(React.Fragment, null, icon({ clip: SOLID.faFilm, picture: SOLID.faImage, scene: SOLID.faVideo, marker: SOLID.faLocationDot || SOLID.faMapMarkerAlt }[type], { className: "mr-1" }), label),
            })))))),
        h(Row, { bare: true, name: state.groups ? (stale ? (indexChanged ? "StashNet's index has changed" : "Look in has changed") : "Looked for duplicates") : "Look for duplicates",
          sub: state.groups ? (stale ? "Run again to see what's there now." : "Run again after StashNet has indexed what's new.")
            : "Asks StashNet which videos and pictures are the same." },
          h(Button, { variant: "secondary", disabled: !scope || state.loading, onClick: run },
            state.loading ? "Running…" : state.groups ? "Run again" : "Run"))),

      h(StashTasks, { onFinished: tasksEnded, docs: PAGE_DOCS }),

      h(Fold, {
        name: "When an item is removed", badge: h("span", { className: "dupr-state" }, icon(SOLID.faGear || SOLID.faCog)),
        summary: [
          (settings.moveTags || settings.moveCounts ? `${[settings.moveTags && "Tags and performers", settings.moveCounts && "ratings and counts"].filter(Boolean).join(", ")} are merged into the one kept` : "Nothing is merged").replace(/^ratings/, "Ratings"),
          settings.markCuts ? "cuts can be marked" : "cuts aren't marked"].join(" · "),
      },
        h(Row, { bare: true, name: "Merge tags, performers and studio", sub: "The one kept gets the copy's tags and performers as well as its own, and its studio if it has none." }, h(Switch, { id: "dupes-tags", label: "Merge tags, performers and studio", on: settings.moveTags, onChange: set("moveTags") })),
        h(Row, { bare: true, name: "Merge rating, O-count and play count", sub: "The one kept keeps its own rating, or gets the copy's if it has none, as Stash's merge does; O-counts and play counts are added together." }, h(Switch, { id: "dupes-counts", label: "Merge rating, O-count and play count", on: settings.moveCounts, onChange: set("moveCounts") })),
        h(Row, { bare: true, name: "Mark where cuts start", sub: "Cut groups get a button that adds a marker to the full scene where the shorter part starts. Off: cuts are only shown." }, h(Switch, { id: "dupes-mark-cuts", label: "Mark where cuts start", on: settings.markCuts, onChange: set("markCuts") }))),

      h("div", { className: "dupes-groups-head mt-4" },
        h("h5", { className: "mb-0" }, "Groups", h(Help, { docs: PAGE_DOCS, about: "groups" })),
        state.groups && h("span", { className: "text-muted" }, `${groups.length} to review`,
          state.took != null && ` · found in ${state.took < 60 ? `${Math.max(1, Math.round(state.took))} s` : clock(state.took)}`),
        copies > 0 && h(Button, { variant: "danger", size: "sm", className: "ml-auto", onClick: () => setConfirm(true) }, `Remove all ${copies} copies…`)),

      state.loading && h(Waiting, { since: state.since }),
      state.error && h(BsCard, { className: "dupr-card" }, h(Row, { bare: true, name: "StashNet couldn't answer", sub: state.error })),
      !state.groups && !state.loading && !state.error && h("p", { className: "text-muted mt-3" }, "Press Run to look for duplicates."),
      state.groups && !groups.length && h("p", { className: "text-muted mt-3" }, "Nothing left to review."),
      removing && h("div", { className: "py-2 text-muted" }, `Removing… ${removing}`),
      groups.map((g) => h(Group, { key: groupKey(g), index: groupKey(g), group: g, items: state.items, settings, onDone: finish, onApart: markApart })),

      h(RemoveDialog, { show: confirm, count: copies, busy: Boolean(removing),
        merged: [`${copies} copies in ${groups.filter((g) => g.copies.length).length} groups.`, mergedLine(settings, true),
          "Each copy is checked against Stash first: one that's gone or no longer the same is left alone."].filter(Boolean).join(" "),
        files: groups.flatMap((g) => g.copies.flatMap((c) => filesOf(state.items[key(c)]))),
        onHide: () => setConfirm(false), onRemove: removeAll }));
  }

  api.register.route(PATH, DuplicatesPage);

  addToolsEntries([[PATH, "DeDuplicatorrr"]]);
})();
