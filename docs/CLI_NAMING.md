# CLI Naming Shortlist & Collision Check

Date: 2026-12-28. Selected product name: **`BitDesk`** (CLI binary **`bk`**, `dist/bk`, package `bitdesk`).
**Status: Rename applied (`meldrail` → `BitDesk` / `bk`).**

## 1. Selection criteria

- **3–4 lowercase ASCII letters**, `git`-style fundamental terminal utility feel (fast to type repeatedly in `next`, `work submit`, `check run`, `inbox`).
- **No Linux host / POSIX / standard distro binary collision** (`command -v`, `which`, `/bin`, `/usr/bin`, `/usr/local/bin`, `dpkg-query`, `apt-cache`).
- **Minimal domain collision** across AI agent tooling, developer CLIs, and major package registries (`npm`, `PyPI`, `crates.io`, GitHub user/org).
- **Explicitly rejected:** `bit` (rejected per `docs/NEXT.md` due to `bit.dev` collision, plus active multi-repo `git` tool on npm `v1.0.20` and high-download crate).

## 2. Verification method & scope (checked 2026-12-28)

Checked on this Linux host (`linux/x64`, Ubuntu):
- Local PATH & binaries: `command -v <name>`, `which <name>`, `ls -d /bin/<name> /usr/bin/<name> /usr/local/bin/<name>`.
- Debian/Ubuntu package index: `dpkg-query -S "*/bin/<name>"` and `apt-cache show "^<name>$"`.
- Manual pages: `man -w <name>` (note: this host runs Ubuntu minimized without `man-db` pages installed, so `man -w` prints the unminimize notice; `apt-cache` and `/bin`/`/usr/bin` remain authoritative for distro binaries).
- Online registries (HTTP GET with 4s timeout on 2026-12-28):
  - npm: `https://registry.npmjs.org/<name>`
  - PyPI: `https://pypi.org/pypi/<name>/json`
  - crates.io: `https://crates.io/api/v1/crates/<name>`
  - GitHub account/org: `https://api.github.com/users/<name>`
- **Unverified / not checked:** USPTO/EUIPO trademark databases, Homebrew core/cask formula index on macOS, Go pkg index (`pkg.go.dev`), and domain registrar availability (`.dev`/`.sh`/`.io`) — must be checked before public release.

## 3. Recommended shortlist (6 candidates, 3–4 letters)

| Rank | Name | Len | Host PATH / `apt` | npm | PyPI | crates.io | GitHub user | Assessment |
|---|---|---:|---|---|---|---|---|---|
| 1 | **`taut`** | 4 | none / none | `200` (`v0.0.1` "queue for ficion") | **`404` (free)** | `200` (240 dl, GUI lib) | `200` | **Top pick.** Zero host/apt/PyPI collision, zero AI/CLI overlap, crisp meaning ("tight, disciplined, zero slack"). |
| 2 | **`kord`** | 4 | none / none | `200` (`v0.0.1-alpha.1` empty) | `200` (music framework) | `200` (music theory) | `200` | **Strong.** Zero host/apt collision, zero AI/CLI overlap, phonetic "cord / coordination". |
| 3 | **`vow`** | 3 | none / none | `200` (`v0.4.20` DOM promises) | `200` (`v0.2.0` self-signed certs) | `200` (4.1k dl, Serde file) | `200` | **Strong 3-letter.** Shortest to type; zero host/apt/AI overlap; evokes binding contracts & guarantees. |
| 4 | **`weld`** | 4 | none / none | `200` (`v0.2.2` JS template) | `200` (`v0.0.6` empty) | `200` (10.2k dl, Weld runtime) | `200` | **Good metaphor** ("meld" + join), but `Weld` is known in Rust/data-parallel runtimes. |
| 5 | **`keel`** | 4 | none / none | `200` (`v0.513.0` backend framework) | `200` (`v0.1` process killer) | `200` (1.9k dl, k8s client) | `200` | **Moderate.** Clean nautical stability metaphor, but active npm backend framework (`v0.513.0`). |
| 6 | **`cask`** | 4 | none / none | `200` (`v0.0.0` placeholder) | `200` (`v0.1.1` DI microframework) | `200` (16.1k dl, KV store) | `200` | **Moderate.** Strong artifact-sealing metaphor, but collides conceptually with Homebrew Cask (`brew cask`). |

## 4. Evaluated & rejected / collision-flagged candidates

| Name | Len | Status | Blocking collision evidence |
|---|---:|---|---|
| **`takt`** | 4 | **Rejected** | Direct domain collision on npm: `v0.83.0` — *"Workflow control for AI coding agents"*. |
| **`moor`** | 4 | **Rejected** | Ubuntu `apt` package (`moor`: *"Pager designed to just do the right thing without any configuration"*) + crates.io AI agent container tool. |
| **`rail`** | 4 | **Rejected** | Ubuntu `apt` package (`rail`: *"Replace Agent-string Internal Library"*) + active npm/PyPI/crates packages. |
| **`bit`** | 3 | **Rejected** | Rejected per `docs/NEXT.md` (`bit.dev` platform collision), plus npm `v1.0.20` (*"A multi-repository git tool"*) and crates.io (`624k` downloads). |
| **`meldrail`** | 8 | **Current provisional** | Zero collisions on host (`none`), `apt` (`none`), npm (`404`), PyPI (`404`), crates.io (`404`), GitHub user (`404`). Too long for frequent terminal typing; retained until user picks a 3–4 letter final name. |

## 5. Final selection (applied 2026-12-28)

Selected **`BitDesk`** (2-letter CLI **`bk`**) — zero collisions on host `PATH`, `apt`, npm (`404`), PyPI (`404`), and GitHub user/org (`404`), cleanly expressing an AI-agent task & review desk.
1. `package.json` `bin`, `dist/bk`, `BITDESK_HOME` / `BITDESK_SESSION` / `BITDESK_BIN`, `adapters/opencode/` (`bk_*` tools), tests, and docs updated.
2. Public trademark/domain clearance remains to be checked before any external public release.
