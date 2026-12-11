# localmcpbrower memory (one screen; open details via the routing table)

## State (2026-11-18)
- Stable **3.4.0** since 2026-12-11 (promoted on the owner's word: tracker block list, aged-browser recycling, batch_fetch dump / lite; ideas from Obscura).
- Stable **3.2.0** (promoted by the owner 2026-11-19), Stable **3.3.1** since 2026-11-19 (3.3.0 = MCP SDK 2.4.0 + fingerprint workspaces on Linux, core 0.2.12; 3.3.1 = Linux core rebuilt on Ubuntu 20.04, glibc >= 2.31, so Ubuntu 22.04 / Debian 11 work; promote on the owner's word with `claude/scripts/promote-release.mjs`): release packages bundle production deps, one release project per platform. Staff PCs are installed / updated by the bastion local host ankotti-local (≥ 0.1.6, default channel); ai-kit is the fallback.
- MCP SDK 2.4.0 (protocol 2025-11-25). The owner asked for the MCP upgrade on 2026-11-19, which is why the SDK lines in `claude/package.json` were changed by the AI that once; the judge-layer rule below still stands.
- Browser: patchright 1.63 + full Chromium (headless too; no headless shell); no JS fingerprint spoofing; `node claude/test/stealth-check.mjs` must report 0 findings.
- 57 tools (smoke 59 steps); PM2 `claudemcp-headless` 3215 / `claudemcp-browser` 3213; clients via `bin/shim.mjs` or launcher `~/.ankotti/browser-mcp/shim.mjs`.
- Fingerprint workspaces (3.1.0+): `space_new {fingerprint: true, prewarm?: [...]}` hands the browser to company infra powerbrowser-core (repo admin/powerbrowser, `docs/core.md`) and attaches over CDP. Since 3.2.0 the core is auto-installed from the company download source (`core-install.ts`); since 3.3.0 per platform (`CORE_RELEASE.builds`: win32-x64, linux-x64; macOS unsupported). New core = upload to sz `/opt/baolei-dl/browser-core/<v>/<platform>/` + bump the pins + release. See architecture §12.1; check `node claude/test/fingerprint-e2e.mjs`.

## Red lines
- Judge layer (`claude/eval/**`, both `package.json` except release version bumps, `claude/tsconfig.json`, `.ankotti/evolve.json`, CI): AI doesn't touch.
- No fingerprint spoofing in pages of browsers this service launches (fingerprint workspaces are spoofed by the core, not here); page scripts only via per-page CDP (`browser.ts preparePage`), never route-injected HTML.
- No credentials in the repo (mirrored to GitHub).
- Promote to all staff (release center) = owner only. Local-host desired items: AI may create / change / retire directly (audited, revertible).
- Never npm install / compile on staff PCs: ship it in the package; Chromium from company mirror nodes.
- AI-only docs in English; replies, commits, release notes, panel text in Chinese.

## Routing
| Need | Read |
|---|---|
| Release, release projects, local-host takeover, release pitfalls | `docs/memory/release.md` |
| Service shape, session semantics, client registration, must-know code pitfalls, dev-machine update | `docs/memory/dev-notes.md` |
| Architecture, anti-detection, desks, boundaries | `docs/architecture.md` |
| Tool usage | `USAGE.md` |
| Protocol / pipe design, pitfalls | `MCP-V2-PLAN.md` |
| Manual install (dev machines, no bastion) | `UPDATE-PROMPT.md` |
| Self-checks | `npm run test:unit`, `npm run test:smoke`, `pnpm eval`, `node claude/test/release-package-e2e.mjs`, `node claude/test/browser-recycle.mjs`, `node claude/test/batch-dump.mjs` |
