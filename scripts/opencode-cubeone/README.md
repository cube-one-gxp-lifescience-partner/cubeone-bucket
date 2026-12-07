# OpenCode

Plugins, Installationsskripte und die verwaltete Konfiguration für OpenCode Desktop bei cube one.

Das Projekticon ist Phosphor `terminal-window` im cube-one-Verlauf (`assets/icon.svg`, `assets/icon.png`).

Schlüssel liegen nicht in diesem Repository. Sie stehen auf dem Windows-Rechner in `HKLM\SOFTWARE\cubeone\OpenCode`:

| Wert | Verwendung |
| --- | --- |
| `OpenRouterApiKey` | Modelle, Suche und alles außer Diktat |
| `OpenRouterVoiceApiKey` | nur Diktat |

Beide Werte sind eine Zeile. Die Skripte lesen sie und geben sie nicht aus.

## Inhalt

- `plugins/cubeone-stt` — Diktat, Websuche, Weiter-Button nach Abbruch, Registry-Schlüssel bei jedem Start und jedem Turn
- `plugins/cubeone-pty` — Terminal für SSH- und WSL-Sitzungen
- `plugins/cubeone-vorgaben` — Pfadregeln nur für passende Dateien
- `plugins/cubeone-mcp` — Prüfung der MCP-Server beim Start
- `plugins/cubeone-cursor-skills` — `.cursor/rules` des aktuellen Projekts als Skills nur für diese Sitzung
- `plugins/cubeone-redmine` — Redmine über OAuth mit PKCE
- `plugins/cubeone-sale` — Auto-Router für OpenRouter SALE
- `plugins/cubeone-auto-pin` — EU/ZDR-Inferenzfilter am HTTP-Request und Modell-Pin pro Sitzung für Auto
- `agents/` — Agentenprofile
- `managed/` — Modelle, Pflichtregeln und Pfadregeln
- `user/` — MCP-Server und optionale Regeln, die der Benutzer behält
- `Install-OpenCodeCubeOne.ps1` — Windows-Rechner
- `Install-OpenCodeRemote.ps1` — WSL und SSH-Hosts
- `Update-OpenCodeKey.ps1` — nur den OpenRouter-Schlüssel auf die SSH-Hosts
- `Update-OpenCodeModels.ps1` — schreibt `managed/opencode.jsonc` neu
- `Build-OpenCodeCubeOne.ps1` — packt das Archiv, das das Scoop-Paket ausliefert

## Scoop-Paket

Desktop und Konfiguration sind getrennte Scoop-Pakete aus dem Bucket `cubeone`:

- `opencode-desktop` installiert die Anwendung von opencode.ai.
- `opencode-cubeone` installiert die unabhängig versionierte Konfiguration und hängt von `opencode-desktop` ab.
- Bucket: https://github.com/cube-one-gxp-lifescience-partner/cubeone-bucket
- Konfigurationsmanifest: https://github.com/cube-one-gxp-lifescience-partner/cubeone-bucket/blob/master/bucket/opencode-cubeone.json

```pwsh
scoop bucket add cubeone https://github.com/cube-one-gxp-lifescience-partner/cubeone-bucket
scoop install cubeone/opencode-cubeone
```

Die Konfigurationsversion **1.1.38** kommt aus `files/opencode-cubeone-1.1.38.zip`. Der Bucket enthält das unveränderliche Archiv und seinen SHA-256 im Konfigurationsmanifest. Ein Desktop-Update allein aktualisiert diese Dateien nicht.

Ein späteres Konfigurationsupdate:

```pwsh
scoop update opencode-cubeone
```

Das Aktualisieren der geschützten Konfiguration unter `C:\ProgramData\opencode` benötigt Administratorrechte. Der Installer muss die verwalteten Dateien erfolgreich aktualisieren; persönliche Dateien unter `~\.config\opencode` bleiben erhalten. Das aktuelle Konfigurationspaket löscht die verwaltete Konfiguration auch bei der Deinstallation nicht. Für eine alte kombinierte Installation zuerst die Migrationsanleitung im Bucket lesen.

### Auto: globaler Router, ausschließlich EU-Inferenz

`openrouter-zdr/openrouter/auto` bleibt der originale OpenRouter-Auto-Router auf `https://openrouter.ai/api/v1`. Seine globale Anfrageverarbeitung und Modellauswahl sind ausdrücklich **keine durchgängige EU-Datenresidenz**. Der API-Schlüssel muss den globalen Host erlauben; mit einer reinen EU-Hostsperre ist dieser Router nicht verfügbar.

Der Plugin-Request-Filter erzwingt vor dem Versand regionale EU-Inferenz-Endpunkte, `zdr: true`, `data_collection: deny` und `allow_fallbacks: false`. Auch die erste Auto-Anfrage muss diese Einschränkungen tragen. Ein allgemeines `azure` oder ein US-Endpunkt ist nicht zulässig. Ist kein zulässiger Endpunkt verfügbar, soll die Anfrage fehlschlagen, nicht in die USA ausweichen. Das anschließend gewählte Modell wird für Folgeanfragen und Kompaktierung derselben Sitzung festgehalten.

Die Request- und Hook-Tests prüfen den tatsächlich erzeugten Request. Zusätzlich wurde am 03.12.2026 eine kleine echte Auto-Anfrage mit diesen Einschränkungen ausgeführt: GPT-6.1 Terra, Azure, sechs Ausgabetokens, Kosten 0,000048 USD. API und Account-Logs bestätigen Azure, liefern für diese Generation aber **keinen regionalen Deployment-Nachweis**. `data_region: global` beschreibt OpenRouters Anfrageverarbeitung, nicht den Standort der Azure-Inferenz. Ein EU-Label im Account ist daher nicht verifiziert; die regionale Einschränkung wird im Request erzwungen, nicht aus der Antwort bewiesen. Keine zusätzliche Trace-/I/O-Weiterleitung wurde aktiviert.

Nach dem Paketupdate `/reload` verwenden. Bereits gesendete Anfragen ändern sich dadurch nicht.

### Was die Installation auf Windows ablegt

`Install-OpenCodeCubeOne.ps1` schreibt zwei Ebenen.

Die verwaltete Ebene liegt in `C:\ProgramData\opencode`: `opencode.jsonc`, Pflichtregeln, Pfadregeln und die Plugins. OpenCode liest dieses Verzeichnis vor der Benutzer- und der Projektkonfiguration. Danach dürfen nur SYSTEM und Administratoren schreiben. Ein normaler Benutzer kann das Verzeichnis einmal anlegen, danach nicht mehr ändern.

Die Benutzerebene liegt in `~\.config\opencode`. Fehlende MCP-Server und fehlende optionale Regeln werden ergänzt. Vorhandene Dateien bleiben. Eine schon vorhandene `opencode.jsonc` wird nicht ersetzt.

Anschließend ruft derselbe Lauf `Install-OpenCodeRemote.ps1` auf. Damit geht die Konfiguration auch auf lokale WSL-Distributionen und auf jeden Linux-Host aus `~\.ssh\config`, sobald diese Hosts erreichbar sind.

Vor dem ersten Start müssen die beiden Registry-Werte stehen. Zusätzlich setzt die Umgebung `OPENCODE_DISABLE_FREE_MODELS=1`. Danach OpenCode neu starten. Ein schon laufender Prozess behält die Umgebung, mit der er gestartet wurde.

## Auf VMs ausrollen

OpenCode Desktop startet für WSL und für jeden SSH-Host einen eigenen Server. Der Linux-Server liest `/etc/opencode`, nicht `C:\ProgramData\opencode`. Deshalb reicht die Windows-Installation allein nicht.

### Voraussetzungen

1. `OpenRouterApiKey` steht in `HKLM\SOFTWARE\cubeone\OpenCode` auf dem Rechner, von dem ausgerollt wird.
2. `~\.ssh\config` enthält die Hosts. Das Scoop-Paket `coding-vms-ssh` legt die cube-one-Coding-VMs dorthin: https://github.com/cube-one-gxp-lifescience-partner/cubeone-bucket/blob/master/bucket/coding-vms-ssh.json
3. `ssh <alias>` erreicht den Host auf dem Port aus der SSH-Konfiguration. Ohne erreichbaren SSH-Dienst bleibt der Host unverändert.
4. Auf Linux darf der Benutzer `sudo -n` ohne Passwort. Damit landet die Konfiguration in `/etc/opencode` und das CLI in `/usr/local/bin`.
5. OpenCode auf dem Windows-Rechner ist zu. Ein laufender Prozess hält Dateien offen, dann bricht das Kopieren ab und ändert nichts.

Host-Zeilen mit `*`, `?` oder `!` werden übersprungen. Jeder andere Name in `~\.ssh\config` ist ein Ziel.

### Gesamte Konfiguration

Im Stamm dieses Repositorys:

```pwsh
powershell -NoProfile -ExecutionPolicy Bypass -File .\Install-OpenCodeRemote.ps1
```

Der Lauf macht für jede lokale WSL-Distribution außer `docker-desktop` und `docker-desktop-data`, und danach für jeden erreichbaren Linux-Host:

1. Modelle, Regeln, Pfadregeln und Plugins nach `/etc/opencode`.
2. `~/.config/opencode/openrouter.key` mit Modus `0600`. Die verwaltete Konfiguration verweist auf diese Datei. Der Schlüssel steht nicht in der JSON-Datei und nicht in der Ausgabe.
3. Das OpenCode-CLI, falls es noch fehlt, und ein Wrapper unter `/usr/local/bin/opencode`.
4. `AcceptEnv CUBEONE_PRINCIPAL`, damit jede Person auf dem gemeinsamen Linux-Benutzer eigene MCP-Anmeldungen behält.

Die Windows-SSH-Liste im Desktop wird dabei um die Hosts ergänzt. Ein einzelner Host, ohne WSL und ohne diese Liste:

```pwsh
powershell -NoProfile -ExecutionPolicy Bypass -File .\Install-OpenCodeRemote.ps1 -OnlyHost coding-vm-1
```

Weitere Schalter: `-SkipWsl`, `-SkipSsh`, `-DesktopOnly`. `-DesktopOnly` trägt nur die SSH-Hosts in OpenCode ein und verbindet sich nicht.

Nicht erreichbare Hosts erzeugen eine Warnung. Die übrigen Hosts laufen weiter.

### Nur den Schlüssel tauschen

Wenn sich `OpenRouterApiKey` in der Registry ändert und Plugins sowie Modelle bleiben sollen:

```pwsh
powershell -NoProfile -ExecutionPolicy Bypass -File .\Update-OpenCodeKey.ps1
```

Das Skript liest den Wert lokal aus der Registry und verbindet sich mit jedem Host aus `~\.ssh\config`.

- Linux: `~/.config/opencode/openrouter.key`, Modus `0600`. Eine bereits vorhandene Kopie unter `~/.local/config/opencode-people` wird mitgeschrieben. Die Ausgabe nennt nur die Bytezahl und ob die Konfiguration die Datei schon referenziert.
- Windows: die Benutzervariable `OPENROUTER_API_KEY`. Darf das Konto in `HKLM` schreiben, wird `OpenRouterApiKey` dort ebenfalls gesetzt.

Ein Host:

```pwsh
powershell -NoProfile -ExecutionPolicy Bypass -File .\Update-OpenCodeKey.ps1 -OnlyHost coding-vm-1
```

WSL ist in diesem Lauf nicht enthalten. Dafür `Install-OpenCodeRemote.ps1 -KeyOnly` ohne `-SkipWsl`.

Danach OpenCode neu starten. Server, die den Schlüssel schon beim Start gelesen haben, behalten ihn bis zum nächsten Prozessstart.

## Neues Scoop-Archiv

Quellen von `plugins/cubeone-stt` zuerst bauen, wenn sie sich geändert haben:

```pwsh
npm ci
npm run build
```

im Verzeichnis `plugins/cubeone-stt`. Danach im Stamm:

```pwsh
powershell -NoProfile -ExecutionPolicy Bypass -File .\Build-OpenCodeCubeOne.ps1 -Version 1.2.0
```

Das Zip liegt unter `files/` und wird nicht eingecheckt. Eine schon vorhandene Versionsnummer wird abgelehnt. Hash aus der Ausgabe in `bucket/opencode-desktop.json` im Bucket eintragen, das Zip nach `files/` des Buckets legen und beides veröffentlichen. Erst dann installiert `scoop update opencode-desktop` diese Fassung.
