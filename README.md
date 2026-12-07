# Scoop Bucket Template

<!-- Uncomment the following line after replacing placeholders -->
<!-- [![Tests](https://github.com/<username>/<bucketname>/actions/workflows/ci.yml/badge.svg)](https://github.com/<username>/<bucketname>/actions/workflows/ci.yml) [![Excavator](https://github.com/<username>/<bucketname>/actions/workflows/excavator.yml/badge.svg)](https://github.com/<username>/<bucketname>/actions/workflows/excavator.yml) -->

Template bucket for [Scoop](https://scoop.sh), the Windows command-line installer.

## How do I use this template?

1. Generate your own copy of this repository with the "Use this template"
   button.
2. Allow all GitHub Actions:
   - Navigate to `Settings` - `Actions` - `General` - `Actions permissions`.
   - Select `Allow all actions and reusable workflows`.
   - Then `Save`.
3. Allow writing to the repository from within GitHub Actions:
   - Navigate to `Settings` - `Actions` - `General` - `Workflow permissions`.
   - Select `Read and write permissions`.
   - Then `Save`.
4. Document the bucket in `README.md`.
5. Replace the placeholder repository string in `bin/auto-pr.ps1`.
6. Create new manifests by copying `bucket/app-name.json.template` to
   `bucket/<app-name>.json`.
7. Commit and push changes.
8. If you'd like your bucket to be indexed on `https://scoop.sh`, add the
   topic `scoop-bucket` to your repository.

## How do I install these manifests?

After manifests have been committed and pushed, run the following:

```pwsh
scoop bucket add <bucketname> https://github.com/<username>/<bucketname>
scoop install <bucketname>/<manifestname>
```

## How do I contribute new manifests?

To make a new manifest contribution, please read the [Contributing
Guide](https://github.com/ScoopInstaller/.github/blob/main/.github/CONTRIBUTING.md)
and [App Manifests](https://github.com/ScoopInstaller/Scoop/wiki/App-Manifests)
wiki page.

## OpenCode Desktop and cube one configuration (separate packages)

`bucket/opencode-desktop.json` installs only the OpenCode Desktop app and CLI from opencode.ai (version in the manifest).
`bucket/opencode-cubeone.json` depends on `opencode-desktop` and independently versions the cube one configuration
(version 1.1.47) from `files/opencode-cubeone-1.1.47.zip`. The ZIP root contains the installer, `managed`, `user`
and `plugins`, without a `cubeone` subdirectory. Existing installer sync functions are reused.
Published zips are immutable: every change of the scripts, rules, plugins or configuration needs a new version.

ZIP 1.1.28 adds native-request enforcement of the EU/ZDR inference restrictions to the existing Auto Pin plugin.
ZIP 1.1.29 adds the `cubeone-router` plugin (0.1.1) and the `cubeone-router` provider with `cubeone/auto-eu`
(key from `MODEL_ROUTER_KEY`, identity from `CUBEONE_PRINCIPAL`).
ZIP 1.1.30 removes that provider and the plugin entry from the configuration again, so the model list keeps only
`Auto (ZDR, EU)` and `Auto (ZDR, SALE)`; the plugin files stay in the package unused.
ZIP 1.1.31 makes **Auto (ZDR, EU)** the `cubeone-router` model (plugin 0.1.2, no variants) and default of every role.
The provider `OpenRouter (ZDR, EU)` uses `https://eu.openrouter.ai/api/v1` and keeps only the Latest aliases with an
EU endpoint.
ZIP 1.1.32 updates the router plugin to 0.1.3: every variant sends the same low reasoning effort, `reasoning_text` and
`reasoning_opaque` are removed from the history, more than 100 tools and HTTP failures give a readable message, and the
router key is also read from `~/.config/opencode/router.key`. `Install-OpenCodeRemote.ps1` copies `MODEL_ROUTER_KEY` of
the desktop to that file on the Linux targets (mode 0600, also with `-KeyOnly`).
ZIP 1.1.33 pins the built-in subagents `explore` and `general` to Auto (ZDR, EU) as well, so every subagent uses the
router instead of inheriting the model of the parent session.
ZIP 1.1.34 gives every subagent its own router model ID (`cubeone/architect`, `developer`, `explore`, `general`,
`quick`, `researcher`, `reviewer`, shown as `<Role> (ZDR, EU)`; plugin cubeone-router 0.1.4). The orchestrator stays on
`cubeone/auto-eu`. Build orchestration and the reviewer, developer and orchestrator prompts now review sparingly (only
risky packages, once, one fix round), which avoids developer/reviewer loops. The MCP pill (cubeone-mcp 1.1.0) switches a
server off and on; its tools are then not sent, and the choice is kept across restarts.
ZIP 1.1.35 (cubeone-mcp 1.1.1) no longer announces a switched-off MCP server as needing sign-in: no toast, no pill
warning and no note to the model.
ZIP 1.1.36 installs faster: the build leaves type declarations, source maps, docs, `typescript` and the unused `effect`
sources out of the `cubeone-pty` modules (4158 to 1641 files, 19.5 to 7.2 MB), and the installer compares file size
before hashing with .NET, which cuts the copy and verify steps to about 40 % of the time.
ZIP 1.1.37 restores the `cubeone-mcp` composer pill after newer OpenCode builds introduced their own MCP UI:
the plugin GUI now falls back to the current session when none is passed, and its pill uses the unique ID
`cubeone-mcp` instead of `mcp`, avoiding a collision with the built-in MCP entry.
ZIP 1.1.43 fixes the desktop SSH host updater in `Install-OpenCodeRemote.ps1`: the host list now travels to Node
through a temporary JSON file instead of a quoted command-line argument, so aliases such as `coding-vm-1` no longer
break JSON parsing. The script also resolves `ProfilePath` and `SourceDir` through fallbacks before any `Join-Path`
call, which avoids the later empty-path failure during manual runs.
Each SHA-256 is recorded in the configuration manifest; unchanged production dependencies are retained.
The strict installer checks the actual managed file list and contents before confirming success.
Desktop updates neither run that installer nor change machine or personal configuration.

### One-time migration from the combined package

After the split manifests and verified configuration ZIP are available, **close OpenCode Desktop AND its server**.
Scoop updates run the **old installed `uninstaller.script`**, which deletes `%ProgramData%\opencode` when run as
administrator. The app version remains 2.2.6, so a normal update will not replace that installed manifest.
Perform this one-time forced Desktop reinstall before installing the configuration; do not start either process
between these commands:

```powershell
scoop update opencode-desktop --force
scoop install opencode-cubeone
```

Start Desktop/server only after the configuration install succeeds. The old uninstall may have removed the managed
folder; the strict configuration install must restore it successfully before use. Personal files are retained.
This is an explicit migration, not an automatic action on normal updates. The new Desktop manifest has no managed
uninstaller, and uninstalling/updating the new configuration package never deletes `%ProgramData%\opencode`.

The external auto-updater must explicitly include **`opencode-cubeone`** in its package list; keeping only
`opencode-desktop` no longer updates configuration. That updater is not changed in this repository/package.

### Default install and the personal id

The default configuration install is lean and local. `scoop install opencode-cubeone` installs Desktop as a
dependency, writes the managed configuration in `%ProgramData%\opencode`, seeds the user's `~\.config\opencode`
without replacing personal files, and checks that the OpenRouter keys exist in the registry. The Scoop installer
calls `Install-OpenCodeCubeOne.ps1 -RequireManagedUpdate`: a required managed update that cannot be applied fails
installation rather than silently retaining stale managed files. Close Desktop AND its server before updates.
It starts no `ssh` or `wsl`, reads no SSH config, sets no personal id and registers no desktop hosts.
This also holds when the installer runs as SYSTEM. Desktop alone installs no cube one configuration.

```powershell
# Existing users of the combined package migrate first.
scoop install opencode-cubeone
```

#### Desktop server list (plugin `cubeone-ssh-hosts`)

The installer does not write the Desktop app's SSH server list, and no script of this package does. The managed
configuration lists a GUI-only plugin, `cubeone-ssh-hosts`, that fills an **empty** list from inside the Desktop app,
as the signed-in user, when the app starts. The app's built-in SSH plugin keeps its servers in one row of
`drafts.sqlite` in the app's data folder (table `state`, name `plugin.ssh`, key `servers`, entries
`{ id, target, name }`). The plugin's `main` part uses the app's own `node:sqlite` and:

- reads the aliases from the `Host` lines of the current user's `~\.ssh\config` as text. Only plain aliases count:
  letters, digits and `-`, starting with a letter or digit, no wildcard (`*`, `?`), no negation (`!`), no name
  containing `-win-`. Each alias counts once, whatever its case.
- writes them in one conditional statement inside one transaction, **only** if the row is missing or holds a valid
  empty JSON list (whitespace allowed). A list with entries, a JSON `null`, an object, malformed text or any other
  value is left exactly as it is, as is every other row.
- while the row is missing, the app imports a list from the literal flat key `ssh.servers` of its `opencode.settings`
  file (same data folder). A row written by the plugin would hide that list, so in that case the plugin reads the
  file first (read only, never written): a list with entries there means nothing is written (and counts as settled).
  A file or key it cannot understand (malformed JSON, not an object, the key is `null` or not a list, not a regular
  file, over 1 MiB, unreadable) means nothing is written either; the flag stays unset. A missing file, no such key, or
  an empty list there lets the seed go ahead. If the row already exists, it alone decides, because the app ignores
  the settings file then. The check and the write happen under one `BEGIN IMMEDIATE` transaction.
- never creates `drafts.sqlite` or any schema. The plugin only opens a file that already exists, with the SQLite URI
  `file:…?mode=rw` ("read and write, do not create"). Node documents no such option for `DatabaseSync`, so this rests on
  Node's source (`DatabaseSync::Open` always passes `SQLITE_OPEN_URI` to `sqlite3_open_v2`) and on a test of the real
  runtime: on Desktop 2.2.6's Electron 44.9.1 (Node 24.22.0, SQLite 3.53.4) and on Node 26.13 a missing file stays
  missing, the same call without `?mode=rw` creates it, and an existing file is opened and written. A runtime that
  stopped honouring the URI would fail to open the file (an error), not create it, and there is no fallback to a plain
  path. If the file or its `state` table does not exist yet (first start of a fresh install), nothing changes and the
  next start tries again.
- remembers success in its own flag (`plugin.cubeone-ssh-hosts` / `seeded`, written through the plugin storage). The
  flag is set after a successful seed or when the list already has entries, and never after "no alias", a missing
  database, a missing table, an unreadable or odd value, or an error. With the flag set it does nothing, so a list
  the user empties later stays empty.
- starts no process (no `node`, `sqlite3`, `ssh`, `wsl`), reads no key, writes no settings file, changes no SSH
  config or personal id, and is not run by the installer or by SYSTEM, only by the Desktop app of the user.

**When it shows.** The app reads the list once and caches it, so a list that was written during a start can first
appear at a **subsequent** start of the Desktop app, not necessarily in the window that is already open. A first launch
right after installing is therefore not guaranteed to show the servers, and neither is the second one: nothing
here is proven for a running Desktop yet. The plugin shows no notice. An existing list is never touched, so users who
built their list keep it, and the full setup (`Install-OpenCodeRemote.ps1`) no longer writes a host list either (it
used to replace the database list).

What was checked, and what was not:

- Checked: the plugin against the app's table layout with a stub of the plugin SDK (see Tests). The loader code of
  Desktop 2.2.6 was read: the bundle runs as `Function("require", "module", "exports", …)`, `exports.default` must be a
  `Plugin.define` result with `setup` or `main`, `electron` and Node built-ins are real in the main process, and
  `node:sqlite` is accepted.
- Checked: a GUI-only package without a server part loads on the real Desktop 2.2.6 server. An isolated
  `opencode-cli.exe serve` (own temporary profile, config and port, no managed service, no company configuration) listed
  `cubeone-ssh-hosts` as an active local plugin with `features: { gui: true }` and served its bundle on
  `/api/plugin/gui`.
- Not checked: a running Desktop app executing `main`, whether the built-in SSH plugin has already read the list by
  then, and how the app writes its own copy back after a connect or remove.

Each user sets the personal cube one id (`CUBEONE_PRINCIPAL`) once, on every machine, as that user. No
administrator rights are needed. The script ships in the package:

```powershell
$source = scoop prefix opencode-cubeone
& "$source\Set-OpenCodePrincipal.ps1"
```

`Set-OpenCodePrincipal.ps1` (parameter `-ProfilePath`, default the current user's profile) makes ssh send
`SetEnv CUBEONE_PRINCIPAL=<32 random URL-safe characters>` to `coding-vm-1` to `coding-vm-8` by adding a block to the
**existing** `~\.ssh\config`. It reads no registry value, makes no SSH connection, starts no `wsl` or CLI installer
and installs nothing. This is also the behavior with `-FullInstall:$false`.

To opt into the existing full remote setup instead, run the following as the Windows user who owns the profile:

```powershell
& "$source\Set-OpenCodePrincipal.ps1" -FullInstall
```

This passes the package directory and `-ProfilePath` to `Install-OpenCodeRemote.ps1` without `-PrincipalOnly`.
It includes the personal id step and the full WSL and SSH host setup; it does not run the machine installer.
The remote script's profile-user identity check and errors still apply.

In principal-only mode, it decides from what ssh would really use, read **offline** with `ssh.exe -G -F <config> <alias>` for each of the
eight aliases. `-G` only prints the effective settings. It connects to nothing and reads no key, and neither its
output nor the config is printed. The Windows OpenSSH client (`%SystemRoot%\System32\OpenSSH\ssh.exe`) is used first.
OpenSSH uses only the first `SetEnv` line that applies to a host and ignores all later ones, which is why a plain
extra line would not be safe.

- All eight aliases already get the same valid id (22 to 80 characters of `A-Z a-z 0-9 _ -`; quoted, from `Host *`
  or next to other variables is fine): nothing is written, not even the timestamp.
- Only some aliases get a valid id: that id is reused for all eight. An id under an unrelated `Host` does not count.
- No alias gets one: 32 random characters (CSPRNG) are generated.
- A missing SSH config is an error. Nothing is created and no host is invented.
- Stops with the file unchanged and a message that says what to do by hand: a malformed id, different ids for
  different aliases, other `SetEnv` variables for the eight aliases that a new line would hide, or a config that
  `ssh.exe -G` cannot read.
- **Not supported, left unchanged:** a config with `Include` (included files are not checked) or with a `Match` line
  that has `exec`. `ssh -G` would run that command, so the config is only read as text and `ssh` is not started.
  Those lines stay as they are and nothing is suggested to remove; the message says how to set the id by hand.
- **Setting the id by hand** (for every case where the file is left unchanged): keep an id that already exists for
  any of `coding-vm-1` to `coding-vm-8`; otherwise make one of 22 to 80 characters (`A-Z a-z 0-9 _ -`), for example
  `[guid]::NewGuid().ToString('N')` in PowerShell. Add `CUBEONE_PRINCIPAL=<id>` to the **first `SetEnv` line that
  applies** to each of the eight hosts and keep the variables and the `Host` scope that line already has (ssh
  ignores every later `SetEnv` line). Only where no `SetEnv` applies to them yet, put
  `Host coding-vm-1 ... coding-vm-8` with `    SetEnv CUBEONE_PRINCIPAL=<id>`, followed by `Host *`, in front of the
  old settings at the top of the file, so those settings keep applying to every host. Never add just the two lines
  at the top: that would move the old top-of-file settings into the block or hide an existing `SetEnv`.
- The new text is only inserted at the very start of the file (after a BOM): the block with the eight aliases, then
  `Host *` so settings that stood at the top of the file still apply to every host, then the original bytes. Before
  anything is written, `ssh -G` is run on a temporary copy: the eight aliases must get exactly this id and nothing
  else, and no other setting of the eight aliases or of an unrelated alias may change. Otherwise the file stays
  as it is. The file is written in place and keeps its permissions. Host keys and private keys are not touched.
### Full install (administrators) and the identity it runs as

The full remote setup is still shipped, for administrators. It installs the managed configuration, the plugins
and the OpenRouter key on WSL distros and Linux SSH hosts (`Install-OpenCodeRemote.ps1`). It is off unless asked
for with `-FullInstall`:

```powershell
$source = scoop prefix opencode-cubeone
& "$source\Install-OpenCodeCubeOne.ps1" -SourceDir $source -FullInstall
# or only the remote part, for example one host and no WSL (one alias per call):
& "$source\Install-OpenCodeRemote.ps1" -SourceDir $source -SkipWsl -OnlyHost coding-vm-1
```

It needs the SSH keys of the Windows user who owns the profile and a server account with passwordless `sudo`
(`sudo -n`). `ssh.exe` signs in with the key and the key file permissions of the identity that runs it. Pointing
`HOME` or `USERPROFILE` at another profile does not change that identity, so the setup only works as the Windows
user who owns the profile. An administrator who is a different Windows identity than the profile owner does not
get a workaround: the setup is deferred, and there is no `sudo` or Windows impersonation.

| `-FullInstall` runs as | Result |
| --- | --- |
| The profile user (for example `scoop install` in a normal session) | The remote setup runs directly. |
| SYSTEM (auto-updater), or any other account | The Scoop install succeeds and the remote setup is **deferred**. Nothing is read, connected or sent. The warning contains the exact command to run once as the profile user. |
| The profile cannot be matched to exactly one user account | Deferred as well, with the same command. |

**The remote setup is never done automatically for SYSTEM.** This package does not start anything in the user's
session; there is no hook in this repository that does. After the deferral, run the command from the warning as
the profile user, for example:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<opencode-cubeone app dir>\Install-OpenCodeRemote.ps1" -SourceDir "<opencode-cubeone app dir>" -ProfilePath "C:\Users\<name>"
```

The profile SID comes from `HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList` (profile paths and SID
names only). `Install-OpenCodeRemote.ps1` also checks this itself first and refuses to start when it is run by
SYSTEM or for a profile that is not the profile of the running account. That covers `Update-OpenCodeKey.ps1` and
`Set-OpenCodePrincipal.ps1` too. The full setup also sets the personal id the same way as `Set-OpenCodePrincipal.ps1` (offline `ssh -G`, same limits). If that cannot be done it prints a warning and continues; run `Set-OpenCodePrincipal.ps1` after fixing the SSH config. SSH host keys, private keys and the key file permissions are never changed by the setup.
#### Result of a run

A run counts its targets as succeeded, skipped or failed.

- **Skipped** are hosts the setup does not cover: a Windows SSH host in the full setup (only the key is updated
  there by `Update-OpenCodeKey.ps1`), or a system that is neither Linux nor Windows.
- **Failed** is everything it tried and could not finish, including a host that could not be reached or logged
  in to (a failed login says nothing about the host's system).
- If any target failed, the script ends with an error and the count (`failed on 1 of 3 targets (2 succeeded, 0
  skipped)`). `Update-OpenCodeKey.ps1` therefore exits non-zero. The Scoop installer catches it, prints a
  warning and still finishes the app install.

Each host warning carries one fixed label (for example `authentication failed (public key denied)` or `host not
reachable`) and never the raw output of `ssh`. A host is identified by `uname -s` (accepted only as exactly
`Linux`) and, if that fails without a connection error, by a read-only PowerShell probe. The key is sent to a
Windows host only after that probe identified it as Windows.

### Connecting a coding VM to Desktop (tunnel scripts)

The package ships `Start-OpenCodeWindowsVm.ps1`, `Maintain-OpenCodeWindowsVm.ps1` and their shared helper
`OpenCodeVmCommon.ps1` in the app directory. They replace writing servers into the Desktop database: nothing is
written to `drafts.sqlite`, and the install does not touch SSH or WSL.

```powershell
$source = scoop prefix opencode-cubeone
& "$source\Start-OpenCodeWindowsVm.ps1"                           # numbered menu of your SSH hosts
& "$source\Start-OpenCodeWindowsVm.ps1" -HostName coding-vm-3     # no menu
& "$source\Maintain-OpenCodeWindowsVm.ps1" -HostName coding-vm-3  # keeps the tunnel up, retries every 10 s
```

- The host list is read from `~/.ssh/config` (`Host` aliases without wildcards; `Include` is not followed).
  One alias is used without asking. Linux and Windows hosts are detected with `uname -s`.
- `Start-...` starts the OpenCode service on the VM, opens an SSH port forward, creates the pairing link and
  **copies it to the clipboard**. In Desktop choose *Add server* (not *SSH server*) and paste the link. Keep the
  window open: closing it ends the tunnel and clears the clipboard if it still holds the link.
- The local port is derived from the alias (42000-43999) so several VMs keep distinct addresses. `coding-vm-win-1`
  keeps its earlier port 42894. `-LocalPort` and `-RemotePort` (the port of the OpenCode service on the VM, read
  from the running service by default, since Linux VMs use a port per user) override both. `-CheckOnly` tests the connection without pairing.
- Only one tunnel per alias can run at a time. The file names still say `WindowsVm` for compatibility.
- The Start menu entry **OpenCode VM verbinden** (folder *Scoop Apps*) runs `Start-OpenCodeWindowsVm.ps1`. The
  script prints a short German step-by-step guide and, after the connection ends or fails, waits for Enter so the
  message stays readable. `-NoPause` skips that prompt; `-CheckOnly` never pauses.

### Models and agent roles

The default model and the model of every role is **Auto (ZDR, EU)**: `cubeone-router/cubeone/auto-eu`,
served by the cube one router at `https://router.cubeone.de/v1`. The `orchestrator`, `architect`, `researcher`,
`developer`, `quick` and `reviewer` roles all use its default, without variants or cost tiers; `ask` inherits the
current model. The `cubeone-router` plugin applies the request limits and identity. Set `MODEL_ROUTER_KEY` in the
machine environment and `CUBEONE_PRINCIPAL` for each user, as described above. The router chooses the model; the
roles do not have fixed model prices.

The separate **OpenRouter (ZDR, EU)** provider uses `https://eu.openrouter.ai/api/v1`. It offers only curated
OpenRouter `~...-latest` aliases with strict ZDR, tool-capable EU endpoints. Each has an `only` pin, denied data
collection and disabled fallbacks. The generator skips concrete ids and aliases without an eligible EU endpoint
with a warning; it stops without writing if none remain. The global catalog supplies alias metadata because the
EU catalog does not list those aliases; the EU ZDR endpoint list supplies the pins and native search check.
Offline tests can use `-CatalogFile` and `-ZdrEndpointsFile`; `-EuZdrEndpointsFile` supplies a separate EU list,
or the global fixture is reused if it is omitted.

**Auto (ZDR, SALE)** remains `openrouter-zdr-sale/openrouter/auto` on the global OpenRouter host, with its
balanced, cost and intelligence variants. Its eligible model list comes from the global catalog and ZDR endpoint
list, and `cubeone-sale` narrows it to the discounted models. The `cubeone-auto-pin` plugin still ships in the
package but is not loaded by the managed configuration.

Web search and dictation are separate: native search stays on its pinned Luna model at the `azure/eu` endpoint and
dictation on Voxtral. Neither depends on the model of `researcher`. The Zero Data Retention and EU guarantees above
cover model inference only. The native web search is an OpenRouter server tool (see its documentation) and is
**not** guaranteed to be EU-only or Zero Data Retention. The description "zero-data-retention web search" of the
`researcher` agent therefore does not extend to the search backend.

The memory plugin seed `user\opencode-mem.jsonc` uses the cube one router (`opencodeProvider` and
`opencodeModel`) without a variant. The file is created once and never overwritten, so existing installations
keep their values; users can change these keys by hand. There is no migration.

### Tests

Run all of them before building a package. Both shells must report no failure.
The independent Scoop package contracts and migration documentation are checked without downloads:

```powershell
node --test tests/opencode-packages.test.cjs
```

```powershell
cd scripts\opencode-cubeone\test
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Install-OpenCodeCubeOne.Tests.ps1
pwsh -NoProfile -File .\Install-OpenCodeCubeOne.Tests.ps1
powershell.exe -NoProfile -Command "Import-Module Pester -MinimumVersion 5.2.0; Invoke-Pester -Path .\Install-OpenCodeRemote.Tests.ps1"
pwsh -NoProfile -Command "Import-Module Pester -MinimumVersion 5.2.0; Invoke-Pester -Path .\Install-OpenCodeRemote.Tests.ps1"
```

The generator, the role mapping and the memory seed are tested with Node on synthetic catalogs (no network, no key):

```powershell
node --test scripts\opencode-cubeone\test scripts\opencode-cubeone\plugins\cubeone-sale\test scripts\opencode-cubeone\plugins\cubeone-auto-pin\test scripts\opencode-cubeone\plugins\cubeone-ssh-hosts\test
```

`Install-OpenCodeRemote.Tests.ps1` requires Pester 5.2 or newer on both shells. Remote transfers use a mocked
transport; no SSH connection, WSL, registry key or scheduled task is used.

### Releasing a new package

1. Make and test the change as above.
2. Commit the sources and tests. Pick the next free version (`files/opencode-cubeone-<version>.zip`, higher than
   every published one) and build it from the committed files, not from the working tree. Earlier packages hold
   the files as stored in git (LF), while a Windows checkout has CRLF (`.gitattributes`). Build with PowerShell 7:
   Windows PowerShell 5.1 writes backslashes into the zip entry names.

   ```powershell
   $export = Join-Path $env:TEMP 'bucket-export'
   New-Item -ItemType Directory -Path "$export\files" -Force | Out-Null
   foreach ($file in git ls-files scripts/opencode-cubeone) {
       New-Item -ItemType Directory -Path (Split-Path "$export\$file") -Force | Out-Null
       cmd /c "git show HEAD:$file > `"$export\$file`""
   }
   pwsh -NoProfile -File "$export\scripts\opencode-cubeone\Build-OpenCodeCubeOne.ps1" -Version <version>
   Copy-Item "$export\files\opencode-cubeone-<version>.zip" files\
   ```

   The script refuses an existing zip and prints the SHA-256. The build installs the production dependencies of
   `cubeone-pty` with `npm` (as locked in `package-lock.json`).

   Compare the new zip with the previous one entry by entry: only the intended files may differ. The installer
   compares the managed folder byte by byte (SHA-256), so a file that differs only in its line endings makes
   every installation count as outdated. Some files of earlier packages have CRLF where git stores LF; copy the
   previous bytes of such unchanged files into the export before building.
3. Check the zip: it opens, contains `Install-OpenCodeCubeOne.ps1`, `Install-OpenCodeRemote.ps1`, `Set-OpenCodePrincipal.ps1`, the VM tunnel scripts, `managed`, `user`
   and `plugins`, and holds no `.env`, key or credential.
4. In `bucket/opencode-cubeone.json` update `version`, the ZIP `url` and its SHA-256 `hash` together.
   ZIP 1.1.27 contains 4151 files: 4149 are byte-identical to 1.1.26 and two changed files
   (`plugins/cubeone-vorgaben/disabled-sync.cjs`, `gui-experimental.cjs`) match their committed source.
    Production dependencies were reused without an update.
   Do not release with a placeholder or without testing the strict managed installer. Leave
   `bucket/opencode-desktop.json` unchanged for configuration releases. Desktop updates use its own upstream
   `checkver`/`autoupdate`; configuration releases are independently maintained in `opencode-cubeone`.
5. Commit the zip and the manifest. Push only after review.
