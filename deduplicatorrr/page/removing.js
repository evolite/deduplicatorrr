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

