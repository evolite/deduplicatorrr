# Releasing

1. Push your changes to the default branch.
Before you run it, add the new version's section to `RELEASE_NOTES.md` (see the top of that file) and push.

2. Run the Release workflow: **Actions → Release → Run workflow**, and pick patch, minor or major. Or:
   `gh workflow run release.yml -R evolite/deduplicatorrr -f bump=patch`
3. It tags the next version, bumps the version in the plugin files, publishes the release and updates the plugin index. Then `git pull --ff-only`.

Never tag or bump versions by hand.
