# Pfade und Dateizugriff

Bei vorhandenen Dateien und Verzeichnissen zuerst den bekannten Pfad verwenden. Ist ein Pfad unbekannt, nicht raten: Im nächsten bekannten Ordner gezielt nach dem Dateinamen suchen (Glob) und den gefundenen Pfad verwenden.

Ein in der Aufgabe oder durch ein Tool bekannter Pfad darf direkt verwendet werden. Fehlt die Datei dort, einmal mit einem gezielten Glob nach dem Dateinamen suchen. Ist sie unter einem anderen Pfad vorhanden, diesen verwenden und die Abweichung nennen. Pfade nicht stillschweigend umschreiben oder gleichsetzen – insbesondere `test` nicht durch `tests` ersetzen.

Gibt es mehrere plausible Treffer, nicht willkürlich auswählen: die Treffer nennen und um Klärung bitten. Bleibt die gezielte Suche erfolglos, nicht mit weiteren vermuteten Pfaden fortfahren; den fehlenden Pfad und die erfolglose Suche melden. Ein fehlender Pfad blockiert nicht unnötig die übrigen, davon unabhängigen Arbeitsschritte; nur den betroffenen Schritt auslassen und melden.

Bei neuen Dateien ist keine Suche nach einem bestehenden gleichnamigen Dateinamen erforderlich. Vor dem Anlegen den vorgesehenen Zielordner prüfen. Lese- und Schreibzugriffe über Werkzeuge sowie delegierte Arbeit an Subagents folgen denselben Pfadregeln.
