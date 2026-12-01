/* Dateimanager fuer den Daten-/Konfigordner neben den Playbooks. */
"use strict";

(function (AW) {
  const { h, icon, toast, modal, confirmDialog, promptDialog, API, fail } = AW;

  function parentOf(path) {
    if (!path) return null;
    const parts = path.split("/");
    parts.pop();
    return parts.join("/");
  }

  AW.views.files = {
    label: "Dateien", title: "Dateien", cap: "files.read",

    async mount(container, route) {
      const params = route.params || {};
      const dataDir = AW.state.config.data_dir_rel || "";
      let path = params.path !== undefined ? params.path : dataDir;
      let listing = null;

      const breadcrumb = h("div", { class: "breadcrumb" });
      const fallbackNote = h("div", {});
      let fellBack = false;   // Hinweis stehen lassen, bis der Benutzer selbst wegnavigiert
      const tbody = h("tbody");
      const infoNode = h("span", { class: "faint small" });
      const dropzone = h("div", { class: "dropzone mt" },
        icon("upload"), " Dateien hierher ziehen oder ",
        h("button", { class: "small", onclick: () => fileInput.click() }, "auswählen"));
      const fileInput = h("input", { type: "file", multiple: true, style: { display: "none" },
        onchange: () => { if (fileInput.files.length) uploadFiles(fileInput.files); } });

      const canWrite = AW.can("files.write");
      const canUpload = AW.can("files.upload");
      const canDelete = AW.can("files.delete");

      function renderBreadcrumb() {
        AW.clear(breadcrumb);
        breadcrumb.appendChild(h("button", { title: "Ansible-Verzeichnis",
          onclick: () => navigate("") }, icon("folder", 13), " /"));
        let accumulated = "";
        for (const part of (path || "").split("/").filter(Boolean)) {
          accumulated = accumulated ? accumulated + "/" + part : part;
          const target = accumulated;
          breadcrumb.appendChild(h("span", { class: "sep", text: "/" }));
          breadcrumb.appendChild(h("button", { onclick: () => navigate(target), text: part }));
        }
        if (path === dataDir && dataDir) {
          breadcrumb.appendChild(h("span", { class: "badge tiny plain",
            text: "Daten-/Konfigordner" }));
        }
      }

      function navigate(target) {
        fellBack = false;
        AW.clear(fallbackNote);
        path = target;
        history.replaceState(null, "", AW.linkTo("files", { path }));
        load();
      }

      function render() {
        renderBreadcrumb();
        AW.clear(tbody);
        if (!listing) return;
        infoNode.textContent = listing.count + " Einträge · " + listing.absolute;
        const parent = listing.parent;
        if (parent !== null && parent !== undefined) {
          tbody.appendChild(h("tr", { class: "clickable", onclick: () => navigate(parent) },
            h("td", {}, h("span", { class: "file-icon dir" }, icon("folder", 15))),
            h("td", { colspan: "5" }, h("span", { class: "muted", text: ".. (eine Ebene höher)" }))));
        }
        if (!listing.entries.length) {
          tbody.appendChild(h("tr", {}, h("td", { colspan: "6" },
            AW.emptyState("Dieser Ordner ist leer."))));
          return;
        }
        for (const entry of listing.entries) {
          const isDir = entry.type === "dir";
          const nameCell = h("td", {},
            h("div", { class: "btn-row", style: { gap: "6px" } },
              h("span", { class: isDir ? "" : "mono",
                          style: { cursor: isDir || entry.editable ? "pointer" : "default" },
                          text: entry.name,
                          onclick: () => isDir ? navigate(entry.path) : (entry.editable ? edit(entry) : null) }),
              entry.symlink ? h("span", { class: "badge tiny plain",
                title: entry.symlink_target || "", text: "Verweis" }) : null,
              entry.outside ? h("span", { class: "badge tiny failed",
                title: "Zeigt aus dem Ansible-Verzeichnis heraus und ist gesperrt.",
                text: "außerhalb" }) : null,
              entry.broken ? h("span", { class: "badge tiny changed", text: "defekt" }) : null));
          const actions = h("div", { class: "btn-row end" });
          if (!isDir && entry.editable) {
            actions.appendChild(h("button", { class: "small", title: "Bearbeiten",
              onclick: () => edit(entry) }, icon("edit", 13),
              h("span", { class: "hide-xs", text: canWrite ? "bearbeiten" : "ansehen" })));
          }
          if (!isDir && !entry.outside) {
            actions.appendChild(h("a", { class: "btn small", title: "Herunterladen", download: "",
              href: "/api/files/download?path=" + encodeURIComponent(entry.path) }, icon("download", 13)));
          }
          if (isDir) {
            actions.appendChild(h("a", { class: "btn small", title: "Ordner als ZIP herunterladen",
              href: "/api/files/zip?path=" + encodeURIComponent(entry.path) }, icon("download", 13),
              h("span", { class: "hide-xs", text: "ZIP" })));
          }
          if (canWrite) {
            actions.appendChild(h("button", { class: "small ghost",
              title: "Verschieben oder umbenennen – Cron-Jobs und Verweise werden mit angepasst",
              onclick: () => moveDialog(entry) }, "verschieben"));
          }
          if (canDelete) {
            actions.appendChild(h("button", { class: "small ghost", title: "Löschen",
              onclick: () => remove(entry) }, icon("trash", 13)));
          }
          tbody.appendChild(h("tr", { class: "file-row" },
            h("td", {}, h("span", { class: "file-icon" + (isDir ? " dir" : "") },
              icon(isDir ? "folder" : "file", 15))),
            nameCell,
            h("td", { class: "num nowrap hide-xs", text: isDir ? "–" : AW.fmtBytes(entry.size) }),
            h("td", { class: "nowrap hide-xs", title: AW.fmtTime(entry.mtime),
                      text: AW.fmtTimeShort(entry.mtime) }),
            h("td", { class: "mono tiny faint hide-xs", text: entry.mode }),
            h("td", {}, actions)));
        }
      }

      async function load() {
        try {
          listing = await API.get("/api/files?path=" + encodeURIComponent(path));
          if (!fellBack) AW.clear(fallbackNote);
          render();
        } catch (err) {
          // Ist der eingestellte Datenordner gar nicht vorhanden, nicht in
          // einer Sackgasse stehenbleiben, sondern das Ansible-Verzeichnis
          // zeigen - dort sieht man sofort, wie der Ordner wirklich heisst.
          if (path === dataDir && dataDir) {
            AW.mount(fallbackNote, h("div", { class: "notice warn" },
              h("strong", { text: "Der eingestellte Daten-/Konfigordner existiert nicht: " }),
              h("span", { class: "mono", text: dataDir }),
              h("div", { class: "small mt", text:
                "Stattdessen wird das Ansible-Verzeichnis gezeigt. Den richtigen " +
                "Ordnernamen in der config.yaml unter paths.data_dir eintragen." })));
            fellBack = true;
            path = "";
            history.replaceState(null, "", AW.linkTo("files", { path }));
            await load();
            return;
          }
          listing = null;
          AW.clear(tbody);
          tbody.appendChild(h("tr", {}, h("td", { colspan: "6" },
            h("div", { class: "notice error" },
              h("strong", { text: "Ordner nicht lesbar" }),
              h("div", { class: "small mt", text: err.detail || String(err) }),
              h("div", { class: "mt" }, h("button", { onclick: () => navigate("") },
                "Zum Ansible-Verzeichnis"))))));
          renderBreadcrumb();
        }
      }

      /* -- Aktionen ----------------------------------------------------- */

      function edit(entry) {
        const editor = new AW.FileEditor({
          path: entry.path,
          onSaved: () => load(),
        });
        const dialog = modal({ title: entry.path, width: "1100px", body: editor.node,
          onClose: () => load() });
        editor.options.onClose = () => dialog.close();
        editor.load(entry.path).then(() => {
          if (editor.cm) setTimeout(() => editor.cm.refresh(), 60);
        });
      }

      /* -- Verschieben / Umbenennen ----------------------------------- */

      function renderPlan(plan) {
        if (plan.blocked) {
          return h("div", { class: "notice error small", text: plan.blocked });
        }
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
          : h("div", { class: "notice small", text:
              "Keine Cron-Jobs oder import_playbook-Verweise betroffen." }));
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

      async function moveDialog(entry) {
        const currentDir = parentOf(entry.path) || "";
        const isDir = entry.type === "dir";
        const select = h("select", {}, h("option", { text: "lädt …" }));
        const nameInput = h("input", { type: "text", value: entry.name });
        const preview = h("div", { class: "mt" }, AW.spinner(true));
        const failuresBox = h("div", {});
        let lastPlan = null;

        const footer = { go: null, force: null };
        const dialog = modal({
          title: (isDir ? "Ordner" : "Datei") + " verschieben oder umbenennen",
          width: "720px",
          body: h("div", {},
            h("div", { class: "fields-row" },
              h("div", { class: "field", style: { flex: "2" } },
                h("label", { text: "Zielordner" }), select),
              h("div", { class: "field" }, h("label", { text: "Name" }), nameInput)),
            preview, failuresBox),
          buttons: [
            { label: "Abbrechen", onClick: (close) => close() },
            { label: "Verschieben", class: "primary", onClick: () => run(false) },
          ],
        });
        footer.go = dialog.box.querySelector(".modal-foot button.primary");

        async function refresh() {
          AW.clear(failuresBox);
          const dest = select.value;
          const name = nameInput.value.trim();
          if (dest === currentDir && name === entry.name) {
            lastPlan = null;
            AW.mount(preview, h("div", { class: "hint", text:
              "Zielordner oder Name ändern, um die Auswirkungen zu sehen." }));
            footer.go.disabled = true;
            return;
          }
          AW.mount(preview, AW.spinner(true), " prüft Verweise …");
          try {
            const data = await API.post("/api/files/move",
              { path: entry.path, dest, name, dry_run: true });
            lastPlan = data.plan;
            AW.mount(preview, renderPlan(lastPlan));
            footer.go.disabled = !!lastPlan.blocked;
          } catch (err) {
            AW.mount(preview, h("div", { class: "notice error small", text: err.detail || String(err) }));
            footer.go.disabled = true;
          }
        }

        async function run(force) {
          if (!lastPlan || lastPlan.blocked) return;
          footer.go.disabled = true;
          AW.mount(failuresBox, h("div", { class: "small mt" }, AW.spinner(true),
            " verschiebt und prüft die Playbooks …"));
          try {
            const result = await API.post("/api/files/move", {
              path: entry.path, dest: select.value, name: nameInput.value.trim(),
              dry_run: false, force,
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
              load();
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
                    body: "Die genannten Playbooks laufen danach voraussichtlich nicht, bis " +
                          "die Ursache behoben ist (meist fehlende Rollen oder Dateien neben " +
                          "dem Playbook).",
                    confirmLabel: "Trotzdem verschieben", danger: true,
                  });
                  if (ok) run(true);
                } }, "Trotzdem verschieben")) : null));
            footer.go.disabled = false;
          } catch (err) {
            AW.clear(failuresBox);
            footer.go.disabled = false;
            fail(err, "Verschieben fehlgeschlagen");
          }
        }

        select.addEventListener("change", refresh);
        nameInput.addEventListener("input", AW.debounce(refresh, 400));

        try {
          const data = await API.get("/api/files/dirs");
          const blockedPrefix = isDir ? entry.path : null;
          AW.clear(select);
          for (const dir of data.dirs) {
            if (blockedPrefix && (dir === blockedPrefix || dir.startsWith(blockedPrefix + "/"))) continue;
            select.appendChild(h("option", { value: dir, selected: dir === currentDir,
              text: dir ? "/" + dir : "/  (Ansible-Verzeichnis)" }));
          }
        } catch (err) {
          AW.mount(preview, h("div", { class: "notice error small", text: err.detail || String(err) }));
          return;
        }
        refresh();
      }

      async function remove(entry) {
        const isDir = entry.type === "dir";
        const ok = await confirmDialog({
          title: isDir ? "Ordner löschen?" : "Datei löschen?",
          body: entry.path + (isDir
            ? "\n\nDer Ordner wird mit allem Inhalt gelöscht. Vorher wird ein ZIP-Archiv " +
              "als Sicherung abgelegt."
            : "\n\nVorher wird eine Sicherungskopie abgelegt."),
          confirmLabel: "Löschen", danger: true,
        });
        if (!ok) return;
        try {
          await API.del("/api/files?path=" + encodeURIComponent(entry.path) +
                        (isDir ? "&recursive=true" : ""));
          toast("Gelöscht: " + entry.path, "ok");
          load();
        } catch (err) { fail(err, "Löschen fehlgeschlagen"); }
      }

      async function createDir() {
        const name = await promptDialog({ title: "Neuen Ordner anlegen", label: "Name" });
        if (!name) return;
        try {
          const result = await API.post("/api/files/dir", { path, name });
          toast("Ordner angelegt: " + result.path, "ok");
          load();
        } catch (err) { fail(err, "Ordner konnte nicht angelegt werden"); }
      }

      async function uploadFiles(files, overwrite) {
        const limit = AW.state.config.max_upload_bytes || 0;
        const tooBig = Array.from(files).filter((file) => limit && file.size > limit);
        if (tooBig.length) {
          toast("Zu groß (Grenze " + AW.fmtBytes(limit) + "): " +
                tooBig.map((f) => f.name).join(", "), "error");
          return;
        }
        const form = new FormData();
        form.append("path", path);
        form.append("overwrite", overwrite ? "true" : "false");
        for (const file of files) form.append("files", file, file.name);
        const note = toast("Lade " + files.length + " Datei(en) hoch …", "", 0);
        try {
          const result = await API.upload("/api/files/upload", form);
          note.remove();
          if (result.uploaded.length) {
            toast(result.uploaded.length + " Datei(en) hochgeladen", "ok");
          }
          const conflicts = (result.errors || []).filter((item) =>
            /schon eine Datei/.test(item.error));
          for (const item of (result.errors || [])) {
            if (!conflicts.includes(item)) toast(item.name + ": " + item.error, "error");
          }
          if (conflicts.length && !overwrite) {
            const ok = await confirmDialog({
              title: "Vorhandene Dateien überschreiben?",
              body: "Diese Dateien gibt es dort schon:\n" +
                    conflicts.map((item) => "· " + item.name).join("\n") +
                    "\n\nVon den alten Fassungen wird vorher eine Sicherungskopie angelegt.",
              confirmLabel: "Überschreiben", danger: true,
            });
            if (ok) {
              const names = new Set(conflicts.map((item) => item.name));
              const again = Array.from(files).filter((file) => names.has(file.name));
              await uploadFiles(again, true);
            }
          }
          fileInput.value = "";
          load();
        } catch (err) {
          note.remove();
          fail(err, "Hochladen fehlgeschlagen");
        }
      }

      /* -- Ziehen und Ablegen ------------------------------------------- */

      const stop = (event) => { event.preventDefault(); event.stopPropagation(); };
      for (const name of ["dragenter", "dragover"]) {
        dropzone.addEventListener(name, (event) => { stop(event); dropzone.classList.add("over"); });
      }
      for (const name of ["dragleave", "drop"]) {
        dropzone.addEventListener(name, (event) => { stop(event); dropzone.classList.remove("over"); });
      }
      dropzone.addEventListener("drop", (event) => {
        const files = event.dataTransfer && event.dataTransfer.files;
        if (files && files.length) uploadFiles(files);
      });

      AW.mount(container,
        h("div", { class: "page-head" },
          h("div", { class: "grow" },
            h("h1", { text: "Dateien" }),
            h("div", { class: "sub", text:
              "Konfigurationen und Daten neben den Playbooks – ansehen, bearbeiten, " +
              "herunter- und hochladen." })),
          h("div", { class: "btn-row" },
            h("button", { onclick: () => load() }, icon("refresh"), "Aktualisieren"),
            canWrite ? h("button", { onclick: createDir }, icon("plus"), "Neuer Ordner") : null,
            canUpload ? h("button", { class: "primary", onclick: () => fileInput.click() },
              icon("upload"), "Hochladen") : null)),
        fallbackNote,
        h("div", { class: "card pad-0" },
          h("div", { class: "card-head" }, breadcrumb, h("div", { class: "grow" }),
            h("a", { class: "btn small", title: "Diesen Ordner als ZIP herunterladen",
              href: "/api/files/zip?path=" + encodeURIComponent(path) },
              icon("download", 13), h("span", { class: "hide-xs", text: "Ordner als ZIP" })),
            infoNode),
          h("div", { class: "table-wrap" },
            h("table", {},
              h("thead", {}, h("tr", {},
                h("th", { text: "" }), h("th", { text: "Name" }),
                h("th", { class: "num hide-xs", text: "Größe" }),
                h("th", { class: "hide-xs", text: "Geändert" }),
                h("th", { class: "hide-xs", text: "Rechte" }),
                h("th", { text: "" }))),
              tbody))),
        canUpload ? h("div", {}, dropzone, fileInput) : null);

      await load();
      return () => {};
    },
  };
})(window.AW);
