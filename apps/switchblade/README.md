# Cubby for Switchblade

A [Switchblade](https://github.com/anomalyco/switchblade) plugin that looks up
Cubby records from the launcher.

- **Main search:** type or paste up to five shortcodes to see each record's name and type.
- **Search Cubby:** search by name, or paste up to ten shortcodes, with thumbnails and a details pane.

Return opens the record in Cubby. The action menu copies its code or link.

## Build and install

The plugin is written in Blood and needs a Switchblade checkout to build:

```sh
bash <switchblade>/scripts/build-plugin.sh "$PWD/apps/switchblade" -o "$PWD/apps/switchblade/plugin.wasm"
switchblade ext install "$PWD/apps/switchblade"
```

Run **Connect Cubby** in Switchblade and paste a Cubby API key. Reinstalling
over an existing copy keeps the key.

## Limits

Switchblade draws main-search rows on one line without images, so thumbnails
only appear in Search Cubby. Cubby CI does not build this plugin.
