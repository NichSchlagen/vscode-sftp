# Changelog

## Unreleased

- Sync in beide Richtungen mit Drei-Wege-Vergleich: Der Stand des letzten Abgleichs wird je Datei im Workspace gespeichert. Übertragen wird nur die tatsächlich geänderte Seite, Löschungen werden zur anderen Seite weitergegeben, beidseitige Änderungen erscheinen als (abgewählter) Konflikt. Löschungen und Konflikte werden immer zur Bestätigung angezeigt.
- `conflictCheck` funktioniert jetzt auch nach einem Neustart von VS Code (Abgleichsstand bleibt erhalten statt nur im Speicher).
- Neu: „SFTP: SSH-Terminal öffnen“ – Login-Shell im `remotePath` oder im gewählten Explorer-Ordner, über die bestehende Verbindung (inkl. Jump-Hosts).
- Unit-Tests (`npm test`) für Ignore-Muster und Sync-Planung; Ignore-Logik in eigenes Modul ausgelagert.
- Sync-Vorschau als interaktive Liste statt Markdown-Bericht + Modal: Dateien einzeln abwählen, per Button direkt vergleichen (Diff) oder öffnen, Live-Zähler der Auswahl. Löschungen werden weiterhin modal bestätigt; Ordner mit abgewählten Dateien bleiben erhalten.
- Remote-Explorer: Inline-Aktionen (Sync, Verbindung testen, Hochladen, Diff, Download), Toolbar mit Sync/Konfiguration/Profil, Mehrfachauswahl für Download und Löschen, Größe und Hover mit Rechten/Änderungsdatum, Ladebalken, Badge mit laufenden Übertragungen. Neu: „Als Arbeitsbereichsordner öffnen“ und „Lokale Kopie im Explorer zeigen“. Tastenkürzel: Entf/⌘⌫ löschen, F2 umbenennen, Strg/⌘+R aktualisieren.
- Explorer-Kontextmenü aufgeräumt: alle SFTP-Befehle in einem Untermenü „SFTP“. Tab-Kontextmenü mit Upload/Download/Diff, Diff-Button im Editor-Titel für Remote-Dateien; Diff funktioniert jetzt auch aus `sftp://`-Editoren.
- Statusleiste zeigt das Profil der aktiven Datei und den Upload-on-Save-Zustand; der Hover enthält klickbare Aktionen. Schnellmenü kontextabhängig und gruppiert.
- „Konfiguration erstellen“ als Assistent: Host aus `~/.ssh/config` wählen, Remote-Pfad eingeben, fertig. Neuer Walkthrough „Erste Schritte“.
- Tastenkürzel im Editor: Strg/⌘+Alt+U hochladen, Strg/⌘+Alt+D vergleichen.

## 0.3.1

- Sync-Analyse deutlich beschleunigt: Remote-Verzeichnisse werden parallel eingelesen (bis zu 16 gleichzeitige Listings, bzw. `concurrency`, falls höher eingestellt), Symlink-Ziele parallel aufgelöst und lokaler und Remote-Scan laufen gleichzeitig statt nacheinander. Die Analyse ist jetzt abbrechbar und zeigt den Fortschritt an (Anzahl durchsuchter Ordner).

## 0.3.0

- `ignore`: gitignore-ähnliche Muster mit Negation. Unterstützt `**`-Globs (z. B. `**/*.log`), `!muster` zum Wiederaufnehmen zuvor ignorierter Pfade (letzte passende Regel gewinnt), führendes `/` verankert am Projektstamm, Muster ohne `/` gelten in jeder Verzeichnistiefe. Trifft ein Muster ein Verzeichnis, ist dessen gesamter Inhalt ignoriert; für Wiederaufnahme einzelner Dateien den Inhalt mit `ordner/**` ignorieren. Doku im README und JSON-Schema aktualisiert.

## 0.2.0

- i18n: Deutsch und Englisch. Befehle, Menüs, Ansichten und Konfigurationsbeschreibung über `package.nls.json`/`package.nls.de.json`, alle Meldungen und Log-Ausgaben zur Laufzeit über `vscode.l10n` – folgt automatisch der VS-Code-Anzeigesprache.

## 0.1.0

Erste Version:

- Konfiguration über `.vscode/sftp.json` mit JSON-Schema (IntelliSense/Validierung)
- Upload/Download für Dateien und Ordner, Upload-on-Save, Download-on-Open
- Sync Lokal → Remote, Remote → Lokal und beidseitig (neueste gewinnt), optional spiegelnd
- Remote-Explorer mit Öffnen/Bearbeiten, Umbenennen, Löschen, Neu, chmod, Drag & Drop
- `sftp://`-Dateisystem für direktes Bearbeiten und Diff ohne Temp-Dateien
- Profile (dev/prod), Array-Konfigurationen, Multi-Root-Workspaces
- Auth: Passwort (SecretStorage), Private Key + Passphrase, SSH-Agent, Keyboard-Interactive
- Datei-Watcher, Verbindungs-Pool mit Keepalive, parallele Transfers, Abbrechen, Statusleiste, Log
- `owner`/`group`: Besitzer und Gruppe für hochgeladene Dateien und angelegte Ordner (Name oder numerische ID, Auflösung über `id`/`getent`)
- `sudo`: nach Login als normaler Benutzer per sudo auf root (oder anderen Benutzer) hochstufen – alle SFTP-Operationen laufen dann über einen erhöhten `sftp-server`-Kanal; NOPASSWD oder Passwort-Abfrage, automatische Erkennung des `sftp-server`-Pfads
- `useTempFile`: atomarer Upload über temporäre Datei + Umbenennen (posix-rename, sonst unlink+rename) – schützt Leser vor halb geschriebenen Dateien und das Original vor abgebrochenen Uploads
- Host-Key-Prüfung gegen known_hosts (`hostKeyChecking`: ask/accept-new/strict/off) mit SHA256-Fingerprint-Abfrage und MITM-Warnung bei geändertem Key
- Jump-Host/Bastion (`hop`, einzeln oder als Kette) über SSH-Port-Weiterleitung
- `~/.ssh/config`-Alias übernehmen (`sshConfigHost`): HostName/User/Port/IdentityFile/ProxyJump
- Passwörter/Passphrasen aus Umgebungsvariable (`$NAME`) oder Befehl (`cmd:…`, z. B. 1Password-CLI)
- Hooks: Remote-Befehle zu `beforeUpload`/`afterUpload`/`afterSync` mit Platzhaltern
- Sync-Vorschau (Dry-Run) mit Bestätigung (`confirmSync`; Spiegeln immer) und Konflikt-Schutz beim Einzel-Upload (`conflictCheck`)
