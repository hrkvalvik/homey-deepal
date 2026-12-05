#!/bin/sh
# Install the working copy as a separate "test" app next to the published one.
#
# The copy gets its own app id (com.github.hrkvalvik.deepal.test), the name
# "Changan Deepal (Test)", an orange colour and "(test)" on the driver, widget
# and new devices, so its Flow cards and devices are easy to tell apart.
# Nothing in this folder is changed.
#
# Usage, from macOS Terminal (see CLAUDE.md):  sh scripts/install-test.sh [install|run]
set -eu

mode="${1:-install}"
src="$(cd "$(dirname "$0")/.." && pwd)"
dest="${TMPDIR:-/tmp}/homey-deepal-test"

rm -rf "$dest"
mkdir -p "$dest"
rsync -a --exclude .git --exclude node_modules --exclude docs --exclude scripts "$src/" "$dest/"

node - "$dest" <<'JS'
const fs = require('fs');
const path = require('path');
const dir = process.argv[2];
const edit = (file, fn) => {
  const full = path.join(dir, file);
  const json = JSON.parse(fs.readFileSync(full, 'utf8'));
  fn(json);
  fs.writeFileSync(full, `${JSON.stringify(json, null, 2)}\n`);
};
const mark = (names, suffix) => Object.fromEntries(Object.entries(names).map(([lang, text]) => [lang, `${text}${suffix}`]));

edit('.homeycompose/app.json', app => {
  app.id = `${app.id}.test`;
  app.name = { en: 'Changan Deepal (Test)', no: 'Changan Deepal (Test)' };
  app.brandColor = '#F28C28';
});
edit('drivers/vehicle/driver.compose.json', driver => { driver.name = mark(driver.name, ' (test)'); });
edit('widgets/car/widget.compose.json', widget => { widget.name = mark(widget.name, ' (test)'); });

const driverJs = path.join(dir, 'drivers/vehicle/driver.js');
const source = fs.readFileSync(driverJs, 'utf8');
const marked = source.replace(
  "|| 'Deepal',",
  "|| 'Deepal'} (test)`,",
).replace("name: vehicle.nickName ||", 'name: `${vehicle.nickName ||');
if (marked === source) throw new Error('Could not mark the device name in driver.js');
fs.writeFileSync(driverJs, marked);
JS

cd "$dest"
echo "Test app prepared in $dest"
case "$mode" in
  install) homey app install ;;
  run) homey app run --remote ;;
  *) echo "Unknown mode: $mode (use install or run)" >&2; exit 1 ;;
esac
