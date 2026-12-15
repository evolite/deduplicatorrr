"""Adds or replaces this plugin's entry in the Stash plugin index (index.yml) of the pages repo."""
import os
import re

plugin_id, name, description = os.environ["PLUGIN_ID"], os.environ["PLUGIN_NAME"], os.environ["PLUGIN_DESCRIPTION"]
entry = (
    f"- id: {plugin_id}\n"
    f"  name: {name}\n"
    "  metadata:\n"
    f"    description: {description}\n"
    f"  version: {os.environ['VERSION']}\n"
    f'  date: "{os.environ["DATE"]}"\n'
    f"  path: {os.environ['URL']}\n"
    f"  sha256: {os.environ['HASH']}"
)
path = os.environ.get("INDEX", "/tmp/pages/index.yml")
with open(path) as f:
    content = f.read()
# ids this plugin had before (no one installed them): their entries are dropped
for old in filter(None, os.environ.get("OLD_IDS", "").split(",")):
    content = re.sub(rf"\n?- id: {re.escape(old)}\n.*?(?=\n- |\Z)", "", content, flags=re.DOTALL)
pattern = rf"- id: {re.escape(plugin_id)}\b.*?(?=\n- |\Z)"
if re.search(pattern, content, flags=re.DOTALL):
    content = re.sub(pattern, entry, content, flags=re.DOTALL)
else:
    content = content.rstrip("\n") + "\n" + entry + "\n"
with open(path, "w") as f:
    f.write(content)
