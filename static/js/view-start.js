/* Playbook starten: Auswahl von Playbook, Zielen und Optionen. */
"use strict";

(function (AW) {
  const { h, icon, toast, API, fail } = AW;

  AW.views.start = {
    label: "Playbook starten", title: "Playbook starten", cap: "runs.start",

    async mount(container, route) {
      const params = route.params || {};
      let playbooks = [];
      const collapsed = new Set();   // zugeklappte Ordner in der Playbook-Liste
      let discovery = {};
      let inventory = null;
      let selectedPlaybook = params.playbook || "";
      let availableTags = [];
      let mode = params.limit ? "custom" : "all";
      const selected = new Set();
      // Schrittauswahl: Gliederung des Playbooks und die angehakten Schritte
      let outline = null;
      let outlineError = "";
      let picked = new Set();
      let pendingSelection = null;   // aus "Erneut starten" uebernommen
      // Serie: mehrere Playbooks auf einmal
      let multiMode = !!params.playbooks;
      let multi = (params.playbooks || "").split("|").filter(Boolean);
      let batchMode = params.batch_mode === "parallel" ? "parallel" : "sequential";
      let stopOnFailure = params.stop !== "0";
      try {
        const raw = sessionStorage.getItem("aw.repeatSelection");
        if (raw) {
          sessionStorage.removeItem("aw.repeatSelection");
          const stash = JSON.parse(raw);
          if (stash && stash.playbook === selectedPlaybook) pendingSelection = stash;
        }
      } catch (err) { /* ohne Speicher eben ohne Vorauswahl */ }

      /* -- Bausteine ---------------------------------------------------- */

      const playbookList = h("div", { class: "list list-scroll" });
      const playbookSearch = h("input", { type: "search", placeholder: "Playbook suchen …",
        oninput: AW.debounce(() => renderPlaybooks(), 150) });
      const targetHost = h("div", {});
      const resolvedNode = h("div", { class: "small mt" });
      const optionsHost = h("div", {});
      const previewHost = h("div", {});
      const stepsHost = h("div", {});
      const startButton = h("button", { class: "primary", onclick: () => start() },
        icon("play"), "Starten");
      const pillHost = h("div", { class: "host-pills" });
      const modeSwitch = h("div", { class: "seg small" });
      const seriesHost = h("div", {});
      const seriesCard = h("div", { class: "card", style: { marginTop: "16px", display: "none" } },
        h("h2", { class: "mb" }, icon("list", 14), " Serie"), seriesHost);

      const customLimit = h("input", { type: "text", value: params.limit || "",
        placeholder: "z. B. webservers:!web03.example.com",
        oninput: AW.debounce(() => { updateLimit(); }, 300) });

      const tagsSelect = h("select", { multiple: true, size: 5 });
      const skipTagsSelect = h("select", { multiple: true, size: 5 });
      const checkBox = h("input", { type: "checkbox", checked: params.check === "1" });
      const diffBox = h("input", { type: "checkbox", checked: params.diff === "1" });
      const forksInput = h("input", { type: "number", min: "1", max: "500",
                                      value: params.forks || "", placeholder: "Vorgabe" });
      const verbositySelect = h("select", {},
        ...[["0", "normal"], ["1", "-v"], ["2", "-vv"], ["3", "-vvv"], ["4", "-vvvv"]]
          .map(([value, label]) => h("option", { value, text: label,
            selected: String(params.verbosity || "0") === value })));
      const extraVars = AW.miniEditor({ value: "", mode: "yaml" });

      /* -- Playbooks ---------------------------------------------------- */

      function renderPlaybooks() {
        const needle = playbookSearch.value.toLowerCase().trim();
        AW.clear(playbookList);
        const visible = playbooks.filter((item) =>
          !needle || (item.path + " " + item.name).toLowerCase().includes(needle));
        if (!visible.length) {
          playbookList.appendChild(playbooks.length
            ? AW.emptyState("Kein Playbook passt zur Suche.")
            : AW.emptyState("Es wurde kein Playbook gefunden.", noPlaybooksHint()));
          return;
        }
        // Nach Ordnern gruppieren: oben das Ansible-Verzeichnis selbst,
        // darunter je Unterordner ein Abschnitt. Gibt es nur das
        // Hauptverzeichnis, bleibt die Liste ohne Zwischenueberschriften.
        const groups = new Map();
        for (const item of visible) {
          const cut = item.path.lastIndexOf("/");
          const dir = cut >= 0 ? item.path.slice(0, cut) : "";
          if (!groups.has(dir)) groups.set(dir, []);
          groups.get(dir).push(item);
        }
        const dirs = Array.from(groups.keys()).sort((a, b) =>
          a === "" ? -1 : b === "" ? 1 : a.localeCompare(b));
        const withHeads = dirs.length > 1 || (dirs.length === 1 && dirs[0] !== "");
        for (const dir of dirs) {
          const items = groups.get(dir);
          const open = needle || !collapsed.has(dir);
          if (withHeads) {
            playbookList.appendChild(h("button", {
              class: "play-head", style: { width: "100%", border: "0", cursor: "pointer",
                                           borderRadius: "0", textAlign: "left" },
              title: open ? "zuklappen" : "aufklappen",
              onclick: () => {
                if (collapsed.has(dir)) collapsed.delete(dir); else collapsed.add(dir);
                renderPlaybooks();
              },
            },
              icon(open ? "chevronD" : "chevronR", 12), icon("folder", 13),
              h("span", { class: dir ? "mono" : "", text: dir || "Hauptverzeichnis" }),
              h("div", { class: "grow" }),
              h("span", { class: "tiny faint", text: String(items.length) })));
          }
          if (!open) continue;
          for (const item of items) {
          const fileName = item.path.slice(item.path.lastIndexOf("/") + 1);
          const position = multi.indexOf(item.path);
          playbookList.appendChild(h("button", {
            class: "list-item" + ((multiMode ? position >= 0 : item.path === selectedPlaybook) ? " on" : ""),
            style: withHeads ? { paddingLeft: "22px" } : null,
            title: item.path,
            onclick: () => multiMode ? toggleMulti(item.path) : selectPlaybook(item.path),
          },
            multiMode ? h("span", { class: "multi-mark" + (position >= 0 ? " on" : ""),
                                    text: position >= 0 ? String(position + 1) : "" }) : null,
            h("div", { class: "grow" },
              h("div", { class: "t", text: fileName }),
              h("div", { class: "s", text: item.valid
                ? (item.play_count + " Play(s) · " + item.task_count + " Schritte · " + item.name)
                : "fehlerhaft: " + (item.error || "") })),
            item.valid ? null : h("span", { class: "badge failed tiny", text: "YAML-Fehler" })));
          }
        }
      }

      function noPlaybooksHint() {
        return h("div", { class: "small faint mt", style: { textAlign: "left" } },
          h("div", { class: "mb", text: "Gesucht wurde in " + (discovery.ansible_dir || "–") +
                                        " nach diesen Mustern:" }),
          h("div", { class: "mono tiny mb", text: (discovery.globs || []).join("   ") }),
          h("div", { text:
            "Als Playbook gilt eine YAML-Datei, die eine Liste von Plays enthält " +
            "(also Einträge mit hosts: oder import_playbook:). Dateien mit " +
            "YAML-Fehlern werden trotzdem aufgeführt." }),
          h("div", { class: "mt", text:
            "Liegen die Playbooks tiefer verschachtelt, in der config.yaml unter " +
            "discovery.playbook_globs ein passendes Muster ergänzen, etwa " +
            "\"*/*/*.yml\". Übersprungen werden die Ordner: " +
            (discovery.excluded || []).join(", ") + "." }));
      }

      /* -- Serie ------------------------------------------------------- */

      function renderModeSwitch() {
        AW.mount(modeSwitch,
          h("button", { class: multiMode ? "" : "on", onclick: () => setMultiMode(false) }, "Eins"),
          h("button", { class: multiMode ? "on" : "", title: "Mehrere Playbooks als Serie starten",
                        onclick: () => setMultiMode(true) }, "Mehrere"));
      }

      function setMultiMode(on) {
        if (on === multiMode) return;
        multiMode = on;
        if (on && !multi.length && selectedPlaybook) multi = [selectedPlaybook];
        if (!on && multi.length) selectPlaybook(multi[0]);
        renderAll();
      }

      function toggleMulti(path) {
        const index = multi.indexOf(path);
        if (index >= 0) multi.splice(index, 1); else multi.push(path);
        renderAll();
      }

      function renderAll() {
        renderModeSwitch();
        renderPlaybooks();
        renderSeries();
        renderOptions();
        renderSteps();
        updateStartLabel();
        updateLimit();
        refreshPreview();
      }

      function renderSeries() {
        seriesCard.style.display = multiMode ? "" : "none";
        if (!multiMode) return;
        const parallelMax = discovery.max_concurrent || 1;
        const move = (index, delta) => {
          const target = index + delta;
          if (target < 0 || target >= multi.length) return;
          [multi[index], multi[target]] = [multi[target], multi[index]];
          renderAll();
        };
        const list = multi.length
          ? h("ol", { class: "series-list" }, ...multi.map((path, index) => {
              const info = playbooks.find((item) => item.path === path);
              return h("li", {},
                h("span", { class: "series-no", text: String(index + 1) }),
                h("div", { class: "grow" },
                  h("div", { class: "mono small", text: path }),
                  info ? h("div", { class: "tiny faint", text: info.task_count + " Schritte · " + info.name }) : null),
                h("button", { class: "small ghost icon", title: "nach oben", disabled: index === 0,
                              onclick: () => move(index, -1) }, "↑"),
                h("button", { class: "small ghost icon", title: "nach unten",
                              disabled: index === multi.length - 1, onclick: () => move(index, 1) }, "↓"),
                h("button", { class: "small ghost icon", title: "aus der Serie nehmen",
                              onclick: () => toggleMulti(path) }, "×"));
            }))
          : h("div", { class: "faint small", text: "Links die Playbooks in der gewünschten Reihenfolge anklicken." });
        const radio = (value, title, sub) => h("label", { class: "check" },
          h("input", { type: "radio", name: "aw-batch-mode", checked: batchMode === value,
                       onchange: () => { batchMode = value; renderSeries(); } }),
          h("span", {}, h("span", { text: title }), h("span", { class: "lbl-sub", text: sub })));
        AW.mount(seriesHost, list,
          h("div", { class: "field mt" },
            radio("sequential", "Nacheinander",
                  "Das nächste Playbook startet erst, wenn das vorige fertig ist."),
            batchMode === "sequential"
              ? h("label", { class: "check", style: { marginLeft: "24px" } },
                  h("input", { type: "checkbox", checked: stopOnFailure,
                               onchange: (event) => { stopOnFailure = event.target.checked; } }),
                  h("span", {}, h("span", { text: "Bei einem Fehler die restlichen nicht mehr starten" }),
                    h("span", { class: "lbl-sub", text:
                      "Als Fehler zählt alles außer „erfolgreich“ – auch ein Abbruch. Unerreichbare " +
                      "optionale Hosts gelten weiter als erfolgreich." })))
              : null,
            radio("parallel", "Gleichzeitig",
                  "Alle kommen sofort in die Warteschlange; es laufen höchstens " + parallelMax +
                  " gleichzeitig (run.max_concurrent in der config.yaml)." +
                  (parallelMax < 2 ? " Bei 1 laufen sie also trotzdem nacheinander." : ""))));
      }

      async function selectPlaybook(path) {
        selectedPlaybook = path;
        renderPlaybooks();
        renderOptions();
        loadTags();
        loadOutline();
        refreshPreview();
      }

      /* -- Schrittauswahl ----------------------------------------------- */

      function allKeys() {
        const keys = [];
        for (const play of (outline && outline.plays) || []) {
          if (play.kind === "import") { keys.push(play.key); continue; }
          for (const section of play.sections) for (const item of section.items) keys.push(item.key);
        }
        return keys;
      }

      function playKeys(play) {
        if (play.kind === "import") return [play.key];
        const keys = [];
        for (const section of play.sections) for (const item of section.items) keys.push(item.key);
        return keys;
      }

      function isPartial() {
        return !!outline && picked.size < allKeys().length;
      }

      function updateStartLabel() {
        if (multiMode) {
          AW.mount(startButton, icon("play"), multi.length
            ? "Serie starten (" + multi.length + " Playbook" + (multi.length === 1 ? "" : "s") + ")"
            : "Serie starten");
          return;
        }
        const total = outline ? allKeys().length : 0;
        AW.mount(startButton, icon("play"),
          isPartial() ? "Starten (" + picked.size + " von " + total + " Schritten)" : "Starten");
      }

      async function loadOutline() {
        outline = null; outlineError = ""; picked = new Set();
        renderSteps(); updateStartLabel();
        if (!selectedPlaybook) return;
        const wanted = selectedPlaybook;
        try {
          const data = await API.get("/api/playbooks/outline?playbook=" + encodeURIComponent(wanted));
          if (wanted !== selectedPlaybook) return;
          if (!data.ok) { outlineError = data.error || "unbekannter Fehler"; renderSteps(); return; }
          outline = data;
          const keys = allKeys();
          picked = new Set(keys);
          if (pendingSelection && pendingSelection.playbook === wanted) {
            if (pendingSelection.sha256 === data.sha256) {
              picked = new Set((pendingSelection.keep || []).filter((key) => keys.includes(key)));
              toast("Schrittauswahl des früheren Laufs übernommen", "info");
            } else {
              toast("Das Playbook wurde seit dem früheren Lauf geändert – es sind wieder alle " +
                    "Schritte ausgewählt. Bitte die Auswahl prüfen.", "warn");
            }
            pendingSelection = null;
          }
        } catch (err) {
          if (wanted !== selectedPlaybook) return;
          outlineError = err.detail || String(err);
        }
        renderSteps();
        updateStartLabel();
      }

      function stepCheckbox(key) {
        return h("input", { type: "checkbox", checked: picked.has(key), style: { width: "auto" },
          onchange: (event) => {
            if (event.target.checked) picked.add(key); else picked.delete(key);
            renderSteps(); updateStartLabel();
          } });
      }

      const KIND_LABEL = { block: "Block", include: "Einbindung", role: "Rolle", task: "" };

      function renderSteps() {
        if (multiMode) {
          AW.mount(stepsHost, h("div", { class: "faint small", text:
            "Einzelne Schritte lassen sich nur auswählen, wenn ein einzelnes Playbook gestartet wird." }));
          return;
        }
        if (!selectedPlaybook) { AW.clear(stepsHost); return; }
        if (outlineError) {
          AW.mount(stepsHost, h("div", { class: "notice small", text:
            "Die Schritte lassen sich nicht einzeln auswählen: " + outlineError }));
          return;
        }
        if (!outline) { AW.mount(stepsHost, AW.spinner(true), " liest Schritte …"); return; }
        const total = allKeys().length;
        if (!total) {
          AW.mount(stepsHost, h("div", { class: "faint small",
            text: "Dieses Playbook hat keine einzeln auswählbaren Schritte." }));
          return;
        }
        const scrollBox = stepsHost.querySelector(".steps-scroll");
        const keepScroll = scrollBox ? scrollBox.scrollTop : 0;
        const setAll = (on) => { picked = new Set(on ? allKeys() : []); renderSteps(); updateStartLabel(); };
        const plays = outline.plays.map((play) => {
          const keys = playKeys(play);
          const count = keys.filter((key) => picked.has(key)).length;
          const head = h("div", { class: "steps-play" },
            play.kind === "import"
              ? stepCheckbox(play.key)
              : h("input", { type: "checkbox", style: { width: "auto" },
                  checked: count === keys.length && keys.length > 0,
                  disabled: !keys.length,
                  onchange: (event) => {
                    for (const key of keys) {
                      if (event.target.checked) picked.add(key); else picked.delete(key);
                    }
                    renderSteps(); updateStartLabel();
                  } }),
            h("strong", { text: play.name }),
            play.hosts ? h("span", { class: "faint mono tiny", text: play.hosts }) : null,
            h("div", { class: "grow" }),
            keys.length && play.kind !== "import"
              ? h("span", { class: "tiny " + (count ? "faint" : "c-changed"),
                  text: count ? count + "/" + keys.length : "wird übersprungen" })
              : null);
          if (play.kind !== "import") {
            const cb = head.querySelector("input");
            cb.indeterminate = count > 0 && count < keys.length;
          }
          const body = [];
          for (const section of play.sections || []) {
            if (play.sections.length > 1 || section.section !== "tasks") {
              body.push(h("div", { class: "steps-section", text: section.label }));
            }
            for (const item of section.items) {
              body.push(h("label", { class: "steps-item" + (picked.has(item.key) ? "" : " off") },
                stepCheckbox(item.key),
                KIND_LABEL[item.kind] ? h("span", { class: "badge tiny", text: KIND_LABEL[item.kind] }) : null,
                h("span", { class: "grow", text: item.label }),
                (item.tags || []).length
                  ? h("span", { class: "faint tiny mono", text: "[" + item.tags.join(",") + "]" }) : null));
            }
          }
          if (play.handlers) {
            body.push(h("div", { class: "tiny faint steps-note",
              text: play.handlers + " Handler – laufen wie gewohnt, wenn sie benachrichtigt werden." }));
          }
          return h("div", { class: "steps-block" }, head, ...body);
        });
        const partial = isPartial();
        AW.mount(stepsHost,
          h("div", { class: "btn-row mb small" },
            h("span", { class: partial ? "c-changed" : "faint",
              text: partial ? picked.size + " von " + total + " Schritten ausgewählt"
                            : "Alle " + total + " Schritte ausgewählt" }),
            h("div", { class: "grow" }),
            h("button", { class: "small ghost", onclick: () => setAll(true) }, "alle"),
            h("button", { class: "small ghost", onclick: () => setAll(false) }, "keine")),
          h("div", { class: "steps-scroll" }, ...plays),
          h("div", { class: "small faint steps-hint", text:
            "Rollen, Blöcke und eingebundene Dateien lassen sich nur als Ganzes wählen. " +
            "Ein Play ohne ausgewählten Schritt wird komplett übersprungen. Achtung: Spätere " +
            "Schritte verlassen sich oft auf Variablen oder Dateien aus früheren (register, " +
            "set_fact) – die müssen dann mit ausgewählt sein." }));
        const fresh = stepsHost.querySelector(".steps-scroll");
        if (fresh) fresh.scrollTop = keepScroll;
      }

      async function loadTags() {
        availableTags = [];
        if (!selectedPlaybook) { fillTagSelects(); return; }
        const local = playbooks.find((item) => item.path === selectedPlaybook);
        if (local && local.tags) availableTags = local.tags.slice();
        fillTagSelects();
        try {
          const data = await API.get("/api/playbooks/tags?playbook=" + encodeURIComponent(selectedPlaybook));
          if (data.ok) {
            const had = availableTags.length > 0;
            availableTags = data.tags;
            fillTagSelects();
            if (had !== (availableTags.length > 0)) renderOptions();
          }
        } catch (err) { /* Tags sind optional */ }
      }

      function fillTagSelects() {
        const wanted = (params.tags || "").split(",").filter(Boolean);
        const wantedSkip = (params.skip_tags || "").split(",").filter(Boolean);
        for (const [select, preset] of [[tagsSelect, wanted], [skipTagsSelect, wantedSkip]]) {
          const previous = Array.from(select.selectedOptions || []).map((o) => o.value);
          AW.clear(select);
          const keep = previous.length ? previous : preset;
          for (const tag of availableTags) {
            select.appendChild(h("option", { value: tag, text: tag, selected: keep.includes(tag) }));
          }
          if (!availableTags.length) {
            select.appendChild(h("option", { value: "", text: "(keine Tags im Playbook)", disabled: true }));
          }
        }
      }

      /* -- Ziele -------------------------------------------------------- */

      function currentLimit() {
        if (mode === "all") return "";
        if (mode === "custom") return customLimit.value.trim();
        return Array.from(selected).map((entry) => entry.split(":").slice(1).join(":")).join(",");
      }

      function renderPills() {
        AW.clear(pillHost);
        if (mode !== "pick" || !selected.size) return;
        for (const entry of Array.from(selected).sort()) {
          const [kind, ...rest] = entry.split(":");
          const name = rest.join(":");
          pillHost.appendChild(h("span", { class: "pill" },
            icon(kind === "group" ? "server" : "terminal", 11),
            h("span", { text: name }),
            h("button", { title: "Entfernen", onclick: () => {
              selected.delete(entry); renderTargets(); updateLimit();
            } }, "×")));
        }
        pillHost.appendChild(h("button", { class: "small ghost", onclick: () => {
          selected.clear(); renderTargets(); updateLimit();
        } }, "alle abwählen"));
      }

      const expanded = new Set(["all"]);

      function treeNode(node, depth) {
        const key = "group:" + node.name;
        const isSelected = selected.has(key);
        const open = expanded.has(node.name);
        const hasChildren = (node.children || []).length || (node.hosts || []).length;
        const row = h("div", { class: "tree-row" },
          hasChildren ? h("button", { class: "caret", onclick: () => {
            if (open) expanded.delete(node.name); else expanded.add(node.name);
            renderTargets();
          } }, icon(open ? "chevronD" : "chevronR", 13)) : h("span", { style: { width: "16px" } }),
          node.name === "all" ? null : h("input", { type: "checkbox", checked: isSelected,
            style: { width: "auto" },
            onchange: (event) => {
              if (event.target.checked) selected.add(key); else selected.delete(key);
              updateLimit(); renderPills();
            } }),
          h("label", { class: "name" }, icon("server", 13),
            h("span", { text: node.name === "all" ? "all (ganzes Inventory)" : node.name }),
            h("span", { class: "count", text: "(" + node.host_count + ")" })));
        const children = [];
        if (open) {
          for (const child of node.children || []) children.push(treeNode(child, depth + 1));
          for (const host of node.hosts || []) {
            const hostKey = "host:" + host;
            children.push(h("div", { class: "tree-row" },
              h("span", { style: { width: "16px" } }),
              h("input", { type: "checkbox", checked: selected.has(hostKey), style: { width: "auto" },
                onchange: (event) => {
                  if (event.target.checked) selected.add(hostKey); else selected.delete(hostKey);
                  updateLimit(); renderPills();
                } }),
              h("label", { class: "name" }, icon("terminal", 12),
                h("span", { class: "mono", text: host }))));
          }
        }
        return h("div", {}, row,
          children.length ? h("div", { class: "tree-node" }, children) : null);
      }

      function renderTargets() {
        const modeButtons = h("div", { class: "seg" },
          ...[["all", "Ganzes Inventory"], ["pick", "Gruppen & Hosts"], ["custom", "Eigener Ausdruck"]]
            .map(([value, label]) => h("button", {
              class: mode === value ? "on" : "",
              onclick: () => { mode = value; renderTargets(); updateLimit(); },
            }, label)));

        let detail = null;
        if (mode === "all") {
          detail = h("div", { class: "notice small mt" },
            inventory && inventory.ok
              ? "Das Playbook läuft gegen alle Hosts, auf die seine eigenen hosts-Angaben passen – " +
                "insgesamt kennt das Inventory " + inventory.counts.hosts + " Hosts."
              : "Das Inventory konnte nicht gelesen werden.");
        } else if (mode === "custom") {
          detail = h("div", { class: "mt" },
            h("div", { class: "field" },
              h("label", { text: "--limit Ausdruck" }), customLimit,
              h("div", { class: "hint", text:
                "Wie auf der Kommandozeile: Komma für „oder“, : für Verknüpfung, " +
                "! für Ausschluss, & für Schnittmenge. Beispiel: webservers:!web03.example.com" })));
        } else {
          const tree = h("div", { class: "tree list-scroll mt" });
          if (inventory && inventory.ok) {
            for (const root of inventory.tree) tree.appendChild(treeNode(root, 0));
            const ungrouped = (inventory.hosts || []).filter((host) => !host.groups.length);
            if (ungrouped.length) {
              tree.appendChild(h("div", { class: "tree-row mt" },
                h("span", { style: { width: "16px" } }),
                h("span", { class: "faint small", text: "ohne Gruppe:" })));
              for (const host of ungrouped) {
                const hostKey = "host:" + host.name;
                tree.appendChild(h("div", { class: "tree-row" },
                  h("span", { style: { width: "16px" } }),
                  h("input", { type: "checkbox", checked: selected.has(hostKey), style: { width: "auto" },
                    onchange: (event) => {
                      if (event.target.checked) selected.add(hostKey); else selected.delete(hostKey);
                      updateLimit(); renderPills();
                    } }),
                  h("label", { class: "name" }, icon("terminal", 12),
                    h("span", { class: "mono", text: host.name }))));
              }
            }
          } else {
            tree.appendChild(h("div", { class: "notice error small",
              text: (inventory && inventory.error) || "Inventory nicht lesbar" }));
          }
          detail = h("div", {}, tree, pillHost);
        }

        AW.mount(targetHost, modeButtons, detail, resolvedNode);
        renderPills();
      }

      const updateLimit = AW.debounce(async () => {
        const limit = currentLimit();
        refreshPreview();
        if (mode === "pick" && !selected.size) {
          AW.mount(resolvedNode, h("span", { class: "faint",
            text: "Noch nichts ausgewählt – bitte Gruppen oder Hosts anhaken." }));
          startButton.disabled = true;
          return;
        }
        startButton.disabled = multiMode ? !multi.length : !selectedPlaybook;
        if (!limit) {
          AW.mount(resolvedNode, h("span", { class: "faint", text: "Kein --limit: alle passenden Hosts." }));
          return;
        }
        AW.mount(resolvedNode, AW.spinner(true), " prüft Ausdruck …");
        try {
          const data = await API.get("/api/inventory/resolve?limit=" + encodeURIComponent(limit));
          if (!data.ok) {
            AW.mount(resolvedNode, h("span", { class: "c-failed", text: "Ausdruck ungültig: " + data.error }));
            return;
          }
          if (!data.hosts.length) {
            AW.mount(resolvedNode, h("span", { class: "c-failed" },
              icon("alert", 13), " Dieser Ausdruck trifft keinen einzigen Host."));
            return;
          }
          AW.mount(resolvedNode,
            h("span", { class: "c-ok" }, icon("check", 13), " " + data.hosts.length + " Host(s): "),
            h("span", { class: "mono faint", text: data.hosts.slice(0, 12).join(", ") +
              (data.hosts.length > 12 ? " …" : "") }));
        } catch (err) {
          AW.mount(resolvedNode, h("span", { class: "faint", text: "Prüfung nicht möglich." }));
        }
      }, 250);

      /* -- Optionen ----------------------------------------------------- */

      function renderOptions() {
        const hasTags = availableTags.length > 0;
        AW.mount(optionsHost,
          multiMode
            ? h("div", { class: "field" }, h("label", { text: "Gemeinsame Optionen" }),
                h("div", { class: "hint", text:
                  "Ziele und die Optionen unten gelten für alle Playbooks der Serie. Tags und die " +
                  "Schrittauswahl gibt es nur beim Start eines einzelnen Playbooks." }))
            : hasTags
            ? h("div", { class: "fields-row" },
                h("div", { class: "field" }, h("label", { text: "Nur diese Tags (--tags)" }), tagsSelect,
                  h("div", { class: "hint", text: "Mehrfachauswahl mit Strg bzw. Cmd." })),
                h("div", { class: "field" }, h("label", { text: "Diese Tags überspringen" }), skipTagsSelect))
            : h("div", { class: "field" },
                h("label", { text: "Tags" }),
                h("div", { class: "hint", text: "Dieses Playbook vergibt keine Tags – es laufen immer alle Schritte." })),
          h("div", { class: "fields-row" },
            h("div", { class: "field" },
              h("label", { text: "Parallele Prozesse (--forks)" }), forksInput,
              h("div", { class: "hint", text: "Leer lassen für die Vorgabe aus der ansible.cfg." })),
            h("div", { class: "field" },
              h("label", { text: "Ausführlichkeit" }), verbositySelect,
              h("div", { class: "hint", text: "Mehr -v erzeugt deutlich mehr Protokoll." }))),
          h("div", { class: "field" },
            h("label", { class: "check" }, checkBox,
              h("span", {}, h("span", { text: "Probelauf (--check)" }),
                h("span", { class: "lbl-sub", text:
                  "Ansible ändert nichts, sondern meldet nur, was es ändern würde. " +
                  "Nicht alle Module unterstützen das zuverlässig." }))),
            h("label", { class: "check" }, diffBox,
              h("span", {}, h("span", { text: "Änderungen anzeigen (--diff)" }),
                h("span", { class: "lbl-sub", text: "Zeigt die Unterschiede an geänderten Dateien." })))),
          h("div", { class: "field" },
            h("label", { text: "Zusatzvariablen (--extra-vars, YAML)" }), extraVars.node,
            h("div", { class: "hint", text: "Zum Beispiel: app_version: \"1.5.0\"" })));
        extraVars.attach();
        extraVars.refresh();
      }

      /* -- Vorschau ----------------------------------------------------- */

      const refreshPreview = AW.debounce(async () => {
        if (multiMode) {
          const infos = multi.map((path) => playbooks.find((item) => item.path === path)).filter(Boolean);
          AW.mount(previewHost, infos.length
            ? h("div", { class: "small" },
                h("strong", { text: infos.reduce((sum, item) => sum + (item.task_count || 0), 0) + " Schritte" }),
                h("span", { class: "faint", text: " in " + infos.length + " Playbooks – die Einzelheiten " +
                  "zeigt die Vorschau, wenn nur ein Playbook ausgewählt ist." }))
            : h("div", { class: "faint small", text: "Noch kein Playbook in der Serie." }));
          return;
        }
        if (!selectedPlaybook) {
          AW.mount(previewHost, h("div", { class: "faint small",
            text: "Links ein Playbook auswählen." }));
          return;
        }
        AW.mount(previewHost, AW.spinner(true), " ermittelt Schritte …");
        const limit = currentLimit();
        const tags = Array.from(tagsSelect.selectedOptions || []).map((o) => o.value).filter(Boolean);
        const skip = Array.from(skipTagsSelect.selectedOptions || []).map((o) => o.value).filter(Boolean);
        try {
          const query = "/api/playbooks/preview?playbook=" + encodeURIComponent(selectedPlaybook) +
            "&limit=" + encodeURIComponent(limit) + "&tags=" + encodeURIComponent(tags.join(",")) +
            "&skip_tags=" + encodeURIComponent(skip.join(","));
          const data = await API.get(query);
          const tasks = data.tasks || {};
          if (!tasks.ok) {
            AW.mount(previewHost, h("div", { class: "notice error small" },
              h("strong", { text: "Ansible kann dieses Playbook nicht einlesen" }),
              h("pre", { class: "diff", style: { marginTop: "8px", maxHeight: "200px" },
                         text: tasks.error || "" })));
            return;
          }
          const hostList = (data.hosts && data.hosts.hosts) || [];
          AW.mount(previewHost,
            h("div", { class: "small mb" },
              h("strong", { text: tasks.task_count + " Schritte" }),
              h("span", { class: "faint", text: " in " + (tasks.plays || []).length + " Play(s)" }),
              hostList.length ? h("span", { class: "faint",
                text: " · " + hostList.length + " betroffene Hosts" }) : null,
              h("div", { class: "tiny faint", text:
                "Laut Ansible, mit Tags und Zielen – ohne die Schrittauswahl oben." })),
            ...(tasks.plays || []).map((play) => h("details", { class: "box", open: (tasks.plays || []).length <= 2 },
              h("summary", {}, h("span", { text: play.name || "(ohne Namen)" }),
                h("span", { class: "faint mono tiny", text: "  " + play.pattern }),
                h("span", { class: "faint tiny", text: "  " + play.tasks.length + " Schritte" })),
              h("div", {}, h("ol", { class: "small", style: { margin: "0", paddingLeft: "20px" } },
                ...play.tasks.map((task) => h("li", {},
                  h("span", { text: task.name }),
                  (task.tags || []).length ? h("span", { class: "faint tiny mono",
                    text: "  [" + task.tags.join(",") + "]" }) : null)))))));
        } catch (err) {
          AW.mount(previewHost, h("div", { class: "faint small",
            text: "Vorschau nicht verfügbar: " + (err.detail || err) }));
        }
      }, 400);

      /* -- Starten ------------------------------------------------------ */

      async function startSeries() {
        if (!multi.length) { toast("Bitte mindestens ein Playbook anklicken", "warn"); return; }
        const body = {
          playbooks: multi.slice(),
          mode: batchMode,
          stop_on_failure: batchMode === "sequential" && stopOnFailure,
          limit: currentLimit(),
          check: checkBox.checked,
          diff: diffBox.checked,
          extra_vars: extraVars.value.trim(),
          verbosity: parseInt(verbositySelect.value, 10) || 0,
          forks: forksInput.value ? parseInt(forksInput.value, 10) : null,
        };
        const ok = await AW.confirmDialog({
          title: (body.check ? "Probelauf-Serie" : "Serie") + " starten?",
          body: multi.map((path, index) => (index + 1) + ". " + path).join("\n") +
                "\n\nZiel: " + (body.limit || "alle passenden Hosts") +
                "\nAblauf: " + (batchMode === "parallel" ? "gleichzeitig"
                  : "nacheinander" + (body.stop_on_failure ? ", Stopp beim ersten Fehler" : ", auch nach Fehlern weiter")) +
                (body.check ? "" : "\n\nDie Änderungen werden auf den Hosts tatsächlich durchgeführt."),
          confirmLabel: "Serie starten",
        });
        if (!ok) return;
        startButton.disabled = true;
        try {
          const result = await API.post("/api/runs/batch", body);
          toast("Serie mit " + result.runs.length + " Läufen angelegt", "ok");
          AW.go("run", { segments: [result.runs[0].id] });
        } catch (err) {
          startButton.disabled = false;
          fail(err, "Start nicht möglich");
        }
      }

      async function start() {
        if (multiMode) return startSeries();
        if (!selectedPlaybook) { toast("Bitte zuerst ein Playbook auswählen", "warn"); return; }
        if (outline && !picked.size) { toast("Es ist kein Schritt ausgewählt", "warn"); return; }
        const partial = isPartial();
        const body = {
          playbook: selectedPlaybook,
          limit: currentLimit(),
          tags: Array.from(tagsSelect.selectedOptions || []).map((o) => o.value).filter(Boolean),
          skip_tags: Array.from(skipTagsSelect.selectedOptions || []).map((o) => o.value).filter(Boolean),
          check: checkBox.checked,
          diff: diffBox.checked,
          extra_vars: extraVars.value.trim(),
          verbosity: parseInt(verbositySelect.value, 10) || 0,
          forks: forksInput.value ? parseInt(forksInput.value, 10) : null,
        };
        if (partial) {
          // in Playbook-Reihenfolge, damit Protokoll und Anzeige stimmen
          body.selection = { sha256: outline.sha256, keep: allKeys().filter((key) => picked.has(key)) };
        }
        if (!body.check) {
          const limitText = body.limit || "alle passenden Hosts";
          const ok = await AW.confirmDialog({
            title: "Playbook wirklich ausführen?",
            body: selectedPlaybook + "\nZiel: " + limitText +
                  (partial ? "\nNur ausgewählte Schritte: " + picked.size + " von " +
                             allKeys().length : "") +
                  "\n\nDie Änderungen werden auf den Hosts tatsächlich durchgeführt.",
            confirmLabel: "Jetzt ausführen",
          });
          if (!ok) return;
        }
        startButton.disabled = true;
        try {
          const result = await API.post("/api/runs", body);
          AW.go("run", { segments: [result.id] });
        } catch (err) {
          startButton.disabled = false;
          fail(err, "Start nicht möglich");
        }
      }

      /* -- Aufbau ------------------------------------------------------- */

      AW.mount(container,
        h("div", { class: "page-head" },
          h("div", { class: "grow" },
            h("h1", { text: "Playbook starten" }),
            h("div", { class: "sub", text: "Playbook wählen, Ziele festlegen, Optionen prüfen." })),
          h("div", { class: "btn-row" },
            h("button", { onclick: () => load(true) }, icon("refresh"), "Neu einlesen"),
            startButton)),
        h("div", { class: "split wide-left" },
          h("div", {},
            h("div", { class: "card pad-0" },
              h("div", { class: "card-head" }, icon("file", 14), h("h2", { text: "Playbook" }),
                h("div", { class: "grow" }), modeSwitch),
              h("div", { class: "card-body" }, playbookSearch),
              playbookList),
            seriesCard,
            h("div", { class: "card", style: { marginTop: "16px" } },
              h("h2", { class: "mb" }, icon("server", 14), " Ziele"),
              targetHost)),
          h("div", {},
            h("div", { class: "card" },
              h("h2", { class: "mb" }, icon("settings", 14), " Optionen"),
              optionsHost),
            h("div", { class: "card", style: { marginTop: "16px" } },
              h("h2", { class: "mb" }, icon("list", 14), " Schritte auswählen"),
              stepsHost),
            h("div", { class: "card", style: { marginTop: "16px" } },
              h("h2", { class: "mb" }, icon("list", 14), " Was passiert (Vorschau)"),
              previewHost))));

      async function load(force) {
        try {
          const [pbData, invData] = await Promise.all([
            API.get("/api/playbooks" + (force ? "?refresh=true" : "")),
            API.get("/api/inventory" + (force ? "?refresh=true" : "")),
          ]);
          playbooks = pbData.playbooks || [];
          discovery = pbData;
          inventory = invData;
          if (!selectedPlaybook && playbooks.length) {
            const preferred = playbooks.find((item) => /^site\.ya?ml$/i.test(item.path));
            selectedPlaybook = (preferred || playbooks[0]).path;
          }
          multi = multi.filter((path) => playbooks.some((item) => item.path === path));
          renderModeSwitch();
          renderPlaybooks();
          renderSeries();
          renderTargets();
          renderOptions();
          loadTags();
          loadOutline();
          updateLimit();
          refreshPreview();
          if (inventory && !inventory.ok) {
            toast("Inventory konnte nicht gelesen werden: " + inventory.error, "error");
          }
        } catch (err) { fail(err, "Daten nicht abrufbar"); }
      }

      tagsSelect.addEventListener("change", () => refreshPreview());
      skipTagsSelect.addEventListener("change", () => refreshPreview());
      await load();
      return () => {};
    },
  };
})(window.AW);
