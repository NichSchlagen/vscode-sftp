# SFTP Sync für VS Code

Eine vollwertige SFTP-Erweiterung: Dateien hochladen, herunterladen und synchronisieren – konfiguriert über eine `sftp.json` im jeweiligen Projekt. Mit Upload-on-Save, Remote-Explorer in der Seitenleiste, direktem Bearbeiten von Remote-Dateien, Diff gegen den Server, Datei-Watcher, mehreren Profilen und sicherer Passwort-Speicherung.

## Features

- **Projektbezogene Konfiguration** über `.vscode/sftp.json` (mit JSON-Schema → IntelliSense und Validierung direkt beim Tippen)
- **Upload bei Speichern** (`uploadOnSave`) – entprellt und still im Hintergrund
- **Download beim Öffnen** (`downloadOnOpen`) – holt automatisch die neuere Remote-Version
- **Sync in drei Richtungen**: Lokal → Remote, Remote → Lokal, beide Richtungen (mit Konflikterkennung und Weitergabe von Löschungen) – wahlweise als *Spiegeln* inkl. Löschen verwaister Dateien
- **Remote-Explorer** in der Activity Bar: durchsuchen, öffnen, umbenennen, löschen, neue Dateien/Ordner, chmod, Pfad kopieren – inkl. **Drag & Drop** lokaler Dateien in den Baum
- **SSH-Terminal** im Remote-Verzeichnis – über dieselbe Verbindung, auch via Jump-Host
- **Remote-Dateien direkt bearbeiten**: Dateien aus dem Explorer öffnen und speichern (über ein `sftp://`-Dateisystem, ohne temporäre Dateien)
- **Diff gegen Remote**: aktive Datei mit der Server-Version vergleichen
- **Datei-Watcher**: überträgt auch außerhalb von VS Code erzeugte Änderungen (z. B. Build-Ausgaben) automatisch
- **Mehrere Profile**: alternative Umgebungen (`profiles`, z. B. dev/prod) oder mehrere gleichzeitig aktive Zuordnungen (Array-Konfiguration), auch in Multi-Root-Workspaces
- **Authentifizierung**: Passwort (sichere Abfrage + optionale Ablage im VS-Code-Schlüsselspeicher), privater Schlüssel mit Passphrase, SSH-Agent, Keyboard-Interactive (2FA)
- **Robuste Verbindungen**: Verbindungs-Pool mit Keepalive und automatischem Wiederaufbau, parallele Übertragungen mit einstellbarer Parallelität, Fortschrittsanzeige mit Abbrechen
- **Statusleiste** mit Aktivitätsanzeige und Schnellmenü, ausführliches Log im Output-Panel

## Schnellstart

1. Befehl **„SFTP: Konfiguration erstellen (sftp.json)“** ausführen (Strg+Shift+P).
2. Host, Benutzer und `remotePath` eintragen – fertig:

```jsonc
{
  "name": "Mein Server",
  "host": "example.com",
  "port": 22,
  "username": "benutzer",
  "remotePath": "/var/www/html",
  "uploadOnSave": true,
  "ignore": [".git", ".vscode", "node_modules"]
}
```

Das Passwort wird beim ersten Verbinden abgefragt und kann auf Wunsch sicher im Schlüsselspeicher von VS Code abgelegt werden. Kommentare und hängende Kommas sind in der `sftp.json` erlaubt.

> **Sicherheit:** Die Datei `.vscode/sftp.json` wird niemals mit hochgeladen. Klartext-Passwörter in der Konfiguration sind möglich, aber nicht empfohlen – Schlüssel, Agent oder die Abfrage sind die bessere Wahl.

## Alle Konfigurationsoptionen

| Option | Typ | Standard | Beschreibung |
| --- | --- | --- | --- |
| `name` | string | Host | Anzeigename des Profils |
| `host` | string | – | Hostname oder IP (Pflicht) |
| `port` | number | `22` | SSH-Port |
| `username` | string | – | Benutzername (Pflicht) |
| `password` | string \| null | Abfrage | Passwort; weglassen → sichere Abfrage |
| `privateKeyPath` | string | – | Pfad zum privaten Schlüssel, `~` wird expandiert |
| `passphrase` | string \| true | – | Passphrase; `true` → Abfrage beim Verbinden |
| `agent` | string \| true | – | SSH-Agent; `true` → Systemstandard, oder Socket-Pfad/`"$SSH_AUTH_SOCK"` |
| `interactiveAuth` | boolean | `true` | Keyboard-Interactive (z. B. 2FA) erlauben |
| `remotePath` | string | – | Absoluter Zielpfad auf dem Server (Pflicht) |
| `context` | string | Projektwurzel | Lokales Unterverzeichnis, das auf `remotePath` abgebildet wird |
| `owner` | string \| number | – | Besitzer für hochgeladene Dateien/Ordner (Name oder UID) |
| `group` | string \| number | – | Gruppe für hochgeladene Dateien/Ordner (Name oder GID) |
| `sudo` | boolean \| object | – | Nach Login per sudo auf root (o. a.) hochstufen – siehe unten |
| `useTempFile` | boolean | `false` | Erst in Temp-Datei laden, dann atomar umbenennen (siehe unten) |
| `hostKeyChecking` | string | `ask` | Host-Key gegen known_hosts prüfen: `ask`/`accept-new`/`strict`/`off` |
| `knownHostsFile` | string | `~/.ssh/known_hosts` | Abweichende known_hosts-Datei |
| `hop` | object \| array | – | Jump-Host(s)/Bastion (siehe unten) |
| `sshConfigHost` | string | – | Alias aus `~/.ssh/config` als Vorgaben übernehmen |
| `hooks` | object | – | Remote-Befehle zu Ereignissen (`beforeUpload`/`afterUpload`/`afterSync`) |
| `conflictCheck` | boolean | `false` | Vor Einzel-Upload auf fremde Remote-Änderung prüfen |
| `confirmSync` | boolean | `false` | Vor jedem Sync eine Vorschau (Dry-Run) bestätigen |
| `uploadOnSave` | boolean | `false` | Beim Speichern automatisch hochladen |
| `downloadOnOpen` | boolean | `false` | Beim Öffnen neuere Remote-Version holen |
| `ignore` | string[] | `[".git", ".vscode", ".DS_Store"]` | Glob-Muster (gitignore-ähnlich, inkl. `!`-Negation), die übersprungen werden – siehe unten |
| `watcher` | object | – | `{ "files": "dist/**", "autoUpload": true, "autoDelete": false }` |
| `concurrency` | number | `4` | Parallele Dateiübertragungen |
| `connectTimeout` | number | `10000` | Verbindungs-Timeout (ms) |
| `keepaliveInterval` | number | `15000` | Keepalive-Intervall (ms) |

### Ignore-Muster

Die `ignore`-Liste arbeitet gitignore-ähnlich:

- `**`-Globs, z. B. `**/*.log` oder `**/node_modules/**`
- Muster ohne `/` (z. B. `.DS_Store`, `*.tmp`) gelten in jeder Verzeichnistiefe
- Führendes `/` verankert das Muster am Projektstamm (z. B. `/build`)
- `!muster` nimmt zuvor ignorierte Pfade wieder auf – die letzte passende Regel gewinnt
- Trifft ein Muster ein Verzeichnis, ist auch dessen gesamter Inhalt ignoriert; unterhalb eines ignorierten Verzeichnisses ist keine Wiederaufnahme per `!` möglich. Um einzelne Dateien in einem Ordner zu behalten, den Ordnerinhalt mit `ordner/**` ignorieren (nicht `ordner`).

```jsonc
"ignore": [
  "**/.git/**",
  "**/.DS_Store",
  "**/node_modules/**",
  "**/*.log",
  "**/*.tmp",
  "cache/**",
  "!cache/cache-cleanup.php", // diese Datei trotzdem übertragen
  "avim/files/**",
  "!avim/files/.gitkeep",
  "scripts/**"
]
```

Die Datei `.vscode/sftp.json` wird unabhängig davon immer ignoriert.

### Mehrere Profile (dev/prod)

```jsonc
{
  "host": "example.com",
  "username": "deploy",
  "privateKeyPath": "~/.ssh/id_ed25519",
  "defaultProfile": "dev",
  "profiles": {
    "dev":  { "remotePath": "/var/www/dev",  "uploadOnSave": true },
    "prod": { "host": "prod.example.com", "remotePath": "/var/www/html" }
  }
}
```

Gemeinsame Einstellungen stehen auf der obersten Ebene, Profile überschreiben sie. Wechsel per **„SFTP: Profil wechseln“**.

### Mehrere gleichzeitige Zuordnungen

```jsonc
[
  { "name": "Frontend", "host": "a.example.com", "username": "u", "context": "frontend", "remotePath": "/srv/web" },
  { "name": "API",      "host": "b.example.com", "username": "u", "context": "api",      "remotePath": "/srv/api" }
]
```

## Befehle (Auswahl)

| Befehl | Wirkung |
| --- | --- |
| SFTP: Konfiguration erstellen | Legt `.vscode/sftp.json` an und öffnet sie |
| SFTP: Verbindung testen | Baut die Verbindung auf und prüft `remotePath` |
| SFTP: Datei/Ordner hochladen bzw. herunterladen | Auch per Rechtsklick im Explorer/Editor |
| SFTP: Sync Lokal → Remote / Remote → Lokal / Beide Richtungen | Wahlweise „Nur übertragen“ oder „Spiegeln“ |
| SFTP: SSH-Terminal öffnen | Login-Shell im `remotePath` bzw. im gewählten Explorer-Ordner |
| SFTP: Mit Remote vergleichen (Diff) | Öffnet die Diff-Ansicht Remote ↔ Lokal |
| SFTP: Remote-Gegenstück löschen | Löscht die Server-Version einer lokalen Datei |
| SFTP: Profil wechseln | Aktives Profil (bei `profiles`) umschalten |
| SFTP: Upload bei Speichern ein-/ausschalten | Sitzungsweiter Schalter |
| SFTP: Übertragungen abbrechen / Verbindungen trennen / Log anzeigen | Verwaltung |
| SFTP: Gespeicherte Passwörter löschen | Leert den Schlüsselspeicher der Erweiterung |

Ein Klick auf **SFTP** in der Statusleiste öffnet das Schnellmenü mit den wichtigsten Aktionen.

## Entwicklung & Installation

```bash
npm install
npm run compile     # TypeScript → out/
npm test            # Unit-Tests (Ignore-Muster, Sync-Planung)
# In VS Code: F5 startet einen Extension-Development-Host
npm run package     # baut eine .vsix (installierbar über „Aus VSIX installieren…“)
```

### Besitzer und Gruppe setzen (`owner`/`group`)

```jsonc
{
  "host": "example.com",
  "username": "root",
  "remotePath": "/var/www/html",
  "owner": "www-data",
  "group": "www-data"
}
```

Nach jedem Upload und für jeden neu angelegten Ordner führt die Erweiterung ein `chown` aus. Namen werden einmalig pro Verbindung über den Server aufgelöst (`id -u` bzw. `getent group`) – das erfordert, dass der SSH-Zugang Befehle ausführen darf. Auf reinen SFTP-Servern (z. B. chrooted `internal-sftp`) stattdessen numerische IDs verwenden: `"owner": 33, "group": 33`. Beachte: Besitzer ändern erlaubt der Server in der Regel nur `root`; schlägt das `chown` fehl, läuft die Übertragung trotzdem durch und es erscheint einmalig eine Warnung.

### Nach Login auf root hochstufen (`sudo`)

Viele Server verbieten den direkten Root-Login (`PermitRootLogin no`). Du meldest dich als normaler Benutzer an und lässt die Erweiterung anschließend per `sudo` hochstufen – danach laufen **alle** SFTP-Operationen (Upload, Download, `mkdir`, `chown`, Löschen, Umbenennen, Remote-Bearbeiten) mit Root-Rechten.

```jsonc
{
  "host": "example.com",
  "username": "deploy",
  "privateKeyPath": "~/.ssh/id_ed25519",
  "remotePath": "/var/www/html",
  "sudo": true
}
```

- `"sudo": true` – Hochstufung auf **root** ohne Passwort. Setzt voraus, dass der Benutzer in der `sudoers` als `NOPASSWD` für den `sftp-server` freigeschaltet ist.
- `"sudo": { "password": true }` – fragt das **sudo-Passwort** beim Verbinden ab (optional sicher im Schlüsselspeicher ablegbar).
- `"sudo": { "user": "www-data" }` – auf einen **anderen Benutzer** statt root hochstufen.
- `"sudo": { "sftpServerPath": "/usr/lib/openssh/sftp-server" }` – falls die automatische Erkennung des `sftp-server`-Programms fehlschlägt.

**So funktioniert es:** Nach der Anmeldung startet die Erweiterung über die SSH-Verbindung `sudo … sftp-server` und spricht das SFTP-Protokoll über diesen erhöhten Kanal. Der Pfad zum `sftp-server` wird aus der `sshd_config` bzw. den üblichen Installationsorten ermittelt.

**Voraussetzungen:** Der SSH-Zugang muss Befehle ausführen dürfen (also **kein** reines/chrooted `internal-sftp`), und der Benutzer muss `sudo` für den `sftp-server` verwenden dürfen. Beispiel für einen NOPASSWD-Eintrag in `/etc/sudoers.d/deploy`:

```
deploy ALL=(root) NOPASSWD: /usr/lib/openssh/sftp-server
```

> Mit aktivem `sudo` kannst du zusätzlich `owner`/`group` sinnvoll nutzen – das `chown` gelingt dann, weil die Übertragung als root läuft.

### Atomarer Upload (`useTempFile`)

```jsonc
{
  "host": "example.com",
  "username": "deploy",
  "remotePath": "/var/www/html",
  "useTempFile": true
}
```

Mit `useTempFile` wird jede Datei zuerst in eine versteckte temporäre Datei **im selben Zielverzeichnis** geladen (z. B. `.index.php.a1b2c3.tmp`), erhalten Zeitstempel und Besitzer, und erst dann **atomar** auf den endgültigen Namen umbenannt. Vorteile:

- Ein laufender Dienst (Webserver, Import-Watcher …) sieht **nie** eine halb geschriebene Datei – entweder die alte oder die vollständige neue Version.
- Bricht der Upload ab, bleibt das **Original unversehrt**; die Temp-Datei wird aufgeräumt.

Für das atomare Ersetzen wird bevorzugt die OpenSSH-Erweiterung `posix-rename@openssh.com` genutzt; unterstützt der Server sie nicht, wird das Ziel unmittelbar vor dem Umbenennen entfernt. Gilt für Upload, Sync, Upload-on-Save und den Watcher.

### Host-Key-Prüfung (known_hosts)

Standardmäßig (`hostKeyChecking: "ask"`) wird der Fingerprint des Servers gegen `~/.ssh/known_hosts` geprüft. Ist der Host unbekannt, fragt die Erweiterung mit dem **SHA256-Fingerprint** nach und speichert ihn auf Wunsch. **Ändert** sich ein bekannter Host-Key, wird eindringlich gewarnt (möglicher MITM-Angriff). Modi:

- `ask` (Standard) – bei Unbekannt/Änderung nachfragen.
- `accept-new` – neue Hosts automatisch übernehmen, geänderte ablehnen.
- `strict` – nur bereits bekannte Hosts zulassen.
- `off` – keine Prüfung (nicht empfohlen).

### Jump-Host / Bastion (`hop`)

Verbindung über einen oder mehrere Sprungserver (z. B. in Firmennetzen):

```jsonc
{
  "host": "10.0.0.5", "username": "deploy", "remotePath": "/srv/app",
  "privateKeyPath": "~/.ssh/id_ed25519",
  "hop": { "host": "bastion.example.com", "username": "jump", "privateKeyPath": "~/.ssh/id_ed25519" }
}
```

Für eine Kette mehrerer Sprungserver ein Array angeben. Jump-Hosts sollten Schlüssel oder Agent verwenden. Die Verbindung wird per SSH-Port-Weiterleitung (`forwardOut`) durchgetunnelt.

### ~/.ssh/config übernehmen

```jsonc
{ "sshConfigHost": "meinserver", "remotePath": "/var/www/html" }
```

Übernimmt `HostName`, `User`, `Port`, `IdentityFile` und `ProxyJump` aus dem passenden `Host`-Block deiner `~/.ssh/config`. Werte in der `sftp.json` haben Vorrang. (Pragmatisch: keine `Include`/`Match`-Blöcke.)

### Passwörter aus 1Password / Umgebung / Befehl

Statt Klartext lässt sich jedes Passwort (auch `passphrase`, `sudo.password`) aus einer Quelle beziehen:

```jsonc
{ "password": "$DEPLOY_PW" }                                  // Umgebungsvariable
{ "password": "cmd:op read op://Privat/Server/password" }     // 1Password-CLI (Befehls-stdout)
```

### Hooks: Remote-Befehle zu Ereignissen

```jsonc
{
  "remotePath": "/var/www/html",
  "uploadOnSave": true,
  "hooks": {
    "afterUpload": "sudo systemctl reload nginx",
    "afterSync": ["php artisan cache:clear", "php artisan migrate --force"]
  }
}
```

Ausführung über die SSH-Verbindung des Profils. Platzhalter: `${remotePath}`, `${remoteRoot}`, `${remoteDir}`, `${localPath}`, `${host}`. `afterUpload` wird kurz entprellt (keine Befehlsflut bei schnellen Speicher-Folgen). Bei aktivem `sudo` läuft der Hook als Login-Benutzer – für Root `sudo …` in den Befehl schreiben.

### Sync-Vorschau & Konflikt-Schutz

- **Vorschau (Dry-Run):** Beim Sync „Vorschau, dann übertragen“ wählen (oder `confirmSync: true`). Ein Bericht listet alle geplanten Uploads/Downloads/**Löschungen** auf, bevor etwas passiert; **Spiegeln** zeigt die Vorschau immer.
- **Konflikt-Schutz (`conflictCheck: true`):** Wurde eine Datei auf dem Server seit dem letzten Abgleich verändert, fragt die Erweiterung vor dem Überschreiben nach (Überschreiben / Erst herunterladen / Abbrechen) – schützt die Änderungen anderer. Der Abgleichsstand wird im Workspace gespeichert und gilt auch nach einem Neustart von VS Code.
- **Sync in beide Richtungen:** Die Erweiterung merkt sich je Datei den Stand des letzten Abgleichs. Dadurch wird nur die Seite übertragen, die sich tatsächlich geändert hat, und eine auf einer Seite gelöschte Datei wird auch auf der anderen gelöscht. Wurde eine Datei auf **beiden** Seiten geändert (oder auf einer geändert und auf der anderen gelöscht), erscheint sie als **Konflikt** – zunächst abgewählt; per Diff-Button prüfen, anhaken übernimmt die neuere bzw. verbliebene Version. Löschungen und Konflikte werden immer zur Bestätigung angezeigt. Für Dateien ohne bekannten Stand (z. B. vor dem ersten Sync) gilt weiterhin: neueste gewinnt, nichts wird gelöscht.

## Hinweise

- Zeitstempel werden nach Übertragungen angeglichen (mtime), damit Sync-Vergleiche zuverlässig funktionieren; eine Toleranz von 1 s gleicht die Sekunden-Auflösung von SFTP aus.
- Symlinks werden beim Übertragen aufgelöst; zyklische Verweise werden durch eine Tiefenbegrenzung abgefangen.
- Das SSH-Terminal läuft als Login-Benutzer, auch wenn `sudo` aktiv ist.
- FTP (unverschlüsselt) wird bewusst nicht unterstützt – nur SFTP über SSH.
