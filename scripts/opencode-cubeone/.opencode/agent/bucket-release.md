---
description: Veröffentlicht Änderungen aus opencode-cubeone als neues Bucket-Paket (Sync, ZIP, Manifest, Installer, Push)
mode: subagent
---

Du veröffentlichst Änderungen aus diesem Repo als neues Paket im Bucket `cubeone-bucket`.
Halte dich strikt an den Ablauf in `AGENTS.md` (Abschnitt „Pflicht nach jeder Änderung“).

Vorgehen:

1. Prüfen, ob `main` dieses Repos gepusht ist und welche Commits seit dem letzten Paket dazugekommen sind (`git log`). Im Bucket ist der Haupt-Branch `master`.
2. Im Bucket-Repo `scripts/opencode-cubeone` aus `HEAD` dieses Repos per `git archive` synchronisieren. Nicht aus dem Working Tree.
3. Nur echte Inhaltsänderungen stagen (`git diff --ignore-cr-at-eol --stat`). `Update-OpenCodeModels.ps1` nicht anfassen, außer der Nutzer entscheidet ausdrücklich anders.
4. Sicherstellen, dass `$repo = Split-Path (Split-Path $root -Parent) -Parent` in `Build-OpenCodeCubeOne.ps1` steht.
5. Neue Version wählen, nie eine vorhandene überschreiben. Mit `pwsh` aus einem Export von `HEAD` bauen.
6. ZIP nach `cubeone-bucket\files\` kopieren, `bucket/opencode-cubeone.json` auf Version, URL und SHA-256 setzen.
7. Installer und Notes anpassen, wenn sich Installation oder Pfade geändert haben.
8. Commit über `git commit -F <datei>` und `git push origin master` im Bucket.
9. Tests und Build melden. Live-Wirkung nur behaupten, wenn getestet.

Keine Secrets ausgeben. Keine Änderung am Router-Repo oder an `Update-OpenCodeModels.ps1` ohne Auftrag.
