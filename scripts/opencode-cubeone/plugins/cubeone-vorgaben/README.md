# cubeone-vorgaben

Das OpenCode-Plugin stellt Vorgaben im Modellkontext bereit und ergänzt passende Vorgaben bei
Dateizugriffen. Im Router-Modus kommen die Vorgaben vom cube one Router; der lokale Legacy-Modus
bleibt nutzbar. Das Plugin muss in OpenCode geladen und konfiguriert sein.

**Stand:** Die Umsetzung wird geprüft und ist noch nicht für den produktiven Einsatz freigegeben.
Die folgenden Angaben beschreiben den implementierten Ablauf und die bekannten Grenzen.

## Konfiguration und Identität

In den Optionen des Plugins aktiviert `router` den Router-Modus, beispielsweise:

```json
{
  "router": {
    "baseURL": "https://router.cubeone.de"
  }
}
```

`router.baseURL` muss exakt dieser URL entsprechen. Alternativ aktiviert `router: true` dieselbe
Basisadresse. Ist `router` nicht gesetzt oder `false`, verwendet das Plugin den Legacy-Modus.
Eine ungültige Router-Konfiguration führt nicht zum Rückfall auf lokale Vorgaben.

Der OpenCode-Serverprozess benötigt den vorhandenen `MODEL_ROUTER_KEY` in seiner Umgebung und die
bestehende Identität `CUBEONE_PRINCIPAL`. Der Principal wird zuerst aus der Prozessumgebung gelesen;
falls dort nicht gesetzt, versucht das Plugin ihn aus `~/.ssh/config` zu lesen. Dieser Fallback
unterstützt nur einen eingeschränkten SSH-Konfigurationsausschnitt mit genau einer wörtlichen
`SetEnv CUBEONE_PRINCIPAL=…`-Angabe; `Include` und `Match` werden nicht unterstützt. Ein gesetzter,
ungültiger Principal löst keinen Fallback aus. Zugangsdaten und Principal gehören nicht in diese
Dokumentation oder Beispielkonfiguration.

## Abruf, Cache und Ausfälle

Jede Plugin-Instanz stößt bei gültiger Identität beim Start asynchron einen Abruf an: zuerst
`GET /v1/rules`, anschließend für jeden Eintrag `GET /v1/rules/<name>.md`. Die Anfragen verwenden
den Router-Schlüssel und den Principal. Liste und Einzelregeln werden geprüft; ein unvollständiger
oder ungültiger Satz wird nicht als vollständiger neuer Satz übernommen. Auch mit vorhandenem Cache
wird beim Start ein Abruf versucht. Danach werden Versuche je Instanz frühestens stündlich wiederholt;
der Start und die Wiederholung warten nicht auf eine Benutzeraktion.

HTTP 401, andere HTTP- oder Netzwerkfehler, Zeitüberschreitungen und ungültige Antworten gelten als
fehlgeschlagener Abruf. Der Fehlertext ist allgemein gehalten; die Funktion meldet nicht gesondert,
ob ein 401 oder ein anderer Fehler vorlag. Ohne verwendbaren vollständigen Regelsatz melden die
registrierten Modell- und Tool-Hooks die Vorgaben als nicht verfügbar; das gilt auch während des
ersten asynchronen Ladens. Es erfolgt kein Rückfall auf Legacy-Dateien.

Der Cache soll bei unveränderter Identität einen zuletzt geprüften vollständigen Satz offline mit
Warnung weiterverwenden; er hat keine zeitliche Ablaufgrenze. Damit können Vorgaben veraltet sein,
auch wenn der Router inzwischen 401 liefert. Der Cache ist an Schlüssel und Principal gebunden und
wird vor Verwendung erneut auf die aktuelle Identität geprüft. Fehlt sie oder ändert sie sich, wird
der bisherige Instanzzustand verworfen; für die neue Kombination wird eine neue Quelle aufgebaut.
Ein zwischen Prüfung und Verwendung eintretender Wechsel lässt sich nicht vollständig ausschließen.
Der vollständige Cache-Snapshot wird authentifiziert, aber nicht verschlüsselt; das verhindert weder
Löschen noch Zurücksetzen auf einen älteren Stand. Ältere Cacheformate bleiben unverändert und werden
nicht übernommen; ein Offline-Fallback ist erst nach einem erfolgreichen Abruf im neuen Format möglich.
Konkurrierende Instanzen können ihre Snapshots überschreiben: Ein langsamerer Abruf kann einen neueren
Stand verdrängen. Ohne Router-Revision oder gemeinsame Koordination ist globale Aktualität nicht
nachweisbar. Ein nach Zeitüberschreitung noch laufender Speichervorgang kann später abgeschlossen
werden. Atomare Einzeloperationen wurden für das untersuchte SQLite-Backend belegt, nicht für beliebige
Speicherimplementierungen. Ein dauerhaft hängender Lade- oder Speichervorgang kann weitere Abrufe in
dieser Plugin-Instanz blockieren; ein Zeitlimit beweist nicht, dass die I/O beendet wurde. Die
Abrufbegrenzung wird nicht zwischen getrennten Prozessen koordiniert. Große gültige Regelmengen können
erheblichen Arbeitsspeicher benötigen.

## Pflicht, Auswahl und Dateitools

Der Router kennzeichnet Regeln als verpflichtend oder optional. Verpflichtende Regeln lassen sich
in der Richtlinien-Auswahl nicht abschalten. Optionale Regeln sind zunächst aktiv und können dort
an- und ausgeschaltet werden. Die Auswahl wird im OpenCode-Pluginspeicher für die Kombination aus
Router-Schlüssel und Principal gespeichert; ein anderer Schlüssel oder Principal hat eine eigene
Auswahl. Eine automatische Übernahme bisheriger lokaler Auswahlen ist nicht vorgesehen.

Regeln ohne Pfad- oder Inhaltsbedingung werden im Modellkontext bereitgestellt. Bedingte Regeln
werden anhand der betroffenen Pfade oder des Inhalts zugeordnet. Beim Lesen werden Treffer dem
Tool-Ergebnis hinzugefügt; vor einem Schreibzugriff kann das Gate den Schritt zunächst mit dem
Regeltext ablehnen, damit er anschließend wiederholt werden kann. `gate: false` aus dem Legacy-Modus
schaltet dieses Router-Gate nicht ab. Das Gate prüft nur die unterstützten Dateitools (`read`,
`edit`, `write`, `apply_patch`, `multiedit`, `patch`); Shell- und MCP-Operationen können es umgehen.
Das Gate vor der Ausführung betrifft dabei schreibende Dateitools; `read` wird nach der Ausführung
ausgewertet. Es erzwingt nicht, dass das Modell die Vorgaben tatsächlich einhält. Bei einem Lade- oder
Setupfehler des Plugins ist nicht garantiert, dass OpenCode insgesamt fail-closed bleibt.

## Legacy-Modus und Umstellung

Im Router-Modus lädt das Plugin seine bisherigen lokalen Vorgabenquellen und die alte Datei mit
deaktivierten Regeln nicht; es löscht diese Dateien aber auch nicht. Regeln oder Einstellungen werden
nicht automatisch migriert. Für eine Umstellung müssen Router-Regeln und optionale Auswahlen separat
geprüft und eingerichtet werden. Bereits im Gesprächsverlauf enthaltene alte Regeltexte lassen sich
nicht zuverlässig von anderen Inhalten unterscheiden oder rückwirkend entfernen. Deshalb nach dem
Wechsel der Regelquelle eine neue Session beginnen. Unabhängig vom Plugin konfigurierte
OpenCode-Instructions müssen bei der Umstellung ebenfalls geprüft werden; der Router-Modus entfernt
sie nicht selbst.

Ohne Router-Modus bleiben die lokalen Optionen `dirs`, `rulesOptional`, `disabledFile` und `gate`
verwendbar. Bei bedingten Regeln hat der erste Ordner in `dirs` Vorrang und gilt als verpflichtend;
optionale lokale Regeln können über die bisherige Auswahl deaktiviert werden. Ist die lokale GUI
im Legacy-Modus, sind Aktionen für Remote-Sessions vorsichtshalber gesperrt, weil deren Regelmodus
nicht sicher erkannt wird. Die Router-GUI verwendet den RPC des jeweiligen Zielservers; bietet der
Zielserver ihn nicht an, zeigt sie einen Fehler statt auf lokale Dateien zurückzufallen.

## Tests und offene Prüfung

Im Plugin-Verzeichnis `npm test` ausführen. Die automatisierten Tests ersetzen unter anderem Router,
Identität und Speicher durch Testgrenzen; sie belegen für sich genommen keine vollständige
OpenCode-GUI- und Serverintegration. Abruf, 401, Offline-Wiederherstellung, Identitätswechsel,
Auswahl und konkurrierende Instanzen sind in der Zielumgebung gesondert zu prüfen. Das Verhalten bei
Plugin-Ladefehlern und die Grenzen des Dateitool-Gates bleiben dabei ebenfalls zu beachten.
