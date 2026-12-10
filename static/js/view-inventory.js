/* Inventory als Tabelle: Hosts als Zeilen, ihre Variablen als Spalten. */
"use strict";

(function (AW) {
  const { h, icon, toast, modal, confirmDialog, promptDialog, API, fail } = AW;

  const TYPE_LABELS = { str: "Text", int: "Ganzzahl", float: "Kommazahl", bool: "Wahrheitswert",
                        list: "Liste", dict: "Mapping", null: "leer" };

  AW.views.inventory = {
    label: "Inventory", title: "Inventory", cap: "inventory.view",

    async mount(container) {
      const canWrite = AW.can("files.write");
      let data = null;
      let edits = new Map();         // Zeilenschluessel -> { name, group, set, deleted }
      let added = [];                // neue Zeilen
      let extraColumns = [];         // in der Oberflaeche ergaenzte Spalten
      let removedColumns = new Set();
      let sort = { col: null, dir: 1 };
      let filter = "";
      let newId = 0;

      const tableHost = h("div", {});
      const statusHost = h("div", {});
      const saveButton = h("button", { class: "primary", onclick: () => save() }, icon("save"), "Speichern");
      const discardButton = h("button", { onclick: () => discard() }, "Verwerfen");
      const search = h("input", { type: "search", placeholder: "Host, Gruppe oder Wert suchen …",
        oninput: AW.debounce(() => { filter = search.value.toLowerCase().trim(); render(); }, 150) });

      /* -- Zustand ------------------------------------------------------ */

      function columns() {
        return data.columns.filter((c) => !removedColumns.has(c))
          .concat(extraColumns.filter((c) => !removedColumns.has(c)));
      }

      function editOf(row) {
        if (!edits.has(row.key)) edits.set(row.key, { name: row.name, groups: row.groups.slice(), set: {}, deleted: false });
        return edits.get(row.key);
      }

      function cellText(row, col) {
        if (row.isNew) return row.set[col] !== undefined ? row.set[col] : "";
        const edit = edits.get(row.key);
        if (edit && edit.set[col] !== undefined) return edit.set[col];
        return row.cells[col] ? row.cells[col].text : "";
      }

      function isCellDirty(row, col) {
        if (row.isNew) return !!row.set[col];
        const edit = edits.get(row.key);
        if (!edit || edit.set[col] === undefined) return false;
        return edit.set[col] !== (row.cells[col] ? row.cells[col].text : "");
      }

      function changeList() {
        const out = [];
        for (const row of data.rows) {
          const edit = edits.get(row.key);
          const removed = Array.from(removedColumns).filter((c) => row.cells[c]);
          if (!edit && !removed.length) continue;
          const change = { key: row.key, name: (edit ? edit.name : row.name).trim(),
                           groups: edit ? edit.groups : row.groups, set: {} };
          if (edit && edit.deleted) { change.deleted = true; out.push(change); continue; }
          if (edit) {
            for (const [col, value] of Object.entries(edit.set)) {
              if (removedColumns.has(col)) continue;
              if (value !== (row.cells[col] ? row.cells[col].text : "")) change.set[col] = value;
            }
          }
          for (const col of removed) change.set[col] = "";
          const changed = Object.keys(change.set).length || change.name !== row.name ||
                          !sameGroups(change.groups, row.groups);
          if (changed) out.push(change);
        }
        for (const row of added) {
          const set = {};
          for (const [col, value] of Object.entries(row.set)) {
            if (value && !removedColumns.has(col)) set[col] = value;
          }
          out.push({ key: null, name: row.name.trim(), groups: row.groups, set });
        }
        return out;
      }

      function sameGroups(a, b) {
        return a.length === b.length && a.every((g) => b.includes(g));
      }

      function updateButtons() {
        const count = data ? changeList().length : 0;
        saveButton.disabled = !count || !canWrite;
        discardButton.disabled = !count;
        AW.mount(saveButton, icon("save"), count ? "Speichern (" + count + ")" : "Speichern");
        window.onbeforeunload = count ? () => "Ungespeicherte Änderungen" : null;
      }

      /* -- Darstellung -------------------------------------------------- */

      function sortValue(row, col) {
        if (col === "__host") return (edits.get(row.key) || row).name || "";
        if (col === "__group") return ((edits.get(row.key) || row).groups || []).join(", ");
        return cellText(row, col);
      }

      function compare(a, b) {
        const x = sortValue(a, sort.col), y = sortValue(b, sort.col);
        const nx = Number(x), ny = Number(y);
        if (x !== "" && y !== "" && !isNaN(nx) && !isNaN(ny)) return (nx - ny) * sort.dir;
        return String(x).localeCompare(String(y), "de", { numeric: true }) * sort.dir;
      }

      function matches(row, cols) {
        if (!filter) return true;
        const parts = [sortValue(row, "__host"), sortValue(row, "__group")]
          .concat(cols.map((c) => cellText(row, c)));
        return parts.join(" ").toLowerCase().includes(filter);
      }

      function headerCell(label, key, extra) {
        const active = sort.col === key;
        return h("th", { class: active ? "sorted" : "" },
          h("span", { class: "th-label", title: "Sortieren", onclick: () => {
            sort = { col: key, dir: active ? -sort.dir : 1 }; render();
          } }, label, active ? (sort.dir > 0 ? " ▲" : " ▼") : ""),
          extra || null);
      }

      function render() {
        if (!data) return;
        const cols = columns();
        const groupNames = data.groups.map((g) => g.name);
        const rows = data.rows.map((r) => r).concat(added);
        let visible = rows.filter((r) => matches(r, cols));
        if (sort.col) visible = visible.slice().sort(compare);

        const head = [
          headerCell("Host", "__host"),
          headerCell("Gruppen", "__group"),
          ...cols.map((col) => headerCell(col, col, canWrite
            ? h("button", { class: "th-menu", title: "Spalte umbenennen oder entfernen",
                            onclick: () => columnMenu(col) }, "⋯")
            : null)),
          h("th", {}),
        ];

        const body = visible.map((row) => {
          const edit = row.isNew ? row : edits.get(row.key);
          const deleted = !!(edit && edit.deleted);
          const name = edit ? edit.name : row.name;
          const groups = (edit ? edit.groups : row.groups) || [];
          const nameInput = h("input", { type: "text", value: name, disabled: !canWrite || deleted,
            class: "inv-name" + ((!row.isNew && name !== row.name) ? " dirty" : ""),
            oninput: (event) => {
              (row.isNew ? row : editOf(row)).name = event.target.value;
              event.target.classList.toggle("dirty", !row.isNew && event.target.value !== row.name);
              updateButtons();
            } });
          const groupButton = h("button", {
            class: "inv-groups" + ((!row.isNew && !sameGroups(groups, row.groups)) ? " dirty" : ""),
            disabled: !canWrite || deleted,
            title: groups.length > 1
              ? "In " + groups.length + " Gruppen. Ansible führt die Variablen aller Einträge zusammen."
              : "Gruppen ändern",
            onclick: () => groupDialog(row),
          }, groups.length ? groups.join(", ") : "– keine –");
          const cells = cols.map((col) => {
            const meta = !row.isNew && row.cells[col];
            const type = meta ? meta.type : null;
            const conflict = meta && meta.conflict;
            const input = h("input", { type: "text", value: cellText(row, col),
              disabled: !canWrite || deleted,
              class: "t-" + (type || "neu") + (isCellDirty(row, col) ? " dirty" : "") +
                     (conflict ? " conflict" : ""),
              title: (type
                ? "Ansible liest das als: " + (TYPE_LABELS[type] || type) +
                  (meta.complex ? " (mehrzeilig in der Datei – wird beim Ändern einzeilig)" : "")
                : "Leer = Variable nicht gesetzt") +
                (conflict
                  ? "\n\nMehrfach gesetzt. Es gilt der Wert aus „" + conflict.used_from +
                    "“; anders gesetzt in: " + conflict.overridden.join(", ") +
                    ". Eine Änderung hier wird dort eingetragen, wo der geltende Wert steht."
                  : ""),
              oninput: (event) => {
                if (row.isNew) row.set[col] = event.target.value;
                else editOf(row).set[col] = event.target.value;
                event.target.classList.toggle("dirty", isCellDirty(row, col));
                updateButtons();
              } });
            return h("td", {}, input);
          });

          const action = canWrite ? h("td", { class: "inv-act" },
            deleted
              ? h("button", { class: "small ghost", title: "Löschen zurücknehmen",
                  onclick: () => { editOf(row).deleted = false; render(); updateButtons(); } }, "zurück")
              : h("button", { class: "small ghost", title: row.isNew ? "Neue Zeile verwerfen" : "Host löschen",
                  onclick: () => {
                    if (row.isNew) added = added.filter((r) => r !== row);
                    else editOf(row).deleted = true;
                    render(); updateButtons();
                  } }, icon("trash", 13))) : h("td", {});

          return h("tr", { class: (deleted ? "deleted" : "") + (row.isNew ? " new" : "") },
            h("td", { class: "inv-host" }, nameInput),
            h("td", { class: "inv-group" }, groupButton),
            cells, action);
        });

        AW.mount(tableHost,
          h("div", { class: "inv-wrap" },
            h("table", { class: "inv-table" },
              h("thead", {}, h("tr", {}, head)),
              h("tbody", {}, body.length ? body
                : h("tr", {}, h("td", { colspan: String(cols.length + 3) },
                    AW.emptyState(filter ? "Nichts gefunden." : "Keine Hosts.")))))),
          h("div", { class: "inv-legend tiny faint" },
            h("span", {}, visible.length + " von " + rows.length + " Hosts"),
            ...["str", "int", "bool", "list"].map((t) =>
              h("span", { class: "t-" + t }, "■ " + TYPE_LABELS[t])),
            h("span", { text: "· Zelle leeren entfernt die Variable · Werte sind YAML wie in der Datei" })));
        updateButtons();
      }

      /* -- Aktionen ----------------------------------------------------- */

      async function columnMenu(col) {
        const nameInput = h("input", { type: "text", value: col });
        modal({
          title: "Spalte „" + col + "“", width: "460px",
          body: h("div", {},
            h("div", { class: "field" }, h("label", { text: "Umbenennen in" }), nameInput,
              h("div", { class: "hint", text: "Benennt die Variable bei allen Hosts um, die sie haben." }))),
          buttons: [
            { label: "Spalte entfernen", class: "danger", onClick: async (close) => {
              const ok = await confirmDialog({ title: "Spalte entfernen?",
                body: "Die Variable „" + col + "“ wird bei allen Hosts gelöscht.",
                confirmLabel: "Entfernen", danger: true });
              if (!ok) return;
              removedColumns.add(col);
              close(); render();
            } },
            { label: "Umbenennen", class: "primary", onClick: (close) => {
              const target = nameInput.value.trim();
              if (!target || target === col) { close(); return; }
              if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(target)) {
                toast("Variablennamen: Buchstaben, Ziffern, Unterstrich; nicht mit einer Ziffer beginnen", "warn");
                return;
              }
              for (const row of data.rows) {
                const value = cellText(row, col);
                if (value === "") continue;
                editOf(row).set[target] = value;
              }
              for (const row of added) {
                if (row.set[col]) row.set[target] = row.set[col];
              }
              if (!data.columns.includes(target) && !extraColumns.includes(target)) extraColumns.push(target);
              removedColumns.add(col);
              close(); render();
            } },
          ],
        });
      }

      function groupDialog(row) {
        const current = new Set((row.isNew ? row.groups : (edits.get(row.key) || row).groups) || []);
        const boxes = data.groups.map((g) => {
          const box = h("input", { type: "checkbox", checked: current.has(g.name) });
          return { name: g.name, box, label: h("label", { class: "check" }, box,
            h("span", { class: "mono", text: g.name }),
            g.location.includes("/") ? h("span", { class: "tiny faint", text: "  " + g.location.replace(/\/children\//g, " › ") }) : null) };
        });
        modal({
          title: "Gruppen von " + ((row.isNew ? row.name : (edits.get(row.key) || row).name) || "neuem Host"),
          width: "480px",
          body: h("div", {},
            h("div", { class: "hint mb", text:
              "Ein Host kann in mehreren Gruppen stehen. Neue Mitgliedschaften werden als " +
              "leerer Eintrag angelegt; die Variablen bleiben, wo sie sind." }),
            h("div", { class: "list-scroll", style: { maxHeight: "50vh" } }, ...boxes.map((b) => b.label))),
          buttons: [
            { label: "Abbrechen", onClick: (close) => close() },
            { label: "Übernehmen", class: "primary", onClick: (close) => {
              const chosen = boxes.filter((b) => b.box.checked).map((b) => b.name);
              if (!chosen.length) { toast("Mindestens eine Gruppe auswählen", "warn"); return; }
              // Reihenfolge: bisherige zuerst, neue dahinter
              const before = row.isNew ? row.groups : (edits.get(row.key) || row).groups;
              const ordered = before.filter((g) => chosen.includes(g))
                .concat(chosen.filter((g) => !before.includes(g)));
              if (row.isNew) row.groups = ordered; else editOf(row).groups = ordered;
              close(); render();
            } },
          ],
        });
      }

      async function addColumn() {
        const name = await promptDialog({ title: "Spalte hinzufügen", label: "Variablenname",
          placeholder: "z. B. standort", hint: "Wird nur bei Hosts gesetzt, für die du einen Wert einträgst." });
        if (!name) return;
        const col = name.trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(col)) {
          toast("Variablennamen: Buchstaben, Ziffern, Unterstrich; nicht mit einer Ziffer beginnen", "warn");
          return;
        }
        removedColumns.delete(col);
        if (!data.columns.includes(col) && !extraColumns.includes(col)) extraColumns.push(col);
        render();
      }

      function addHost() {
        const groups = data.groups.filter((g) => g.name !== "all");
        added.push({ isNew: true, key: "neu-" + (++newId), name: "", set: {},
                     groups: [(groups[0] || data.groups[0]).name] });
        filter = ""; search.value = "";
        render();
        const inputs = tableHost.querySelectorAll("tr.new .inv-name");
        if (inputs.length) inputs[inputs.length - 1].focus();
      }

      async function discard() {
        const ok = await confirmDialog({ title: "Änderungen verwerfen?",
          body: "Alle ungespeicherten Änderungen an der Tabelle gehen verloren.",
          confirmLabel: "Verwerfen", danger: true });
        if (ok) load();
      }

      async function save() {
        const changes = changeList();
        if (!changes.length) return;
        const unnamed = changes.filter((c) => !c.name);
        if (unnamed.length) { toast("Neue Hosts brauchen einen Namen", "warn"); return; }
        saveButton.disabled = true;
        // Fuer known_hosts: wie waren geloeschte und geaenderte Hosts bisher
        // erreichbar? Das weiss nur das alte Inventory (Gruppenvariablen!).
        const ADDRESS_VARS = ["ansible_host", "ansible_ssh_host", "ansible_port", "ansible_ssh_port", "ansible_connection"];
        const byKey = new Map(data.rows.map((r) => [r.key, r]));
        const touched = changes.filter((c) => c.key && (c.deleted || c.name !== byKey.get(c.key).name ||
          Object.keys(c.set).some((col) => ADDRESS_VARS.includes(col)) ||
          !sameGroups(c.groups, byKey.get(c.key).groups)));
        const setupCandidates = changes.filter((c) => !c.deleted && (!c.key || touched.includes(c))).map((c) => c.name);
        let before = null;
        if (AW.can("knownhosts.write") && (touched.length || setupCandidates.length)) {
          try { before = await API.get("/api/known-hosts"); } catch (err) { before = null; }
        }
        AW.mount(statusHost, h("div", { class: "notice small" }, AW.spinner(true),
          " speichert – prüft mit ansible-inventory …"));
        try {
          const result = await API.post("/api/inventory/table", { sha256: data.sha256, changes });
          if (!result.saved) {
            const v = result.validation || {};
            AW.mount(statusHost, h("div", { class: "notice error" },
              h("strong", { text: "Nicht gespeichert – Ansible lehnt das Ergebnis ab" }),
              h("ul", {}, ...(v.messages || []).map((m) => h("li", { class: "mono small wrap-any", text: m })))));
            updateButtons();
            return;
          }
          AW.clear(statusHost);
          const bits = [];
          for (const [key, label] of [["changed", "geändert"], ["added", "neu"], ["deleted", "gelöscht"],
                                      ["renamed", "umbenannt"], ["regrouped", "Gruppen geändert"]]) {
            if (result.summary[key]) bits.push(result.summary[key] + " " + label);
          }
          toast("Inventory gespeichert: " + bits.join(", ") +
                (result.git && result.git.committed ? " (Commit " + result.git.commit + ")" : ""), "ok", 7000);
          await load();
          if (before && before.ok) await afterSave(before, touched.map((c) => byKey.get(c.key).name), setupCandidates);
        } catch (err) {
          if (err.status === 409) {
            AW.mount(statusHost, h("div", { class: "notice warn" },
              h("strong", { text: err.detail }),
              h("div", { class: "mt" }, h("button", { onclick: () => load() }, icon("refresh"),
                "Neu laden (eigene Änderungen gehen verloren)"))));
          } else {
            AW.mount(statusHost, h("div", { class: "notice error", text: err.detail || String(err) }));
          }
          updateButtons();
        }
      }

      // Nach dem Speichern: known_hosts nachziehen
      async function afterSave(before, oldNames, newNames) {
        const old = new Map(before.hosts.map((x) => [x.host, x]));
        const targets = oldNames.map((name) => old.get(name)).filter(Boolean)
          .filter((x) => x.ssh && !x.templated)
          .map((x) => ({ host: x.host, address: x.address, port: x.port }));
        if (targets.length) {
          await AW.hostKeys.offerRemoval(targets, { path: before.path,
            reason: "Gelöschte oder geänderte Hosts" });
        }
        if (!newNames.length) return;
        let now;
        try { now = await API.get("/api/known-hosts"); } catch (err) { return; }
        if (!now.ok) return;
        const missing = now.hosts.filter((x) => newNames.includes(x.host) && x.state === "missing").map((x) => x.host);
        if (!missing.length) return;
        AW.hostKeys.setupDialog(missing, {
          title: missing.length === 1 ? "Neuer Host " + missing[0] + ": Schlüssel und Verbindung"
                                      : missing.length + " neue/geänderte Hosts: Schlüssel und Verbindung",
          intro: "Für diese Hosts steht noch kein SSH-Schlüssel in known_hosts. Abrufen, Fingerabdruck " +
                 "prüfen, eintragen – danach wird die Verbindung getestet.",
        });
      }

      async function load() {
        edits = new Map(); added = []; extraColumns = []; removedColumns = new Set();
        AW.mount(tableHost, AW.spinner());
        try {
          data = await API.get("/api/inventory/table");
        } catch (err) { fail(err, "Inventory nicht lesbar"); return; }
        if (!data.ok) {
          AW.mount(tableHost, h("div", { class: "notice warn" },
            h("strong", { text: "Als Tabelle nicht bearbeitbar" }),
            h("div", { class: "small mt", text: data.error }),
            h("div", { class: "mt" }, h("a", { class: "btn", href: AW.linkTo("editor", { path: data.path }) },
              icon("file"), "Als Text bearbeiten"))));
          updateButtons();
          return;
        }
        AW.mount(statusHost, data.format_preserved ? null : h("div", { class: "notice small warn", text:
          "Die Einrückung dieser Datei ließ sich nicht exakt erkennen – beim Speichern kann sich die " +
          "Formatierung ändern. Inhalt und Kommentare bleiben erhalten." }));
        render();
      }

      AW.mount(container,
        h("div", { class: "page-head" },
          h("div", { class: "grow" },
            h("h1", { text: "Inventory" }),
            h("div", { class: "sub" }, "Hosts als Zeilen, ihre Variablen als Spalten. ",
              h("a", { href: "#", onclick: (e) => { e.preventDefault();
                if (data) AW.go("editor", { path: data.path }); } }, "Als Text bearbeiten"),
              " · ", h("a", { href: AW.linkTo("knownhosts") }, "Hostschlüssel"))),
          h("div", { class: "btn-row" },
            canWrite ? h("button", { onclick: addHost }, icon("plus"), "Host") : null,
            canWrite ? h("button", { onclick: addColumn }, icon("plus"), "Spalte") : null,
            canWrite ? discardButton : null,
            canWrite ? saveButton : null)),
        statusHost,
        h("div", { class: "card pad-0" },
          h("div", { class: "card-head" }, h("div", { style: { flex: "1", maxWidth: "360px" } }, search)),
          tableHost));

      await load();
      return () => { window.onbeforeunload = null; };
    },
  };
})(window.AW);
