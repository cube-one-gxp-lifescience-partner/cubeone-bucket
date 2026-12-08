# AGENTS.md – opencode-cubeone

Projektregeln für Agenten in diesem Repo. Die Sprache der Antwort folgt dem Nutzer.

## Was dieses Repo ist

- Quelle der cube-one-OpenCode-Konfiguration: Router-Plugin, Plugins, Regeln, Agenten, Managed-Konfiguration und Installer.
- Das veröffentlichte Paket entsteht NICHT hier, sondern im Bucket-Repo `cubeone-bucket` (Ordner `scripts/opencode-cubeone`, ZIP in `files/`, Manifest in `bucket/opencode-cubeone.json`).
- Dieses Repo ist die Quelle. Das Bucket bekommt nur den committeten Stand aus `HEAD`.
- Haupt-Branch dieses Repos ist `main`. Im Bucket-Repo `cubeone-bucket` ist der Haupt-Branch `master`. Nicht verwechseln.

## Pflicht nach jeder Änderung, die gepusht wird

Wenn hier etwas Neues in `main` gepusht wird, MUSS der Bucket nachgezogen werden. Ablauf, in dieser Reihenfolge:

1. **Sync:** Den committeten Stand von `HEAD` dieses Repos per `git archive HEAD` nach `scripts/opencode-cubeone` im Bucket kopieren. Nicht aus dem Working Tree.
2. **Prüfen:** `git -C cubeone-bucket status` und `git diff --ignore-cr-at-eol --stat -- scripts/opencode-cubeone`. Nur echte Inhaltsänderungen stagen. Zeilenenden-Artefakte (CRLF/LF) nicht committen.
3. **Ausnahme `Update-OpenCodeModels.ps1`:** Diese Datei wird nicht geändert. Sie bleibt beim bisherigen Stand, bis der Nutzer ausdrücklich entscheidet.
4. **Build-Skript prüfen:** In `Build-OpenCodeCubeOne.ps1` muss `$repo = Split-Path (Split-Path $root -Parent) -Parent` stehen. Ein `$repo = $root` landet sonst im falschen Ordner.
5. **Version:** Neue Version vergeben (z. B. 1.1.52). Veröffentlichte Pakete sind unveränderlich, nie eine vorhandene Version überschreiben. Jede Änderung an Skripten, Regeln, Plugins oder Konfiguration braucht eine neue Version.
6. **Bauen:** Export aus `HEAD` des Buckets per `git archive HEAD scripts/opencode-cubeone` in ein Temp-Verzeichnis, dann
   `pwsh -NoProfile -File <export>\scripts\opencode-cubeone\Build-OpenCodeCubeOne.ps1 -Version <X>`.
   Build nur mit PowerShell 7 (`pwsh`). Das Skript bricht ab, wenn die ZIP schon existiert.
7. **ZIP kopieren:** Die erzeugte ZIP nach `cubeone-bucket\files\opencode-cubeone-<X>.zip` kopieren.
8. **Manifest:** `bucket/opencode-cubeone.json` auf `version`, `url` (neue ZIP) und `hash` (SHA-256 der ZIP) setzen. Hash aus `Get-FileHash -Algorithm SHA256`.
9. **Installer:** Wenn sich Installation, Pfade, Shortcuts oder Abhängigkeiten geändert haben, Installer-Skript (`Install-OpenCodeCubeOne.ps1`, Manifest-`installer`-Block, Notes) anpassen und im selben Paket mitliefern.
10. **Commit und Push im Bucket:** ZIP und Manifest (und Skriptänderungen) committen, Nachricht über Datei: `git commit -F <datei>`, dann `git push origin master`.
11. **Live-Prüfung melden:** Nach dem Push nicht behaupten, dass es läuft, bevor es getestet wurde.

## Regeln für Shell und Git

- Shell ist PowerShell 5 bzw. cmd. `&&` in cmd vermeiden. Befehle mit `$`, Umlauten oder Sonderzeichen über eine Skriptdatei ausführen.
- Commit-Nachrichten immer über Datei und `git commit -F <datei>`, nicht inline.
- Keine Geheimnisse in Git, Logs, Beispielen oder Fehlermeldungen. Keys nie ausgeben, nie neu ausstellen. Registry `HKLM\SOFTWARE\cubeone\OpenCode` nur auf Existenz prüfen, Werte nicht ausgeben.
- `.env` wird nicht geprüft.

## Tests

- Node: `node --test test/` im jeweiligen Plugin-Ordner (z. B. `plugins/cubeone-router`). Zuletzt 63 Tests grün.
- PowerShell: Pester 5 (`test\Install-OpenCodeRemote.Tests.ps1`, `test\RouterPackage.Tests.ps1`). Auf dem Rechner ist aktuell nur Pester 3.4.0; vor dem Lauf auf Pester 5 umstellen (möglichst per scoop).

## Installer-Aufruf (Nutzer)

```
. "C:\Users\MarvinFenßel\scoop\apps\opencode-cubeone\<Version>\Install-OpenCodeRemote.ps1" -Path "C:\Users\MarvinFenßel\scoop\apps\opencode-cubeone\<Version>\"
```

`-Path` ist Alias für `-SourceDir`.

## Konkrete Werte

- Kontextlimit: Router übernimmt `X-Cubeone-Context-Limit` zur Laufzeit. Kein Deckel mehr in `parseContextLimit`. Fehlende oder ungültige Werte fallen auf `CONTEXT_LIMIT_DEFAULT` (200000) zurück.
- `managed/opencode.jsonc`: `limit.context` für `cubeone/auto-eu` ist 1000000.
- Routing: `orchestrator` und `build` dürfen `developer`, `quick`, `reviewer` zusätzlich zu `explore`, `architect`, `researcher`. `plan` darf nur nicht-editierende Subagents (`explore`, `architect`, `researcher`) starten. `ask` bleibt gesperrt.
- Die Datei `/etc/opencode/opencode.jsonc` (Linux-VM) hat noch `limit.context: 128000`. Nicht automatisch ändern, nur melden.
