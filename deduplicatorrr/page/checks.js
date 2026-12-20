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

