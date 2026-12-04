# OpenCode-Paket: Arbeitsstand vom 5. Dezember 2026

**Arbeit auf Wunsch des Nutzers gestoppt. Dieser Branch ist ein unvollständiger Zwischenstand und kein freigegebenes Scoop-Paket. Nicht installieren oder als Release verwenden.**

## Erledigt

- Die Paketbasis 1.1.28 wurde mit dem vorhandenen Builder und den Installern untersucht. Das ausgelieferte ZIP und der Manifest-Hash stimmten überein.
- In einer isolierten Worktree wurden Builder, Windows-Installer und optionaler Remote-Installer um die vorgesehene Aufnahme von `cubeone-router` ergänzt; bestehendes Auto-Pinning und die übrige Paketbasis sollen erhalten bleiben. Installer-Tests meldeten 64 bestandene Tests, weitere Node-Tests 30. Ein beim Stopp bereits laufender Pakettest bestand anschließend: Er prüfte den Erhalt aller 4.151 Dateien der 1.1.28-Baseline und die Router-Dateien im optionalen Linux-Payload; die ZIP-Erstellung war dabei abgefangen.
- Keine Manifestversion wurde geändert und kein neues ZIP erstellt. Das veröffentlichte Paket und die Installation wurden nicht verändert.

## Offen vor einem Release

1. Den aktuellen Remote-Stand von `master` einbeziehen: Dieser Zwischenstand basiert auf `97dd82f`; inzwischen enthält Remote zusätzlich `1239c18` für OpenCode Desktop 2.4.4. Nicht mit Force-Push überschreiben.
2. Das Router-Plugin und die dazu passende, separat überprüfte OpenCode-Konfiguration integrieren. Die Auto-Implementierung ist noch nicht releasefähig: Ein Live-Stream mit zwei Abschlussereignissen wird vom aktuellen Validator abgelehnt; ein nativer Test beobachtete bei HTTP 308 eine Weiterleitung trotz `redirect: error`. Die Pin-Anzeige ist für später zurückgestellt.
3. Alle Quellen und Paketdateien vollständig mit dem ausgelieferten 1.1.28-ZIP vergleichen; insbesondere Skills, SSH-Hosts, Principal- und VM-Skripte sowie vorhandenes Auto-Pinning erhalten. Der ältere Builder des Anwendungsrepositories ist dafür keine sichere Paketbasis.
4. Paket-, Inhalts-, Upgrade-, Windows- und Remote-Tests mit kontrollierten Testdaten durchführen. Die Standardinstallation darf nicht ungefragt WSL oder SSH ausführen; bestehende Daten und ACLs schützen.
5. Erst nach erfolgreichen Prüfungen eine freie Version vergeben, das ZIP mit dem vorhandenen Bucket-Builder aus einem überprüften Commit bauen, Manifest-URL und SHA-256 aktualisieren und veröffentlichen.
6. Router-Regeln und eine mögliche Benutzerinstallation ohne Administrator getrennt entwickeln und veröffentlichen. Eine bestehende geschützte Systeminstallation lässt sich auf diesem Rechner ohne entsprechende erhöhte Rechte nicht umstellen.

Die ursprüngliche Bucket-Worktree enthält eine bereits vorhandene Nutzeränderung an `scripts/opencode-cubeone/Install-OpenCodeRemote.ps1`. Sie wurde für diesen Zwischenstand nicht übernommen und darf nicht ungeprüft überschrieben oder veröffentlicht werden.
