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
      { p: PLUGIN, i: { ...(data.configuration.plugins?.[PLUGIN] || {}), ...changes } });
  }
  // how many duplicates a group holds: its copies, cuts and markers
  const duplicates = (g) => g.copies.length + g.cuts.length + g.markers.length;
  const pair = (a, b) => [key(a), key(b)].sort().join("|");
  const groupKey = (g) => (g.keep ? key(g.keep) : key(g.markers[0]));
  function withoutApart(groups, apart) {
    return groups.map((g) => g.keep ? { ...g,
      copies: g.copies.filter((c) => !apart.has(pair(g.keep, c))),
      cuts: g.cuts.filter((c) => !apart.has(pair(g.keep, c))),
      markers: g.markers.filter((m) => !apart.has(pair(g.keep, m))) } : g)
      .filter((g) => (g.keep && g.copies.length + g.cuts.length + g.markers.length) || (!g.keep && g.markers.length > 1));
  }
  const clock = (s) => {
    if (s == null) return "";
    s = Math.round(s);
    const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = String(s % 60).padStart(2, "0");
    return hh ? `${hh}:${String(mm).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
  };
  const bytes = (n) => (n == null ? "" : n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
  const rate = (n) => (n ? `${(n / 1e6).toFixed(1)} Mb/s` : "");
  const base = (p) => (p || "").split("/").pop();
  const folder = (p) => (p || "").split("/").slice(0, -1).join("/");
  const TYPE_NAMES = { clip: "Clip", picture: "Picture", scene: "Scene", marker: "Marker" };
  // what Look in offers: Stash's images split into clips (videos) and pictures, as StashNet names them
  const KINDS = [["clip", "Clips"], ["picture", "Pictures"], ["scene", "Scenes"], ["marker", "Markers"]];
  const KIND_HINTS = { clip: "Videos that Stash lists under Images", picture: "Photos and other still pictures under Stash's Images",
    scene: "Stash's scenes", marker: "Stash's scene markers" };
  const kindOf = (item) => (item?.type === "image" ? (fileOf(item)?.__typename === "ImageFile" ? "picture" : "clip") : item?.type);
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
    return variant ? h(BS.Badge, { variant, className }, label) : h("span", { className: `badge dupes-keep-badge ${className}` }, label);
  }

  // one item of a group: its role, picture, facts; the keep is chosen here
  // Stash's own Delete dialog, for removing copies: its markup, its wording and its two choices
  function RemoveDialog({ show, count, files, merged, busy, onHide, onRemove }) {
    const [choice, setChoice] = React.useState(REMOVE_CHOICE);
    React.useEffect(() => { if (show) removeDefaults().then(setChoice); }, [show]);  // fresh each time it opens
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
  const mergedLine = (settings, each) => (settings.moveTags || settings.moveCounts)
    ? `Their ${[settings.moveTags && "tags, performers and studio", settings.moveCounts && "ratings and counts"].filter(Boolean).join(", ")} are merged into the one kept${each ? " in each group" : ""} first.`
    : null;
  const filesOf = (item) => (item?.files || item?.visual_files || []).map((f) => f.path).filter(Boolean);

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
          h("span", { key: label, className: `dupes-chip small${className ? ` ${className}` : ""}`, title: tip }, label))),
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

  function Group({ group, items, index, settings, onDone, onApart }) {
    const toast = useToast();
    const members = [group.keep, ...group.copies].filter(Boolean);
    const pieces = [...group.copies.filter((c) => c.marked), ...group.cuts];  // shorter parts of the keep, from `at`
    const [keepKey, setKeep] = React.useState(group.keep ? key(group.keep) : null);
    const keepItem = items[keepKey];
    // keeping a shorter part: the keep and its whole copies become copies that hold it, from where it starts;
    // the other parts stay cuts
    const keepRef = [...members, ...group.cuts].find((m) => key(m) === keepKey);
    const keptPart = pieces.includes(keepRef);
    const copies = keptPart
      ? members.filter((m) => !m.marked).map((m) => ({ type: m.type, id: m.id, holds: true, at: keepRef.at, mirrored: m.mirrored }))
      : members.filter((m) => key(m) !== keepKey);
    const cuts = keptPart ? pieces.filter((c) => key(c) !== keepKey) : group.cuts;
    const flipped = (ref) => Boolean(ref.mirrored) !== Boolean(keepRef?.mirrored);  // StashNet's flag is against its keep
    const keepView = view(keepItem);
    const choose = (item) => setKeep(key(item));
    choose.group = index;
    const title = keepView?.title || "Markers that show the same moment";
    const parts = [copies.length && `${copies.length} ${copies.length === 1 ? "copy" : "copies"}`,
      group.cuts.length && `${group.cuts.length} ${group.cuts.length === 1 ? "cut" : "cuts"}`,
      group.markers.length && `${group.markers.length} ${group.markers.length === 1 ? "marker" : "markers"}`].filter(Boolean);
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
      for (const c of copies) await removeCopy(keepItem, c, settings, choice);
    }, `Removed ${copies.length === 1 ? "the copy" : `${copies.length} copies`} of “${title}”`);
    const mark = () => run(async () => {
      const results = [];
      for (const c of group.cuts) results.push(await markCut(group.keep, c, c.at));
      return results.every((r) => r === "already marked") ? "Already marked" : null;
    }, `Marked where ${group.cuts.length === 1 ? "the cut starts" : "the cuts start"} in “${title}”`);
    const apart = () => run(() => onApart([...copies, ...cuts, ...group.markers].map((m) => pair(keepItem || group.markers[0], m))),
      "Remembered: these aren't duplicates");
    const saved = copies.reduce((sum, c) => sum + (view(items[key(c)])?.size || 0), 0);

    return h(Fold, {
      name: title, summary: parts.join(" · "), remember: false,
      // what the group holds, as the legend names it: a copy, else a cut, else only markers
      badge: h(RoleBadge, { role: copies.length ? "copy" : group.cuts.length ? "cut" : "marker" }),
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
        onRemove: (choice) => { setAsking(false); remove(choice); } }));
  }



