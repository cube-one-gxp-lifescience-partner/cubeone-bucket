# Plan: Kontextfenster des cube one Routers dynamisch machen

Stand: 07.12.2026. Status: Variante B umgesetzt (Commit 744ea38, Header X-Cubeone-Context-Limit, pro Modell-ID in plugins\cubeone-router\server.js). Schritt 5 (manueller Neustart-Check im Modellauswahl-Dialog und DCP-Log) offen, beim Nutzer.

## Ausgangslage

- Modell `cubeone/auto-eu` (Provider `cubeone-router`, `managed\opencode.jsonc` ~Zeile 968) deklarierte bisher `limit.context: 32768`. Seit 07.12.2026 steht dort `200000` (Nutzervorgabe, Fallback-Wert), `limit.output: 4096` unverändert. Das Risiko aus Schritt 4 gilt weiterhin.
- Der Router wählt intern das Upstream-Modell. Die Modell-ID bleibt dabei gleich, das Fenster kann also je Anfrage oder je Session anders sein.
- OpenCode liest `limit.context` aus der Modelldefinition. Das DCP-Plugin (`@tarquinen/opencode-dcp@3.2.0`) löst `modelMaxLimits` und `modelMinLimits` pro `provider/model` auf, Prozentwerte beziehen sich auf dasselbe statische Limit. DCP kann daher nicht pro Antwort reagieren.
- Vorbild im Repo: `Update-OpenCodeModels.ps1` Zeilen 390–392 und 436. Dort wird das Limit des OpenRouter-Auto-Modells als **Minimum** über alle erlaubten Modelle gesetzt (`minContext`, `minOutput`). Das ist die konservative Regel.
- Der Router-Quellcode liegt nicht im Repo. Im Repo liegt nur der Client-Teil `plugins\cubeone-router` (`router.js`, `server.js`). `router.js` kennt das Routing-Ziel nicht, `validateChunk` erlaubt aber ein `model`- und `provider`-Feld in jedem Chunk. `getPin` liest `{ pin: { model, tag } }` vom Pin-Endpunkt.

## Ziel

Das Kontextlimit, das OpenCode und DCP für `cubeone/auto-eu` verwenden, entspricht dem Fenster des Modells, das der Router tatsächlich nutzt. Mindestens darf es nie größer sein als das kleinste Fenster der Modelle, die der Router für `auto-eu` zulässt.

## Entscheidung vorab (vom Nutzer zu bestätigen)

Zwei Varianten. Der Plan baut zuerst Variante A, weil sie ohne Laufzeitänderung auskommt. Variante B folgt nur, wenn Schritt 0 bestätigt, dass OpenCode Limits zur Laufzeit akzeptiert.

- **A – Mindestfenster (Standard):** Der Router legt eine feste Kandidatenliste für `auto-eu` fest, und jedes Kandidatenmodell hat ein bekanntes Fenster. Das Limit in `managed\opencode.jsonc` = Minimum über die Kandidaten. Dieselbe Regel wie in `Update-OpenCodeModels.ps1`.
- **B – Dynamisch:** Der Router meldet das Fenster des gepinnten Modells, das Client-Plugin setzt es zur Laufzeit. Nur wenn OpenCode das erlaubt.

## Schritt 0 – Machbarkeit prüfen (kein Code)

1. In der installierten OpenCode-Version (Plugin-API, `ctx.provider.transform`, `editor.update`) prüfen, ob `limit.context` eines Modells nach dem Setup geändert werden kann und ob das pro Session oder pro Anfrage wirkt.
2. Prüfen, wie OpenCode `limit.context` nutzt: Auto-Compaction, Overflow-Erkennung, Anzeige.
3. Beim Router-Team klären: Welche Upstream-Modelle hinter `auto-eu` stehen, und welches Kontextfenster jedes hat. Gibt es ein Feld, das das Fenster des gepinnten Modells liefert (Header, Pin-Antwort, Chunk)?
4. Ergebnis als kurze Notiz in diesem Dokument festhalten und die Entscheidung A/B bestätigen lassen.

Abbruch: Wenn Schritt 0 zeigt, dass die Limits zur Laufzeit nicht änderbar sind, bleibt nur Variante A.

## Schritt 1 – Router: Kandidatenliste und Fensterwerte (Variante A)

Verantwortlich: Router-Team (Router liegt außerhalb dieses Repos).

- Kandidatenliste für `cubeone/auto-eu` festlegen. Nur Modelle mit EU-Endpunkt, ZDR und Bild/PDF-Eingabe, analog zum Filter in `Update-OpenCodeModels.ps1`.
- Je Kandidat das Kontextfenster und das Ausgabelimit dokumentieren.
- Der Router gibt sie als Liste aus, zum Beispiel über eine Route `GET /v1/models` oder eine feste Datei im Repo. Format: `{ id, context, output }` je Kandidat.
- Der Router darf keine Modelle außerhalb dieser Liste routen.

## Schritt 2 – Repo: Limit ableiten (Variante A)

Verantwortlich: Client-Seite (Repo `opencode-cubeone`).

- Ein Skript (PowerShell, analog zu `Update-OpenCodeModels.ps1`) liest die Kandidatenliste aus Schritt 1 und setzt `limit.context = Minimum` und `limit.output = Minimum` für `cubeone/auto-eu` in `managed\opencode.jsonc`.
- Der Modellname bleibt `Auto (ZDR, Europe)`. Der Wert wird nur geschrieben, wenn sich die Liste ändert.
- Danach `managed\opencode.jsonc` lokal prüfen (JSON gültig, `cubeone/auto-eu` vorhanden).
- Die Änderung an `managed\opencode.jsonc` nur nach Freigabe durch den Nutzer.

## Schritt 3 – DCP-Schwellen anpassen

- Die globalen Werte in `C:\Users\SWE\.config\opencode\dcp.jsonc` (`maxContextLimit` 40000, `minContextLimit` 20000) liegen über dem heutigen Fenster 32768 und wirken für `cubeone-router/cubeone/auto-eu` nicht. Das ist bereits durch `modelMaxLimits` und `modelMinLimits` mit 70 % und 40 % abgedeckt.
- Nach Schritt 2 sind die Prozentwerte automatisch richtig, weil sie auf dem neuen Limit beruhen. Keine weitere Änderung nötig.
- Schlüsselformat `cubeone-router/cubeone/auto-eu` ist noch nicht live geprüft. Schritt 5 prüft das.

## Schritt 4 – Nur Variante B: Laufzeit-Limit

Kurzvermerk: umgesetzt in router.js (parseContextLimit, CONTEXT_LIMIT_DEFAULT 200000) und server.js (applyContextLimit im http.response-Hook); Tests in plugins\cubeone-router\test\context-limit.test.js.

Nur ausführen, wenn Schritt 0 es erlaubt.

- Der Router liefert das Fenster des gepinnten Modells, etwa im Header `x-cubeone-context-limit` oder in der Pin-Antwort.
- Das Plugin `plugins\cubeone-router` (`server.js`, `router.js`) liest den Wert und setzt das Limit für die Session. Die Stelle wird in Schritt 0 festgelegt.
- Fehlt der Wert, gilt als Fallback das Default-Kontextfenster **200000** (Vorgabe des Nutzers, 07.12.2026).
  - Risiko: Liegt das echte Fenster des Upstream-Modells darunter, greift DCP und die Komprimierung zu spät, und die Anfrage kann am Kontextlimit scheitern. Diesen Fallback nur mit bestätigtem Risiko übernehmen.
  - Die Fallback-Konstante liegt an einer Stelle (Plugin-Konfiguration), damit sie ohne Umbau änderbar bleibt.
- Ein Wert größer als 200000 wird auf 200000 begrenzt, ungültige Werte (nicht-numerisch, negativ) fallen auf den Fallback zurück.
- Tests in `plugins\cubeone-router\test\` ergänzen: Header fehlt, Wert ist größer als das Minimum, Wert ist gültig.

## Schritt 5 – Prüfung

- `plugins\cubeone-router` Tests laufen lassen (vorhandene Test-Suite in `test\`).
- `Update-OpenCodeModels.ps1` mit Dry-Run oder ohne Schreibzugriff gegenprüfen, falls verfügbar.
- Mit einem OpenCode-Neustart prüfen, dass im Modellauswahl-Dialog für `Auto (ZDR, Europe)` das neue Limit steht und DCP beim Schwellwert komprimiert. DCP-Log auf den Schlüssel `cubeone-router/cubeone/auto-eu` prüfen.
- Ohne Fehler im Router-Log bei langen Sessions.

## Verbote und Vorgaben

- Keine Geheimnisse (Router-Schlüssel `MODEL_ROUTER_KEY`) in Dateien, Logs oder Beispielkonfigurationen.
- Serverseitig prüfen, was der Router liefert. Ein Fensterwert aus dem Client wird nie ungeprüft übernommen.
- Konfigurationsänderungen in `managed\` nur nach Freigabe.
- Keine Änderung am Modell-Routing auf andere Provider.

## Offene Fragen

1. Variante A oder B? (Standard: A, B nur nach Schritt 0.)
2. Welche Upstream-Modelle und Fenster hat der Router heute hinter `auto-eu`?
3. Wer betreut den Router-Quellcode, und wo liegt er?

- Offene Fragen 1–2 als beantwortet markieren (Variante B; Upstream-Fenster kommen per Header vom Router), Frage 3 bleibt offen.

