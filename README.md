Achtung: 100% Vibecode

# Ansible-Webinterface

Eine Weboberfläche für einen bestehenden Ansible-Controller: Playbooks starten
(gegen das ganze Inventory oder ausgewählte Hosts), live verfolgen, welcher Host
gerade bei welchem Schritt ist, Playbooks und `inventory.yaml` bearbeiten,
Konfigurations- und Datendateien verwalten und die Cron-Jobs pflegen.

Die Oberfläche ersetzt die Kommandozeile nicht, sie legt sich daneben:
Playbooks werden als ganz normaler `ansible-playbook`-Prozess im echten
Ansible-Verzeichnis gestartet. `ansible.cfg`, Rollenpfade, relative Pfade,
SSH-Einstellungen und Vault gelten damit unverändert. Was von Hand läuft,
läuft hier genauso – nur sichtbar.

---

## Inhalt

1. [Voraussetzungen](#voraussetzungen)
2. [Installation](#installation)
3. [Als Dienst einrichten](#als-dienst-einrichten)
4. [HTTPS](#https)
5. [Erster Start](#erster-start)
6. [Die Bereiche im Einzelnen](#die-bereiche-im-einzelnen)
7. [Geplante Läufe (Cron)](#geplante-läufe-cron)
8. [Rollen und Rechte](#rollen-und-rechte)
9. [Sicherheit](#sicherheit)
10. [Verzeichnisse und Dateien](#verzeichnisse-und-dateien)
11. [Konfiguration](#konfiguration)
12. [Betrieb](#betrieb)
13. [Fehlersuche](#fehlersuche)

---

## Voraussetzungen

* Linux mit **Python 3.9 oder neuer** (inklusive `python3-venv`)
* **Ansible** ist bereits installiert und funktioniert auf der Kommandozeile
* **cron** für geplante Läufe (optional, aber für den Zeitplan-Bereich nötig)
* **git** (optional) – liegt das Ansible-Verzeichnis in einem Repository, wird
  jede Änderung über die Oberfläche als eigener Commit festgehalten

Internetzugang wird nur einmal bei der Installation gebraucht, um die
Python-Pakete zu holen. Danach läuft alles ohne externe Dienste; auch die
Oberfläche selbst lädt nichts aus dem Netz nach.

---

## Installation

Das Verzeichnis nach `/root/ansible-web` kopieren und das Einrichtungsskript
starten:

```bash
cd /root/ansible-web
./setup.sh
```

Das Skript prüft die Voraussetzungen, legt unter `venv/` eine eigene virtuelle
Umgebung an (die vorhandene Ansible-Installation bleibt unberührt), installiert
die Abhängigkeiten und erzeugt aus der Vorlage eine `config.yaml`. Dabei
versucht es, das Ansible-Verzeichnis und das Inventory selbst zu finden.

Danach die Konfiguration durchsehen – vor allem diese drei Angaben:

```yaml
paths:
  ansible_dir: /root/ansible        # Verzeichnis mit den Playbooks
  inventory: inventory.yaml         # relativ dazu oder absolut
  data_dir: files                   # Unterordner mit Konfig-/Datendateien
```

Ob alles passt, sagt:

```bash
./bin/ansible-web-admin pruefen
```

Soll der Dienst gleich verschlüsselt und im Netz erreichbar sein:

```bash
./setup.sh --tls --host 0.0.0.0
```

Ein erneuter Aufruf von `./setup.sh` ist jederzeit möglich; eine vorhandene
`config.yaml` wird nie überschrieben.

---

## Als Dienst einrichten

**Mit systemd:**

```bash
cp /root/ansible-web/deploy/ansible-web.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now ansible-web
systemctl status ansible-web
```

Liegt die Anwendung woanders, ist in der Unit genau eine Zeile anzupassen:
`ExecStart`. Alles Weitere – Arbeitsverzeichnis, venv, Konfiguration – leitet
das Startskript aus diesem Pfad ab.

**Im Container ohne systemd (supervisord):**

```bash
cp /root/ansible-web/deploy/supervisord-ansible-web.conf /etc/supervisor/conf.d/ansible-web.conf
supervisorctl reread && supervisorctl update
```

**Ohne beides** – etwa direkt aus dem Startskript des Containers:

```bash
/root/ansible-web/bin/ansible-web-serve
```

Standardmäßig lauscht der Dienst nur auf `127.0.0.1:8080`, ist also nur auf dem
Controller selbst erreichbar. Für den Zugriff vom Arbeitsplatz aus `server.host`
auf `0.0.0.0` setzen – und dann HTTPS einschalten, siehe nächster Abschnitt.

---

## HTTPS

Der Dienst kann selbst verschlüsselt ausliefern; ein Reverse Proxy ist dafür
nicht nötig. In der `config.yaml`:

```yaml
server:
  host: "0.0.0.0"
  port: 8443
  tls:
    enabled: true
```

Beim Start wird ein selbstsigniertes Zertifikat erzeugt, falls noch keines
vorliegt. Es gilt automatisch für `localhost`, `127.0.0.1`, den Hostnamen des
Controllers und alle lokalen IP-Adressen – egal unter welcher davon die Seite
später aufgerufen wird, der Name passt. Weitere Namen (etwa ein DNS-Eintrag)
kommen unter `server.tls.hostnames` dazu:

```yaml
    hostnames:
      - ansible.intern
      - 192.168.10.5
```

Nach so einer Änderung die alte Datei unter `<state_dir>/tls/` löschen, damit
beim nächsten Start ein neues Zertifikat entsteht. Läuft das Zertifikat ab,
wird es von selbst erneuert (ab 30 Tage Restlaufzeit).

**Die Browserwarnung.** Ein selbstsigniertes Zertifikat kennt kein Browser von
sich aus, beim ersten Aufruf kommt also eine Warnung. Das ist erwartbar und
kein Fehler. Wer sichergehen will, dass wirklich der eigene Controller
antwortet und niemand dazwischensitzt, vergleicht den Fingerabdruck: der Dienst
gibt ihn beim Start aus und zeigt ihn unter **Verwaltung → Zustand**; im
Browser steht er im Zertifikatsdialog. Stimmen beide überein, kann die
Ausnahme beruhigt bestätigt werden.

```
Fingerabdruck (SHA-256): AC:B6:CA:AB:63:37:11:66:45:79:4F:1A:...
```

**Eigenes Zertifikat** – aus der internen PKI oder von Let's Encrypt – statt
des selbstsignierten:

```yaml
  tls:
    enabled: true
    self_signed: false
    cert_file: /etc/ssl/certs/ansible.intern.pem
    key_file:  /etc/ssl/private/ansible.intern.key
```

Dann warnt auch der Browser nicht mehr. Erneuert wird ein solches Zertifikat
nicht von der Anwendung; nach dem Austausch den Dienst neu starten.

Mit eingeschaltetem TLS wird das Sitzungs-Cookie automatisch als `Secure`
gesetzt, und der Cron-Client spricht den Dienst über `https` an. Er prüft das
Zertifikat dabei wirklich – nicht etwa mit abgeschalteter Prüfung, sondern
indem genau dieses Zertifikat als einziger Vertrauensanker gilt.

**Reverse Proxy** bleibt möglich, etwa wenn ohnehin schon einer steht oder ein
Zertifikat zentral verwaltet wird. Dann TLS im Dienst aus lassen,
`server.secure_cookies` und `server.behind_proxy` auf `true` setzen und die
Beispielkonfiguration `deploy/nginx-ansible-web.conf` nehmen. Die dort
gesetzten Upgrade-Header sind nötig, sonst bleibt die Live-Ansicht leer.

**Ohne alles** geht auch ein SSH-Tunnel – dann bleibt `host` auf `127.0.0.1`:

```bash
ssh -L 8080:127.0.0.1:8080 root@controller
```

---

## Erster Start

Beim ersten Aufruf im Browser führt die Oberfläche durch die Ersteinrichtung
und legt den ersten Administrator an. Diese Maske ist nur erreichbar, solange
es überhaupt keinen Benutzer gibt.

Wer den Benutzer lieber vorher anlegt:

```bash
./bin/ansible-web-admin benutzer-anlegen admin --rolle admin
```

Weitere Benutzer legt man danach unter **Verwaltung → Benutzer** an. Falls
später niemand mehr hineinkommt, hilft dasselbe Programm:

```bash
./bin/ansible-web-admin benutzer-liste
./bin/ansible-web-admin passwort-setzen admin
./bin/ansible-web-admin rolle-setzen anna admin
```

---

## Die Bereiche im Einzelnen

### Läufe

Verlauf aller Ausführungen – über die Oberfläche gestartete ebenso wie
geplante. Aktive Läufe stehen oben mit Fortschrittsbalken. Gefiltert wird nach
Zustand, Auslöser und Freitext.

### Playbook starten

Links die gefundenen Playbooks mit Anzahl der Plays und Schritte. Rechts die
Optionen. Das Ziel wird auf drei Arten festgelegt:

* **Ganzes Inventory** – kein `--limit`
* **Gruppen & Hosts** – Baum aus dem Inventory zum Anhaken
* **Eigener Ausdruck** – die volle `--limit`-Syntax, etwa
  `webservers:!web03.example.com`

In allen Fällen wird unter der Auswahl angezeigt, welche Hosts tatsächlich
getroffen würden – das wird von Ansible selbst beantwortet, nicht geraten.
Daneben stehen `--tags`, `--skip-tags`, Probelauf (`--check`),
Änderungsanzeige (`--diff`), `--forks`, Ausführlichkeit und Zusatzvariablen.

Die Vorschau zeigt vor dem Start, welche Schritte in welchem Play ausgeführt
würden. Vor einem echten (also nicht als Probelauf markierten) Start wird
nachgefragt.

#### Nur bestimmte Schritte ausführen

Unter **Schritte auswählen** steht jedes Play mit seinen Schritten zum
Anhaken. Standardmäßig ist alles ausgewählt; sobald etwas abgewählt ist,
zeigt der Start-Knopf „Starten (2 von 4 Schritten)“.

So funktioniert es: Für den Lauf wird neben das Playbook eine gefilterte
Kopie gelegt (`.aw-auswahl-<Lauf-ID>.yml`, im selben Ordner, damit relative
Pfade, `playbook_dir`, `group_vars` usw. gleich bleiben). Ausgeführt wird
diese Kopie, nach dem Lauf wird sie gelöscht – das Original bleibt
unverändert. Die Kopie landet nie in einem Git-Commit; liegt nach einem
Absturz noch eine herum, räumt der Dienst sie beim nächsten Start weg.

* Auswählbar sind die Einträge in `pre_tasks`, `roles`, `tasks` und
  `post_tasks` sowie `import_playbook`-Zeilen. Rollen, Blöcke und
  eingebundene Dateien (`include_tasks`, `import_tasks`, …) zählen als ein
  Schritt und laufen ganz oder gar nicht.
* Handler bleiben erhalten und laufen wie gewohnt, wenn sie benachrichtigt
  werden.
* Ein Play, von dem kein Schritt ausgewählt ist, fällt komplett weg (auch
  das Fakten-Sammeln).
* Spätere Schritte brauchen oft Ergebnisse früherer (`register`,
  `set_fact`) – die müssen dann mit ausgewählt sein.
* Wurde das Playbook zwischen Auswahl und Start geändert, wird der Start
  abgelehnt, damit nicht versehentlich andere Schritte laufen.
* Die Laufansicht zeigt „nur ausgewählte Schritte: 2 von 4“ mit der Liste
  der ausgeführten und weggelassenen Schritte. **Erneut starten** übernimmt
  die Auswahl.
* Geplante Läufe (Cron) führen immer das ganze Playbook aus; wer dort nur
  Teile braucht, nimmt Tags.

#### Mehrere Playbooks auf einmal (Serie)

In der Playbook-Liste oben rechts von **Eins** auf **Mehrere** umschalten und
die Playbooks in der gewünschten Reihenfolge anklicken – die Nummern zeigen
die Reihenfolge, in der Karte **Serie** lässt sie sich mit ↑/↓ ändern. Ziele
und Optionen (Probelauf, `--diff`, Forks, Zusatzvariablen …) gelten für alle;
Tags und die Schrittauswahl gibt es nur beim Start eines einzelnen Playbooks.

* **Nacheinander:** Das nächste Playbook startet erst, wenn das vorige fertig
  ist. Mit **Bei einem Fehler die restlichen nicht mehr starten** werden die
  übrigen als „abgebrochen – übersprungen“ markiert, sobald einer nicht
  erfolgreich endet (auch bei einem Abbruch). Unerreichbare optionale Hosts
  zählen weiterhin als Erfolg.
* **Gleichzeitig:** Alle kommen sofort in die Warteschlange; es laufen so
  viele parallel, wie `run.max_concurrent` erlaubt (Vorgabe 1 – dann eben
  doch nacheinander, aber ohne Stopp bei Fehlern).

Alle Läufe einer Serie werden vor dem Start geprüft – ein Tippfehler im
dritten Playbook verhindert, dass die ersten beiden schon loslaufen. Die
Laufansicht zeigt oben die ganze Serie mit Status, springt auf Wunsch
automatisch zum nächsten Lauf und bietet **Serie abbrechen** (laufenden
abbrechen, wartende nicht mehr starten) sowie **Serie erneut starten**. Wird
ein wartender Lauf einzeln abgebrochen, fällt nur er heraus; sein Nachfolger
wartet dann auf den Lauf davor. In der Laufliste stehen sie als „Serie 2/3“.
Nach einem Neustart des Dienstes laufen wartende Serienläufe nicht weiter
(sie erscheinen als unterbrochen).

### Live-Ansicht

Der Kern. Während ein Playbook läuft:

* **Hosts** – eine Karte je Host mit Zustand, aktuellem Schritt und den
  Zählern für ok / geändert / fehlgeschlagen / übersprungen / nicht erreichbar.
  Die Hosts stehen schon zu Beginn eines Plays fest, nicht erst wenn die erste
  Meldung eintrifft.
* **Schritte** – die Zeitfolge aller Tasks, gruppiert nach Play, mit einem
  Punkt je Host und Dauer. Ein Klick öffnet die Details: Ergebnis, Dauer,
  Rückgabecode und Meldung je Host, dazu Schleifen-Elemente, Diffs und auf
  Wunsch die Rohereignisse.
* **Protokoll** – die unveränderte Ausgabe von Ansible samt Farben, mit Suche,
  Filter auf Auffälligkeiten und Mitlaufen beim Scrollen.

Die Schritte lassen sich zwischen **Matrix** und **Liste** umschalten. Die
Matrix zeigt eine Zeile pro Host und eine Spalte pro Schritt – auf einen Blick,
wer wo steht und wo es hakt. Leere Zellen heißen: dieser Schritt betrifft den
Host nicht (etwa weil er zu einem anderen Play gehört). Klick auf Zelle oder
Spaltenkopf öffnet die Details; die Nummern sind darunter aufgeschlüsselt. Die
Wahl wird im Browser gemerkt.

Die Übertragung läuft über eine WebSocket-Verbindung; bricht sie ab, verbindet
sich die Seite von selbst neu und holt den verpassten Stand nach. Ein Lauf
lässt sich abbrechen – Ansible bekommt zuerst ein SIGINT und räumt selbst auf,
erst danach wird härter nachgefasst.

Die Daten dafür liefert ein mitgeliefertes Callback-Plugin
(`callback_plugins/ansible_web_events.py`) vom Typ *notification*. Es ersetzt
die normale Ausgabe nicht, sondern schreibt zusätzlich strukturierte Ereignisse
mit. Bereits in der `ansible.cfg` aktivierte Callbacks bleiben aktiv.

### Hosts, die fehlen dürfen

Manche Geräte sind planmäßig nicht immer an – ein Notebook, eine Außenstelle
mit wackliger Leitung. Damit ein nächtlicher Lauf deshalb nicht jedes Mal als
fehlgeschlagen gilt, markiert man sie im Inventory:

```yaml
all:
  children:
    aussenstellen:
      hosts:
        notebook01:
          aw_optional: true
```

Das wirkt wie jede andere Host-Variable, geht also auch für eine ganze Gruppe
über `group_vars/aussenstellen.yaml`. Ist ein so markierter Host nicht
erreichbar, gilt der Lauf als erfolgreich, der Cron-Client endet mit 0, und in
der Übersicht steht der Host als „optional". **Nur die Unerreichbarkeit wird
toleriert:** antwortet der Host, aber ein Task schlägt fehl, bleibt das ein
Fehler. Der Name der Variable lässt sich über `run.optional_host_var` ändern.

### Inventory

Das Inventory als Tabelle: eine Zeile pro Host, die Variablen der Hosts werden
automatisch zu Spalten. Aus

```yaml
agenten:
  hosts:
    agent-07:
      ansible_host: 192.0.2.7
      netze: ['198.51.100.0/24']
      kunde: 4711
```

wird eine Zeile `agent-07 | agenten | 192.0.2.7 | ['198.51.100.0/24'] | 4711`.
Zellen ändern, Hosts hinzufügen, löschen, umbenennen oder in eine andere
Gruppe schieben, Spalten ergänzen, umbenennen oder entfernen – gespeichert
wird gesammelt mit einem Klick.

* **Zellen enthalten YAML**, genau wie die Datei: `4711` ist eine Zahl,
  `['a', 'b']` eine Liste, `true` ein Wahrheitswert. Die Schriftfarbe zeigt,
  wie Ansible den Wert liest. War ein Wert ein Text (`"1.10"`), bleibt er beim
  Ändern ein Text. Eine leere Zelle entfernt die Variable.
* **Die Datei bleibt, wie sie ist.** Kommentare, Anführungszeichen,
  Reihenfolge und Einrückung bleiben erhalten; es ändern sich nur die
  bearbeiteten Zeilen.
* **Geprüft wird doppelt.** Vor dem Schreiben wird mit Ansibles eigener
  YAML-Lesart verglichen, dass sich genau das Gewollte ändert und sonst nichts
  – YAML-Bibliotheken lesen etwa `yes` oder `0755` unterschiedlich. Danach
  durchläuft die Datei denselben Weg wie im Texteditor: `ansible-inventory`,
  Sicherungskopie, Git-Commit, Konflikterkennung.

**Hosts in mehreren Gruppen** erscheinen einmal, mit allen Gruppen in der
Spalte „Gruppen“. Ansible führt die Variablen aller Einträge eines Hosts
zusammen; steht dieselbe Variable an mehreren Stellen, gilt die zuletzt in der
Datei gelesene. Genau diesen Wert zeigt die Zelle; ist er anderswo abweichend
gesetzt, ist die Zelle markiert und der Tooltip nennt die Stellen. Eine
Änderung wird dort eingetragen, wo der geltende Wert steht. Neue
Gruppenmitgliedschaften entstehen als leerer Eintrag; wird eine Gruppe
entfernt, deren Eintrag geltende Werte trug, ziehen diese zum letzten
verbleibenden Eintrag um, damit Ansible weiterhin dasselbe sieht.

Gruppenvariablen und die Gruppenstruktur selbst bleiben dem Texteditor
vorbehalten. INI-Inventories und Inventory-Verzeichnisse lassen sich nur als
Text bearbeiten.

**known_hosts gleich mit:** Werden Hosts gelöscht, umbenannt oder bekommen
sie eine andere Adresse, fragt die Seite nach dem Speichern, ob die alten
Einträge aus `known_hosts` entfernt werden sollen. Für neue Hosts (und solche
mit neuer Adresse) öffnet sich anschließend der Dialog zum Abrufen der
Schlüssel mit Verbindungstest – siehe **Hostschlüssel**.

### Hostschlüssel

Pflegt die `known_hosts`-Datei des Benutzers, unter dem der Dienst und damit
Ansible läuft (Vorgabe `~/.ssh/known_hosts`, also `/root/.ssh/known_hosts`).
Jeder Inventory-Host steht mit der Adresse, unter der SSH ihn sucht:
`ansible_host` (sonst der Inventory-Name), bei einem anderen Port als 22 in
der Form `[adresse]:port`. Gehashte Einträge (`HashKnownHosts yes`) werden
erkannt.

* **Status:** bekannt, fehlt, kein SSH (`ansible_connection: local` u. ä.) oder
  Vorlage (Adresse enthält Jinja und lässt sich nicht auswerten).
* **Schlüssel abrufen** – einzeln, für die angehakten oder **alle fehlenden**:
  `ssh-keyscan` holt die Schlüssel, angezeigt werden die Fingerabdrücke.
  Erst nach Bestätigung wird eingetragen, danach testet `ansible -m ping`
  die Verbindung (wer nur `editor` ist, aber nicht starten darf, bekommt nur
  das Eintragen). Zum Vergleich auf dem Gerät:
  `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`.
* **Geänderter Schlüssel:** wird rot als GEÄNDERT mit altem und neuem
  Fingerabdruck gezeigt und lässt sich nur nach ausdrücklicher Bestätigung
  ersetzen. Normal nach Neuinstallation oder Gerätetausch – ohne erklärbaren
  Grund ein Warnzeichen.
* **Verbindung testen** ohne etwas einzutragen.
* **Entfernen** – pro Host, und unter **Verwaist** alle Einträge, die zu keinem
  Inventory-Host mehr passen (meist Geräte, die es nicht mehr gibt).
  Adressen, die ein anderer Host noch nutzt, bleiben immer stehen.

Vor jeder Änderung wird die Datei nach `state/backups/known_hosts/`
gesichert (die letzten 30), geschrieben wird atomar mit den bisherigen
Rechten. Neue Einträge werden gehasht, wenn die Datei überwiegend gehasht ist
(`ssh.hash_hosts` in der `config.yaml`). Steht in der `ansible.cfg`
`host_key_checking = False`, weist die Seite darauf hin: dann prüft Ansible
die Schlüssel gar nicht.

Nötig ist `ssh-keyscan` (Paket `openssh-client`, auf einem Ansible-Controller
praktisch immer vorhanden).

### Playbooks & Texte

Editor mit Syntaxhervorhebung für Playbooks, `inventory.yaml`, `group_vars`,
`host_vars` und `ansible.cfg`. Beim Speichern passiert der Reihe nach:

1. **Prüfen** – YAML wird geparst (auch doppelte Schlüssel werden gemeldet,
   die YAML stillschweigend überschreibt), Playbooks zusätzlich mit
   `ansible-playbook --syntax-check`, das Inventory mit `ansible-inventory`.
   Geprüft wird gegen eine temporäre Datei; schlägt die Prüfung fehl, bleibt
   die Originaldatei unangetastet.
2. **Sichern** – eine Kopie mit Zeitstempel unter `state/backups/`.
3. **Schreiben** – atomar, mit Erhalt von Rechten und Eigentümer.
4. **Committen** – ein Git-Commit mit dem angemeldeten Benutzer als Autor.

Über die Leiste erreichbar: Historie (Commits der Datei mit Diff und
„Fassung laden"), Sicherungskopien und eine reine Prüfung ohne Speichern.
Hat jemand anderes die Datei zwischenzeitlich geändert, wird das erkannt und
die Entscheidung abgefragt, statt die fremde Änderung zu überschreiben.

### Dateien

Der Unterordner mit Konfigurationsdateien und Daten (`paths.data_dir`), von
dem aus sich das ganze Ansible-Verzeichnis durchsehen lässt.

`paths.data_dir` ist dabei **nur der Startpunkt dieser Ansicht** – der Ordner,
in dem man ohnehin meistens landet. Playbooks, Inventory und Läufe hängen
nicht daran. Gibt es keinen solchen Unterordner, `"."` eintragen; dann
beginnt die Ansicht direkt im Ansible-Verzeichnis. Textdateien lassen
sich bearbeiten (mit derselben Prüf- und Sicherungslogik), beliebige Dateien
herunter- und hochladen (auch per Drag & Drop), Ordner als ZIP herunterladen,
umbenennen, löschen und anlegen.

**Neue Dateien** legt „Neue Datei" an, neue Playbooks „Neues Playbook" in
**Playbooks & Texte** – wahlweise mit einer kleinen Vorlage. Eine vorhandene
Datei wird dabei nie überschrieben.

**Verschieben** geht auf drei Wegen: eine Zeile in **Dateien** auf einen Ordner
(oder in der Pfadleiste oben) ziehen, ein Playbook in **Playbooks & Texte** auf
eine Ordnerüberschrift ziehen, oder dort „Verschieben" für das geöffnete
Playbook. Im Dialog lässt sich auch gleich ein neuer Zielordner anlegen.

**Verschieben und Umbenennen** ziehen alles nach, was auf die Datei oder den
Ordner verweist. Vor dem Ausführen zeigt eine Vorschau, was sich ändert:

* **Verwaltete Cron-Jobs**, die das Playbook aufrufen, bekommen den neuen Pfad.
  Zeitplan und Optionen bleiben, wie sie sind.
* **`import_playbook`-Verweise** in anderen Playbooks werden umgeschrieben –
  und auch die Verweise *im* verschobenen Playbook, denn Ansible löst sie
  relativ zum Playbook auf. Kommentare und Anführungszeichen bleiben erhalten.
* **Eigene crontab-Zeilen** außerhalb des verwalteten Blocks werden nur
  gemeldet, nie verändert.
* **Ordner neben dem Playbook** (`roles/`, `files/`, `templates/` …) sucht
  Ansible ebenfalls relativ zum Playbook. Nutzt ein Playbook sie, gibt es eine
  Warnung – mitverschieben lassen sie sich nicht automatisch.

Ausgeführt wird transaktional: verschieben, Verweise umschreiben, alle
betroffenen Playbooks mit `--syntax-check` prüfen. Scheitert die Prüfung –
etwa weil eine Rolle am neuen Ort nicht gefunden wird –, wird alles
zurückgenommen; auf Wunsch lässt sich der Umzug trotzdem erzwingen. Erst danach
wird die crontab angepasst, und alles landet in einem gemeinsamen Git-Commit.
Inventory und Daten-/Konfigordner lassen sich nicht verschieben, weil ihr Pfad
in der `config.yaml` steht.

Alle Pfade sind fest auf das Ansible-Verzeichnis begrenzt: `..`, absolute
Pfade und Verweise, die nach draußen zeigen, werden abgewiesen. Das
`.git`-Verzeichnis ist gesperrt.

### Zeitplan (Cron)

Siehe nächster Abschnitt.

### Verwaltung

Zustand (Pfade, Ansible, Git, Läufe), Benutzer, API-Tokens, das Audit-Protokoll
und die Änderung des eigenen Passworts.

---

## Geplante Läufe (Cron)

Die Jobs stehen in der crontab von **root**, in einem klar markierten Block:

```crontab
# >>> ansible-web verwaltet - nicht per Hand bearbeiten >>>
# ansible-web: id=9151b924 name='Nächtlicher Deploy' enabled=true
30 2 * * 1-5 /root/ansible-web/bin/ansible-web-run --playbook deploy-app.yml \
    --name 'Nächtlicher Deploy' --limit webservers --tags deploy \
    >> /root/ansible-web/state/cron.log 2>&1
# <<< ansible-web verwaltet <<<
```

Alles außerhalb dieses Blocks – andere Cron-Jobs, `MAILTO`, Kommentare –
bleibt unangetastet und wird in der Oberfläche nur angezeigt. Vor jeder
Änderung wird die bisherige crontab unter `state/crontab-backups/` gesichert.

Die Zeilen rufen den Client `bin/ansible-web-run` auf. Der meldet den Lauf beim
Dienst an, gibt die Ausgabe weiterhin auf stdout aus (die gewohnte Cron-Mail
enthält also alles) und endet mit dem Rückgabecode von `ansible-playbook`.
Dadurch erscheint jeder geplante Lauf mit Host-Status, Schritten und Protokoll
in der Historie.

**Wenn der Dienst gerade nicht läuft**, ruft der Client `ansible-playbook`
direkt auf. Der Termin fällt also nicht aus. Der Lauf wird dabei vollständig
mitgeschrieben und taucht beim nächsten Start des Dienstes in der Historie auf,
gekennzeichnet als „Notbetrieb". Abschalten lässt sich das mit `--no-fallback`.

### Bestehende Cron-Zeilen übernehmen

Vorhandene Ansible-Zeilen in der crontab erkennt die Oberfläche und bietet
„übernehmen" an. Dabei wird Zeitplan, Playbook, `--limit`, Tags und Optionen
aus der Zeile gelesen, die Zeile aus ihrer bisherigen Position entfernt und als
verwalteter Job neu geschrieben. Inhaltlich ändert sich nichts – der Lauf wird
künftig nur zusätzlich protokolliert.

Zeilen, aus denen sich kein Playbook ablesen lässt (etwa `ansible … -m ping`),
werden angezeigt, aber nicht zur Übernahme angeboten; solche Jobs legt man
besser von Hand neu an.

### Zeitplan

Der Zeitplan nimmt die übliche Cron-Schreibweise und die Kürzel `@daily`,
`@hourly`, `@weekly`, `@monthly`, `@yearly`, `@reboot`. Er wird beim Eingeben
geprüft, in Worte übersetzt („montags bis freitags um 02:30") und die nächsten
Termine werden angezeigt.

Wer lieber direkt schreibt: unter **crontab im Rohtext** lässt sich die ganze
Datei bearbeiten – mit Prüfung und Sicherungskopie.

---

## Rollen und Rechte

| Rolle | Darf |
|---|---|
| `viewer` | alles ansehen: Läufe, Protokolle, Dateien, Inventory, Zeitplan |
| `operator` | zusätzlich Playbooks starten und abbrechen, Verbindungen testen |
| `editor` | zusätzlich Dateien, Playbooks und Inventory ändern, hochladen, löschen, committen, Hostschlüssel pflegen |
| `admin` | zusätzlich Cron-Jobs, Benutzer, Tokens und das Audit-Protokoll |

Jede Aktion landet im Audit-Protokoll (`state/audit.ndjson`): wer, wann, was,
mit Erfolg oder nicht – abgewiesene Zugriffe eingeschlossen.

---

## Sicherheit

Dieses Werkzeug führt Playbooks als **root** aus. Wer Zugang zur Oberfläche
hat, hat damit faktisch Root-Rechte auf dem Controller und allen verwalteten
Hosts. Entsprechend:

* **Nicht ungeschützt ins Internet stellen.** Die Vorgabe ist `127.0.0.1`.
  Sobald der Dienst über das Netz erreichbar ist, gehört HTTPS eingeschaltet
  (`server.tls.enabled`), sonst gehen Passwörter im Klartext über die Leitung –
  auch im eigenen LAN.
* **Passwörter** werden mit PBKDF2-SHA256 (210.000 Runden) gespeichert,
  niemals im Klartext. Wiederholte Fehlversuche werden pro IP und pro
  Benutzername gebremst.
* **Sitzungen** liegen serverseitig, das Cookie ist `HttpOnly` und
  `SameSite=Lax`. Schreibende Zugriffe verlangen zusätzlich ein
  CSRF-Merkmal im HTTP-Header – bewusst nicht aus dem Cookie, denn das
  schickt der Browser auch bei Anfragen von fremden Seiten mit.
* **WebSocket-Verbindungen** werden angemeldet und ihre Herkunft geprüft.
* **Dateizugriffe** sind fest auf das Ansible-Verzeichnis begrenzt.
* **Geheimnisse** (`state/auth.json`, `state/client.json`, `config.yaml`)
  haben die Rechte 0600.

Was das Werkzeug **nicht** leistet: es prüft nicht, ob ein Playbook sinnvoll
ist. Ein Operator, der ein Playbook starten darf, kann alles tun, was dieses
Playbook tut.

---

## Verzeichnisse und Dateien

```
/root/ansible-web/
├── app/                      Anwendung (Python)
├── callback_plugins/
│   └── ansible_web_events.py Callback für die Live-Ereignisse
├── bin/
│   ├── ansible-web-serve     startet den Dienst
│   ├── ansible-web-run       Client für die Cron-Zeilen
│   └── ansible-web-admin     Benutzer und Tokens von der Kommandozeile
├── deploy/                   systemd-Unit, supervisord, nginx-Beispiel
├── static/                   Oberfläche (ohne Build-Schritt, nichts aus dem Netz)
├── config.example.yaml       kommentierte Vorlage
├── config.yaml               die eigene Konfiguration (0600)
├── requirements.txt
├── setup.sh
└── venv/                     eigene Python-Umgebung

<state_dir>/                  voreingestellt /root/ansible-web/state
├── runs/<lauf-id>/           meta.json, events.ndjson, output.log, command.txt
├── backups/<pfad>/<stempel>  Sicherungskopien geänderter Dateien
├── tls/                      Zertifikat und Schlüssel (0700, Schlüssel 0600)
├── crontab-backups/          crontab vor jeder Änderung
├── cron-vars/                Zusatzvariablen geplanter Jobs
├── auth.json                 Benutzer und Token-Hashes (0600)
├── sessions.json             offene Sitzungen (0600)
├── client.json               Zugangsdaten des Cron-Clients (0600)
├── audit.ndjson              Audit-Protokoll
└── cron.log                  gesammelte Ausgabe der Cron-Läufe
```

Das Zustandsverzeichnis sollte **nicht** im Ansible-Verzeichnis liegen – sonst
landen Protokolle und Sicherungen in Git.

---

## Konfiguration

Alle Einstellungen stehen kommentiert in `config.example.yaml`. Die häufigsten:

| Einstellung | Bedeutung |
|---|---|
| `server.host` / `server.port` | Adresse, auf der gelauscht wird |
| `server.tls.enabled` | HTTPS direkt im Dienst |
| `server.tls.hostnames` | weitere Namen/Adressen fürs Zertifikat |
| `server.tls.cert_file` / `key_file` | eigenes Zertifikat statt selbstsigniert |
| `paths.ansible_dir` | Verzeichnis mit den Playbooks |
| `paths.inventory` | Inventory-Datei oder -Verzeichnis |
| `paths.data_dir` | Startordner der Ansicht „Dateien" (`"."` = Ansible-Verzeichnis) |
| `discovery.playbook_globs` | wo nach Playbooks gesucht wird |
| `run.max_concurrent` | wie viele Läufe gleichzeitig (Vorgabe 1, Rest wartet) |
| `run.keep_runs` | wie viele Läufe aufbewahrt werden |
| `run.vault_password_file` | Datei mit dem Vault-Passwort |
| `run.extra_env` | zusätzliche Umgebungsvariablen für jeden Lauf |
| `files.max_upload_bytes` | Obergrenze für Uploads |
| `git.enabled` / `git.push` | Git-Anbindung, automatisches Pushen |
| `ssh.known_hosts` | welche known_hosts-Datei gepflegt wird |
| `ssh.hash_hosts` | neue Einträge hashen: `auto`, `true`, `false` |

Die `config.yaml` wird nur gelesen, nie zurückgeschrieben – Kommentare bleiben
erhalten. Nach einer Änderung den Dienst neu starten.

**Vault:** Playbooks, die ein Passwort abfragen würden (`--ask-vault-pass`,
`vars_prompt`, `--ask-become-pass`), können hier nicht laufen – die Eingabe ist
absichtlich auf `/dev/null` gelegt, damit ein Lauf nicht unbemerkt hängt.
Stattdessen `run.vault_password_file` setzen oder mit SSH-Schlüsseln und
passwortlosem `become` arbeiten.

---

## Betrieb

**Welcher Stand läuft?** Unten in der Seitenleiste steht Version und Commit,
Einzelheiten dazu unter **Verwaltung → Zustand**: Commit mit Link ins
Repository, Datum, Betreff und ein Hinweis, falls verfolgte Dateien lokal
geändert wurden. Auf der Kommandozeile:

```bash
./bin/ansible-web-admin version
```

Ob es etwas Neueres gibt, beantwortet `git fetch && git log --oneline HEAD..origin/main`
im Installationsverzeichnis.

**Protokolle des Dienstes:** `journalctl -u ansible-web -f` (systemd) bzw.
`/var/log/ansible-web.log` (supervisord).

**Sichern:** es genügt, `config.yaml` und das Zustandsverzeichnis zu sichern.
Das Ansible-Verzeichnis selbst liegt ohnehin in Git.

**Aktualisieren.** Wurde die Anwendung mit `git clone` geholt, sind es drei
Schritte:

```bash
cd /root/ansible-web && git pull
```

```bash
./setup.sh --no-venv
```

```bash
systemctl restart ansible-web
```

`git pull` fasst `config.yaml` und `state/` nicht an – beide stehen in der
`.gitignore`, die eigene Konfiguration und alle Läufe bleiben also erhalten.
`setup.sh --no-venv` benutzt das vorhandene venv weiter und gleicht nur die
Abhängigkeiten ab. Der Neustart lädt den neuen Stand und frischt dabei
`state/client.json` für die Cron-Jobs auf.

Zwei Dinge, die dabei auffallen können:

* **Neue Einstellungen** erscheinen nicht von selbst in der eigenen
  `config.yaml` – sie greifen mit ihrem Vorgabewert. Was dazugekommen ist,
  zeigt `git diff HEAD@{1} HEAD -- config.example.yaml`.
* **Lokal geänderte Dateien** lassen `git pull` stehenbleiben. `git status`
  zeigt welche; mit `git stash` beiseitelegen, aktualisieren, danach
  `git stash pop`. Änderungen an Playbooks oder Inventory betrifft das nicht,
  die liegen in einem anderen Verzeichnis.

Ohne Git: das neue Verzeichnis entpacken, `config.yaml` und `state/`
hinüberkopieren, dann ebenfalls `./setup.sh --no-venv` und neu starten.

**Aufräumen** geschieht von selbst: alte Läufe werden nach `run.keep_runs`
entfernt, Sicherungskopien nach `files.keep_backups`, crontab-Sicherungen nach
40 Ständen.

**Beim Neustart** laufende Playbooks: Ansible-Prozesse bekommen ein SIGTERM.
Ein Lauf, der dadurch abbricht, wird als „unterbrochen" gekennzeichnet – was
bis dahin passiert ist, steht im Protokoll, aber der tatsächliche Zustand der
Hosts ist dann offen und sollte geprüft werden.

---

## Fehlersuche

**Die Live-Ansicht bleibt leer, das Protokoll kommt erst am Ende.**
Ein Reverse Proxy reicht die WebSocket-Verbindung nicht durch. Die drei
Upgrade-Header aus `deploy/nginx-ansible-web.conf` fehlen.

**„crontab wurde nicht gefunden".**
Im Container ist kein cron installiert. Alles andere funktioniert weiter, nur
der Zeitplan-Bereich nicht.

**Playbooks tauchen nicht in der Liste auf.**
Was gesucht wurde, steht in der leeren Liste unter **Playbook starten**, und
auf der Kommandozeile zeigt es `./bin/ansible-web-admin pruefen`. Gesucht wird
nach `discovery.playbook_globs` relativ zu `ansible_dir` – ab Werk im
Verzeichnis selbst und eine Ebene darunter. Liegen die Playbooks tiefer, ein
Muster wie `"*/*/*.yml"` ergänzen. Als Playbook gilt eine YAML-Datei, die eine
Liste von Plays enthält (`hosts:` oder `import_playbook:`); Dateien mit
YAML-Fehlern werden trotzdem angezeigt, damit man sie reparieren kann.
Übersprungen werden die Ordner aus `discovery.exclude_dirs` (`roles`,
`group_vars`, …) und der Daten-/Konfigordner.

**„Inventory nicht lesbar".**
Was die Oberfläche anzeigt, ist die Ausgabe von `ansible-inventory` selbst.
Zum Gegenprüfen: `cd /root/ansible && ansible-inventory -i inventory.yaml --list`.

**Ein Lauf hängt ohne Ausgabe.**
Vermutlich wartet das Playbook auf eine Eingabe (`vars_prompt`,
`--ask-vault-pass`). Den Lauf abbrechen und das Playbook so umstellen, dass es
ohne Rückfrage auskommt.

**Der Browser warnt vor dem Zertifikat.**
Bei einem selbstsignierten Zertifikat ist das normal. Fingerabdruck unter
**Verwaltung → Zustand** mit dem im Browser vergleichen, dann die Ausnahme
bestätigen. Wer die Warnung loswerden will, hinterlegt unter
`server.tls.cert_file` ein Zertifikat aus der eigenen PKI.

**„Dieses Zertifikat gilt nicht für diesen Namen".**
Die Seite wurde unter einem Namen aufgerufen, der nicht im Zertifikat steht.
Den Namen unter `server.tls.hostnames` eintragen, die Datei unter
`<state_dir>/tls/` löschen und den Dienst neu starten.

**Geplante Läufe melden „certificate verify failed".**
Das Zertifikat wurde erneuert, der Cron-Client hat aber noch den alten Stand.
Dienst einmal neu starten – dabei wird `state/client.json` aufgefrischt.

**`status=200/CHDIR` beim Start durch systemd.**
Die Unit zeigt auf ein Verzeichnis, das es nicht gibt. In neueren Fassungen
steht der Pfad nur noch in `ExecStart`; ältere hatten ihn zusätzlich in
`WorkingDirectory` und `Environment`. Am einfachsten die mitgelieferte Unit
neu kopieren und dort den einen Pfad setzen.

**Niemand kommt mehr hinein.**
`./bin/ansible-web-admin passwort-setzen admin` auf dem Controller.

**Ein geplanter Lauf fehlt in der Historie.**
In `state/cron.log` nachsehen. Steht dort „Webinterface nicht erreichbar", lief
der Job im Notbetrieb – er erscheint, sobald der Dienst wieder startet.
