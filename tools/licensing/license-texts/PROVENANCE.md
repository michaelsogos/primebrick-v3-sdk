# Embedded canonical license texts — provenance

These files are the **canonical verbatim license texts** used as fallback when
no package in an artifact's closure carries its own license file (e.g.
foreign-platform optional binaries like `@img/sharp-libvips-linux-x64`, which
are never present in a Windows/macOS install tree).

## Source

Extracted on 2026-12-09 from `spdx-license-list@6.9.0`
(`package/spdx-full.json`, field `licenseText` per SPDX id) — the machine-readable
mirroring of the official SPDX license list (https://spdx.org/licenses/).
Extraction command: `npm pack spdx-license-list@6.9.0` → selective copy of the
ids above. No manual editing of any text — byte-verbatim.

Note: the SPDX text of `LGPL-3.0-*` structurally embeds the full GPL-3.0 text
followed by the LGPL supplemental terms — this is correct and required, since
LGPLv3 is defined as GPL-3.0 plus additional permissions.

## Update policy

- Never hand-edit a `.txt` here. Updates = re-extraction from a newer
  `spdx-license-list` version, recorded in this file.
- Carrier-first rule: texts physically distributed inside a closure package
  always win over these canonical copies (see `cli.ts` fallback chain).
- Adding a license id: extend the extraction set only when a real artifact
  conclusion requires it — the gate will tell you (violation: missing license
  text).
