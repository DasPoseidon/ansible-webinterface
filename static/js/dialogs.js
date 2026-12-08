/* Gemeinsame Dialoge: Ordnerauswahl, neue Datei, verschieben. */
"use strict";

(function (AW) {
  const { h, icon, toast, modal, confirmDialog, promptDialog, API, fail } = AW;

  function parentOf(path) {
    if (!path || !path.includes("/")) return "";
    return path.slice(0, path.lastIndexOf("/"));
  }
  AW.parentOf = parentOf;

  /* -- Ordnerauswahl, auf Wunsch mit "neuer Ordner" -------------------- */

  const NEW_FOLDER = "\u0000neu";

  AW.folderSelect = function (options) {
    options = options || {};
    const select = h("select", {}, h("option", { text: "lädt …" }));
    let last = options.initial || "";
    const listeners = [];

    async function fill(selected) {
      const data = await API.get("/api/files/dirs");
      AW.clear(select);
      for (const dir of data.dirs) {
        if (options.exclude && (dir === options.exclude || dir.startsWith(options.exclude + "/"))) continue;
        select.appendChild(h("option", { value: dir, selected: dir === selected,
          text: dir ? "/" + dir : "/  (Ansible-Verzeichnis)" }));
      }
      if (AW.can("files.write")) {
        select.appendChild(h("option", { value: NEW_FOLDER, text: "+ Neuer Ordner …" }));
      }
      last = select.value;
    }

    select.addEventListener("change", async () => {
      if (select.value !== NEW_FOLDER) {
        last = select.value;
        listeners.forEach((fn) => fn(last));
        return;
      }
      const name = await promptDialog({
        title: "Neuer Ordner", label: "Name",
        hint: "Wird angelegt in: " + (last ? "/" + last : "/ (Ansible-Verzeichnis)"),
      });
      if (!name) { select.value = last; return; }
      try {
        const created = await API.post("/api/files/dir", { path: last, name: name.trim() });
        await fill(created.path);
        last = created.path;
        toast("Ordner angelegt: " + created.path, "ok", 3000);
        listeners.forEach((fn) => fn(last));
      } catch (err) {
        select.value = last;
        fail(err, "Ordner konnte nicht angelegt werden");
      }
    });

    const ready = fill(options.initial || "");
    return {
      node: select,
      ready,
      get value() { return last; },
      onChange(fn) { listeners.push(fn); },
    };
  };

  /* -- Neue Datei / neues Playbook -------------------------------------- */

  function playbookTemplate(title) {
    return "---\n" +
      "- name: " + title + "\n" +
      "  hosts: all\n" +
      "  gather_facts: false\n" +
      "  tasks:\n" +
      "    - name: Verbindung prüfen\n" +
      "      ansible.builtin.ping:\n";
  }

  AW.newFileDialog = function (options) {
    options = options || {};
    const isPlaybook = options.kind === "playbook";
    const folder = AW.folderSelect({ initial: options.dir || "" });
    const nameInput = h("input", { type: "text",
      placeholder: isPlaybook ? "z. B. wartung-nachts.yml" : "z. B. einstellungen.conf" });
    const template = h("select", {},
      h("option", { value: "playbook", text: "Einfaches Playbook (ein Play, ein Ping)", selected: isPlaybook }),
      h("option", { value: "leer", text: "Leere Datei", selected: !isPlaybook }));
    const hint = h("div", { class: "hint" });

    function finalName() {
      let name = nameInput.value.trim();
      if (isPlaybook && name && !/\.ya?ml$/i.test(name)) name += ".yml";
      return name;
    }
    const updateHint = () => {
      const name = finalName();
      hint.textContent = name ? "Wird angelegt als: " + (folder.value ? folder.value + "/" : "") + name : "";
    };
    nameInput.addEventListener("input", updateHint);
    folder.onChange(updateHint);

    modal({
      title: isPlaybook ? "Neues Playbook" : "Neue Datei",
      width: "560px",
      body: h("div", {},
        h("div", { class: "field" }, h("label", { text: "Ordner" }), folder.node),
        h("div", { class: "field" }, h("label", { text: "Dateiname" }), nameInput, hint),
        h("div", { class: "field" }, h("label", { text: "Inhalt" }), template)),
      buttons: [
        { label: "Abbrechen", onClick: (close) => close() },
        { label: "Anlegen", class: "primary", onClick: async (close) => {
          const name = finalName();
          if (!name) { toast("Bitte einen Dateinamen eingeben", "warn"); return; }
          if (name.includes("/")) { toast("Den Ordner bitte oben auswählen, nicht im Namen", "warn"); return; }
          const path = (folder.value ? folder.value + "/" : "") + name;
          const title = name.replace(/\.ya?ml$/i, "").replace(/[-_]+/g, " ");
          const content = template.value === "playbook" ? playbookTemplate(title) : (isPlaybook ? "---\n" : "");
          try {
            const result = await API.put("/api/files/content", {
              path, content, create_only: true,
              message: (isPlaybook ? "Neues Playbook " : "Neue Datei ") + path,
            });
            if (!result.saved) {
              toast("Nicht angelegt: " + ((result.validation || {}).messages || []).join(" "), "error");
              return;
            }
            close();
            toast("Angelegt: " + path +
                  (result.git && result.git.committed ? " (Commit " + result.git.commit + ")" : ""), "ok");
            if (options.onCreated) options.onCreated(path);
          } catch (err) { fail(err, "Anlegen fehlgeschlagen"); }
        } },
      ],
    });
    setTimeout(() => nameInput.focus(), 60);
  };

  /* -- Verschieben / Umbenennen ----------------------------------------- */

  function renderPlan(plan) {
    if (plan.blocked) return h("div", { class: "notice error small", text: plan.blocked });
    const parts = [h("div", { class: "mono small mb" },
      plan.source, h("span", { class: "faint", text: "  →  " }), plan.target,
      plan.is_dir ? h("span", { class: "faint", text: "   (" + plan.moved_files + " Dateien)" }) : null)];
    const adjust = [];
    for (const c of plan.cron_changes) {
      adjust.push(h("li", {}, h("strong", { text: "Cron-Job „" + c.name + "“: " }),
        h("span", { class: "mono", text: c.old + " → " + c.new })));
    }
    for (const c of plan.import_changes) {
      adjust.push(h("li", {}, h("strong", { text: c.file + ": " }),
        h("span", { class: "mono", text: "import_playbook " + c.old + " → " + c.new })));
    }
    parts.push(adjust.length
      ? h("div", { class: "notice ok small" },
          h("strong", { text: "Wird automatisch mit angepasst:" }), h("ul", {}, adjust))
      : h("div", { class: "notice small", text: "Keine Cron-Jobs oder import_playbook-Verweise betroffen." }));
    const check = [];
    for (const raw of plan.unmanaged_cron) {
      check.push(h("li", {}, "Eigene crontab-Zeile (wird nicht verändert): ",
        h("span", { class: "mono tiny", text: raw })));
    }
    for (const warning of plan.warnings) check.push(h("li", { text: warning }));
    if (check.length) {
      parts.push(h("div", { class: "notice warn small" },
        h("strong", { text: "Bitte selbst prüfen:" }), h("ul", {}, check)));
    }
    if (plan.moved_playbooks.length) {
      parts.push(h("div", { class: "hint", text:
        "Vor dem Abschluss werden alle betroffenen Playbooks mit --syntax-check geprüft. " +
        "Schlägt das fehl, wird der Umzug vollständig zurückgenommen." }));
    }
    return h("div", {}, parts);
  }

  AW.moveDialog = function (entry, options) {
    options = options || {};
    const currentDir = parentOf(entry.path);
    const isDir = entry.type === "dir";
    const startDir = options.initialDest !== undefined ? options.initialDest : currentDir;
    const folder = AW.folderSelect({ initial: startDir, exclude: isDir ? entry.path : null });
    const nameInput = h("input", { type: "text", value: entry.name });
    const preview = h("div", { class: "mt" }, AW.spinner(true));
    const failuresBox = h("div", {});
    let lastPlan = null;

    const dialog = modal({
      title: (isDir ? "Ordner" : "Datei") + " verschieben oder umbenennen",
      width: "720px",
      body: h("div", {},
        h("div", { class: "fields-row" },
          h("div", { class: "field", style: { flex: "2" } }, h("label", { text: "Zielordner" }), folder.node),
          h("div", { class: "field" }, h("label", { text: "Name" }), nameInput)),
        preview, failuresBox),
      buttons: [
        { label: "Abbrechen", onClick: (close) => close() },
        { label: "Verschieben", class: "primary", onClick: () => run(false) },
      ],
    });
    const go = dialog.box.querySelector(".modal-foot button.primary");

    async function refresh() {
      AW.clear(failuresBox);
      const dest = folder.value;
      const name = nameInput.value.trim();
      if (dest === currentDir && name === entry.name) {
        lastPlan = null;
        AW.mount(preview, h("div", { class: "hint", text:
          "Zielordner oder Name ändern, um die Auswirkungen zu sehen." }));
        go.disabled = true;
        return;
      }
      AW.mount(preview, AW.spinner(true), " prüft Verweise …");
      try {
        const data = await API.post("/api/files/move", { path: entry.path, dest, name, dry_run: true });
        lastPlan = data.plan;
        AW.mount(preview, renderPlan(lastPlan));
        go.disabled = !!lastPlan.blocked;
        if (!lastPlan.blocked) go.focus();
      } catch (err) {
        AW.mount(preview, h("div", { class: "notice error small", text: err.detail || String(err) }));
        go.disabled = true;
      }
    }

    async function run(force) {
      if (!lastPlan || lastPlan.blocked) return;
      go.disabled = true;
      AW.mount(failuresBox, h("div", { class: "small mt" }, AW.spinner(true),
        " verschiebt und prüft die Playbooks …"));
      try {
        const result = await API.post("/api/files/move", {
          path: entry.path, dest: folder.value, name: nameInput.value.trim(), dry_run: false, force,
        });
        if (result.moved) {
          dialog.close();
          const bits = [];
          if ((result.cron_changed || []).length) bits.push(result.cron_changed.length + " Cron-Job(s)");
          const imports = ((result.plan || {}).import_changes || []).length;
          if (imports) bits.push(imports + " Verweis(e)");
          toast("Verschoben nach " + result.plan.target +
                (bits.length ? " – angepasst: " + bits.join(", ") : "") +
                (result.git && result.git.committed ? " (Commit " + result.git.commit + ")" : ""),
                result.forced ? "warn" : "ok", 8000);
          if ((result.unresolved || []).length) {
            toast("Nicht automatisch angepasst: " + result.unresolved.join("; "), "warn", 12000);
          }
          if (options.onMoved) options.onMoved(result.plan.target, result);
          return;
        }
        const failures = result.failures || [];
        AW.mount(failuresBox, h("div", { class: "notice error small mt" },
          h("strong", { text: result.error || "Verschieben nicht möglich" }),
          failures.length ? h("div", {},
            ...failures.map((f) => h("details", { class: "box mt" },
              h("summary", { text: f.playbook }),
              h("div", {}, h("pre", { class: "diff", text: f.output }))))) : null,
          failures.length ? h("div", { class: "btn-row mt" },
            h("button", { class: "small danger", onclick: async () => {
              const ok = await confirmDialog({
                title: "Trotzdem verschieben?",
                body: "Die genannten Playbooks laufen danach voraussichtlich nicht, bis die Ursache " +
                      "behoben ist (meist fehlende Rollen oder Dateien neben dem Playbook).",
                confirmLabel: "Trotzdem verschieben", danger: true,
              });
              if (ok) run(true);
            } }, "Trotzdem verschieben")) : null));
        go.disabled = false;
      } catch (err) {
        AW.clear(failuresBox);
        go.disabled = false;
        fail(err, "Verschieben fehlgeschlagen");
      }
    }

    folder.onChange(refresh);
    nameInput.addEventListener("input", AW.debounce(refresh, 400));
    folder.ready.then(refresh, (err) => {
      AW.mount(preview, h("div", { class: "notice error small", text: err.detail || String(err) }));
    });
    return dialog;
  };

  /* -- Ziehen und Ablegen auf Ordner ------------------------------------ */

  const DRAG_TYPE = "application/x-aw-path";

  AW.makeDraggable = function (node, entry) {
    node.setAttribute("draggable", "true");
    node.addEventListener("dragstart", (event) => {
      event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(entry));
      event.dataTransfer.setData("text/plain", entry.path);
      event.dataTransfer.effectAllowed = "move";
      node.classList.add("dragging");
    });
    node.addEventListener("dragend", () => node.classList.remove("dragging"));
  };

  AW.makeDropTarget = function (node, dir, onDrop) {
    const accepts = (event) => Array.from(event.dataTransfer.types || []).includes(DRAG_TYPE);
    node.addEventListener("dragover", (event) => {
      if (!accepts(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      node.classList.add("drop-target");
    });
    node.addEventListener("dragleave", () => node.classList.remove("drop-target"));
    node.addEventListener("drop", (event) => {
      node.classList.remove("drop-target");
      if (!accepts(event)) return;
      event.preventDefault();
      event.stopPropagation();
      let entry;
      try { entry = JSON.parse(event.dataTransfer.getData(DRAG_TYPE)); } catch (err) { return; }
      if (entry.path === dir || parentOf(entry.path) === dir) return;   // liegt schon dort
      if (entry.type === "dir" && (dir === entry.path || dir.startsWith(entry.path + "/"))) return;
      onDrop(entry, dir);
    });
  };
})(window.AW);
