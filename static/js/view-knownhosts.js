/* SSH-Hostschluessel (known_hosts): Uebersicht, Abrufen, Entfernen, Verbindungstest. */
"use strict";

(function (AW) {
  const { h, icon, toast, modal, API, fail } = AW;

  const STATE_LABELS = { known: "bekannt", missing: "fehlt", no_ssh: "kein SSH", templated: "Vorlage" };
  const TEST_LABELS = { unreachable: "nicht erreichbar", failed: "fehlgeschlagen", unknown: "keine Antwort" };
  const KEY_STATE = { new: ["neu", "ok"], same: ["schon eingetragen", "plain"], changed: ["GEÄNDERT", "failed"] };

  function shortType(type) {
    return String(type || "").replace(/^ssh-/, "").replace(/^ecdsa-sha2-nistp/, "ecdsa-")
      .replace(/@openssh\.com$/, "");
  }

  function fp(text) {
    return h("span", { class: "mono tiny wrap-any", text: text });
  }

  /* -- Dialog: Schluessel holen, bestaetigen, eintragen, testen ---------- */

  // hosts: Inventory-Namen. Ablauf in einem Fenster:
  // 1. ssh-keyscan fuer alle, 2. Fingerabdruecke pruefen und anhaken,
  // 3. eintragen, 4. Verbindung mit ansible -m ping testen.
  function setupDialog(hosts, options) {
    options = options || {};
    const canTest = AW.can("runs.start");
    const body = h("div", {});
    let results = [];
    const chosen = new Map();      // Host -> { checked, replace }
    let phase = "scan";
    const primary = h("button", { class: "primary", disabled: true, onclick: () => apply() },
      icon("check"), "Eintragen");
    const testButton = h("button", { onclick: () => runTest(hosts) }, icon("terminal"), "Nur Verbindung testen");
    if (!canTest) testButton.style.display = "none";

    const dialog = modal({
      title: options.title || (hosts.length === 1 ? "Hostschlüssel: " + hosts[0] : "Hostschlüssel für " + hosts.length + " Hosts"),
      width: "820px",
      body: h("div", {},
        options.intro ? h("div", { class: "small mb", text: options.intro }) : null,
        body),
      buttons: [],
      onClose: () => { if (options.onClose) options.onClose(); },
    });
    // eigene Fusszeile, damit sich die Knoepfe je nach Schritt aendern lassen
    dialog.box.appendChild(h("div", { class: "modal-foot" },
      h("button", { onclick: () => dialog.close(null) }, "Schließen"),
      testButton, primary));

    function render() {
      if (phase === "scan") {
        AW.mount(body, AW.spinner(true), " ruft die Schlüssel mit ssh-keyscan ab …");
        return;
      }
      const rows = results.map((result) => {
        const pick = chosen.get(result.host) || { checked: false, replace: false };
        const addable = result.ok && result.keys.some((k) => k.state !== "same");
        const checkbox = h("input", { type: "checkbox", style: { width: "auto" },
          checked: pick.checked, disabled: !addable || (result.changed && !pick.replace),
          onchange: (event) => { pick.checked = event.target.checked; chosen.set(result.host, pick); updatePrimary(); } });
        let detail;
        if (!result.ok) {
          detail = h("div", { class: "small c-failed", text: result.error });
        } else {
          detail = h("div", {},
            ...result.keys.map((key) => {
              const [label, cls] = KEY_STATE[key.state] || [key.state, "plain"];
              return h("div", { class: "kh-key" },
                h("span", { class: "badge tiny " + cls, text: label }),
                h("span", { class: "tiny faint", style: { minWidth: "64px" }, text: shortType(key.type) }),
                fp(key.fingerprint),
                key.state === "changed"
                  ? h("div", { class: "tiny c-failed", style: { flexBasis: "100%" },
                      text: "bisher: " + key.old_fingerprints.join(", ") }) : null);
            }),
            result.changed ? h("label", { class: "check small mt" },
              h("input", { type: "checkbox", checked: pick.replace, onchange: (event) => {
                pick.replace = event.target.checked;
                pick.checked = pick.replace;
                chosen.set(result.host, pick);
                render();
              } }),
              h("span", {}, h("span", { class: "c-failed", text: "Schlüssel hat sich geändert – ich habe das geprüft, alten ersetzen" }),
                h("span", { class: "lbl-sub", text:
                  "Normal nach einer Neuinstallation oder einem Gerätetausch. Ohne erklärbaren Grund " +
                  "kann es auch ein Angriff (Man-in-the-Middle) sein – dann nicht ersetzen." }))) : null,
            (result.stale || []).length ? h("div", { class: "tiny faint mt",
              text: "Zusätzlich eingetragen, aber nicht mehr angeboten: " +
                    result.stale.map((e) => shortType(e.type)).join(", ") }) : null);
        }
        const test = result.test;
        return h("tr", {},
          h("td", {}, checkbox),
          h("td", {}, h("div", { class: "mono small", text: result.host }),
            h("div", { class: "tiny faint mono", text: result.lookup || "" })),
          h("td", {}, detail),
          h("td", { class: "nowrap" }, test
            ? h("span", { class: test.ok ? "c-ok" : "c-failed", title: test.output || "",
                          text: test.ok ? "✓ Verbindung ok" : "✗ " + (TEST_LABELS[test.state] || test.state || "Fehler") })
            : (phase === "testing" ? AW.spinner(true) : null)));
      });
      const failedTests = results.filter((r) => r.test && !r.test.ok);
      AW.mount(body,
        h("div", { class: "small faint mb", text:
          "Die Fingerabdrücke mit dem Gerät vergleichen (dort: ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub). " +
          "Erst nach dem Eintragen vertraut Ansible dem Host." }),
        h("div", { class: "kh-scroll" }, h("table", { class: "kh-table" },
          h("thead", {}, h("tr", {}, h("th", {}), h("th", { text: "Host" }), h("th", { text: "Schlüssel" }),
            h("th", { text: "Test" }))),
          h("tbody", {}, rows))),
        failedTests.length ? h("details", { class: "box mt" },
          h("summary", { text: failedTests.length + " Verbindungstest(s) fehlgeschlagen – Meldungen" }),
          h("div", {}, ...failedTests.map((r) => h("div", { class: "mb" },
            h("strong", { class: "mono small", text: r.host }),
            h("pre", { class: "diff", style: { maxHeight: "140px" }, text: r.test.output || "" }))))) : null);
      updatePrimary();
    }

    function updatePrimary() {
      const count = Array.from(chosen.values()).filter((p) => p.checked).length;
      primary.disabled = !count || phase === "applying" || phase === "testing";
      AW.mount(primary, icon("check"), count
        ? "Eintragen (" + count + ")" + (canTest ? " und testen" : "") : "Eintragen");
      testButton.disabled = phase === "testing" || phase === "applying";
    }

    async function apply() {
      const items = [];
      for (const result of results) {
        const pick = chosen.get(result.host);
        if (!pick || !pick.checked || !result.ok) continue;
        items.push({ host: result.host, replace: !!pick.replace,
                     keys: result.keys.filter((k) => k.state !== "same" || pick.replace)
                                      .map((k) => ({ type: k.type, key: k.key })) });
      }
      if (!items.length) return;
      phase = "applying"; updatePrimary();
      try {
        const res = await API.post("/api/known-hosts/add", { items });
        toast(res.added + " Schlüssel eingetragen" + (res.replaced ? ", " + res.replaced + " ersetzt" : ""), "ok");
        for (const item of items) chosen.delete(item.host);
        if (options.onChanged) options.onChanged();
        // die Liste neu abrufen, damit "schon eingetragen" stimmt
        const fresh = await API.post("/api/known-hosts/scan", { hosts });
        const tests = new Map(results.map((r) => [r.host, r.test]));
        results = fresh.results.map((r) => Object.assign(r, { test: tests.get(r.host) }));
        phase = "done"; render();
        if (canTest) await runTest(items.map((i) => i.host));
      } catch (err) {
        phase = "done"; render();
        fail(err, "Eintragen nicht möglich");
      }
    }

    async function runTest(names) {
      phase = "testing";
      for (const r of results) if (names.includes(r.host)) r.test = null;
      render();
      try {
        const res = await API.post("/api/known-hosts/test", { hosts: names });
        const byHost = new Map(res.results.map((r) => [r.host, r]));
        for (const r of results) if (byHost.has(r.host)) r.test = byHost.get(r.host);
        const good = res.results.filter((r) => r.ok).length;
        toast("Verbindungstest: " + good + " von " + res.results.length + " erreichbar",
              good === res.results.length ? "ok" : "warn");
      } catch (err) { fail(err, "Test nicht möglich"); }
      phase = "done"; render();
    }

    (async () => {
      render();
      try {
        const res = await API.post("/api/known-hosts/scan", { hosts });
        results = res.results;
        for (const r of results) {
          if (r.ok && !r.changed && r.keys.some((k) => k.state === "new")) chosen.set(r.host, { checked: true, replace: false });
        }
        phase = "done";
        render();
      } catch (err) {
        AW.mount(body, h("div", { class: "notice error", text: err.detail || String(err) }));
      }
    })();
    return dialog;
  }

  /* -- Dialog: Eintraege geloeschter Hosts entfernen --------------------- */

  async function offerRemoval(targets, options) {
    options = options || {};
    if (!targets.length || !AW.can("knownhosts.write")) return;
    let probe;
    try {
      probe = await API.post("/api/known-hosts/remove", { targets, dry_run: true });
    } catch (err) { return; }
    if (!probe.count && !(probe.protected || []).length) return;
    if (!probe.count) return;
    const ok = await AW.confirmDialog({
      title: "Auch aus known_hosts entfernen?",
      width: "560px",
      body: h("div", {},
        h("p", { text: (options.reason || "Die gelöschten Hosts") + " haben noch " + probe.count +
                       " Eintrag/Einträge in " + (options.path || "known_hosts") + "." }),
        h("ul", { class: "small" }, ...probe.removed.slice(0, 12).map((e) =>
          h("li", {}, h("span", { class: "mono", text: e.hashed ? "(gehashter Name)" : (e.hosts || []).join(",") }),
            " ", h("span", { class: "faint", text: shortType(e.type) })))),
        (probe.protected || []).length ? h("p", { class: "small faint", text:
          "Bleibt stehen, weil noch genutzt: " + probe.protected.map((p) => p.name + " (" + p.used_by + ")").join(", ") }) : null,
        h("p", { class: "small faint", text: "Eine Sicherung der Datei wird vorher angelegt." })),
      confirmLabel: "Entfernen",
      cancelLabel: "Behalten",
    });
    if (!ok) return;
    try {
      const res = await API.post("/api/known-hosts/remove", { targets });
      toast(res.count + " Eintrag/Einträge aus known_hosts entfernt", "ok");
    } catch (err) { fail(err, "Entfernen nicht möglich"); }
  }

  AW.hostKeys = { setupDialog, offerRemoval };

  /* -- Ansicht ----------------------------------------------------------- */

  AW.views.knownhosts = {
    label: "Hostschlüssel", title: "Hostschlüssel", cap: "inventory.view",

    async mount(container) {
      const canWrite = AW.can("knownhosts.write");
      const canTest = AW.can("runs.start");
      let data = null;
      let filter = "all";
      let search = "";
      const picked = new Set();
      const tableHost = h("div", {});
      const headHost = h("div", {});
      const searchInput = h("input", { type: "search", placeholder: "Host oder Adresse suchen …",
        oninput: AW.debounce(() => { search = searchInput.value.toLowerCase().trim(); render(); }, 150) });

      async function load() {
        AW.mount(tableHost, AW.spinner());
        try {
          data = await API.get("/api/known-hosts");
        } catch (err) { fail(err, "known_hosts nicht lesbar"); return; }
        if (!data.ok) {
          AW.mount(tableHost, h("div", { class: "notice error", text: data.error }));
          return;
        }
        for (const name of Array.from(picked)) if (!data.hosts.some((x) => x.host === name)) picked.delete(name);
        render();
      }

      function counts() {
        const c = { all: data.hosts.length, missing: 0, known: 0, other: 0, orphans: data.orphans.length };
        for (const host of data.hosts) {
          if (host.state === "missing") c.missing++;
          else if (host.state === "known") c.known++;
          else c.other++;
        }
        return c;
      }

      async function removeHost(host) {
        const ok = await AW.confirmDialog({ title: "Schlüssel von " + host.host + " entfernen?",
          body: "Alle Einträge für " + host.names.join(", ") + " werden aus known_hosts gelöscht " +
                "(außer Namen, die ein anderer Host noch nutzt). Danach kennt Ansible den Host nicht mehr.",
          confirmLabel: "Entfernen", danger: true });
        if (!ok) return;
        try {
          const res = await API.post("/api/known-hosts/remove", { targets: [{ host: host.host }] });
          toast(res.count + " Eintrag/Einträge entfernt" + ((res.protected || []).length
            ? " – " + res.protected.length + " Name(n) bleiben, weil noch genutzt" : ""), "ok");
          load();
        } catch (err) { fail(err, "Entfernen nicht möglich"); }
      }

      async function removeEntries(ids, label) {
        const ok = await AW.confirmDialog({ title: label,
          body: ids.length + " Zeile(n) werden aus known_hosts gelöscht. Eine Sicherung wird angelegt.",
          confirmLabel: "Entfernen", danger: true });
        if (!ok) return;
        try {
          const res = await API.post("/api/known-hosts/remove", { entry_ids: ids });
          toast(res.count + " Zeile(n) entfernt", "ok");
        } catch (err) { fail(err, "Entfernen nicht möglich"); }
        load();
      }

      async function quickTest(names) {
        toast("Teste " + names.length + " Host(s) …", "info");
        try {
          const res = await API.post("/api/known-hosts/test", { hosts: names });
          const bad = res.results.filter((r) => !r.ok);
          if (!bad.length) { toast("Alle " + res.results.length + " erreichbar", "ok"); return; }
          modal({ title: "Verbindungstest", width: "720px",
            body: h("div", {},
              h("p", { class: "small", text: (res.results.length - bad.length) + " von " + res.results.length + " erreichbar." }),
              ...bad.map((r) => h("div", { class: "mb" },
                h("strong", { class: "mono small", text: r.host + " – " + (TEST_LABELS[r.state] || r.state) }),
                h("pre", { class: "diff", style: { maxHeight: "160px" }, text: r.output || "" })))),
            buttons: [{ label: "Schließen", class: "primary" }] });
        } catch (err) { fail(err, "Test nicht möglich"); }
      }

      function render() {
        const c = counts();
        const hkc = data.host_key_checking;
        AW.mount(headHost,
          h("div", { class: "small faint mb" }, "Datei: ", h("span", { class: "mono", text: data.path }),
            " · " + data.entries + " Einträge" + (data.exists ? "" : " (noch nicht vorhanden)") +
            " · neue Einträge " + (data.hashed ? "gehasht" : "im Klartext")),
          hkc === false ? h("div", { class: "notice warn small mb", text:
            "Ansible prüft Hostschlüssel derzeit nicht (host_key_checking = False). Die Einträge hier " +
            "schaden nicht, werden aber erst wirksam, wenn die Prüfung eingeschaltet ist." }) : null,
          data.vars_omitted ? h("div", { class: "notice warn small mb", text:
            "Das Inventory ist sehr groß – Host-Variablen wurden nicht geladen, daher wird nur der " +
            "Inventory-Name als Adresse verwendet." }) : null);

        const seg = h("div", { class: "seg" },
          ...[["all", "Alle (" + c.all + ")"], ["missing", "Fehlt (" + c.missing + ")"],
              ["known", "Bekannt (" + c.known + ")"], ["orphans", "Verwaist (" + c.orphans + ")"]]
            .map(([value, label]) => h("button", { class: filter === value ? "on" : "",
              onclick: () => { filter = value; render(); } }, label)));

        let content;
        if (filter === "orphans") {
          const rows = data.orphans;
          content = rows.length ? h("div", {},
            h("div", { class: "small faint mb", text:
              "Einträge, die zu keinem Host im Inventory passen – meist Geräte, die es nicht mehr gibt " +
              "oder die eine neue Adresse haben. Gehashte Einträge verraten ihren Namen nicht." }),
            canWrite ? h("div", { class: "btn-row mb" },
              h("button", { class: "small danger", onclick: () => removeEntries(rows.map((r) => r.id),
                "Alle " + rows.length + " verwaisten Einträge entfernen?") }, icon("trash", 13),
                "Alle verwaisten entfernen")) : null,
            h("table", { class: "kh-table" },
              h("thead", {}, h("tr", {}, h("th", { text: "Zeile" }), h("th", { text: "Name" }),
                h("th", { text: "Typ" }), h("th", { text: "Fingerabdruck" }), h("th", {}))),
              h("tbody", {}, ...rows.map((e) => h("tr", {},
                h("td", { class: "num tiny faint", text: String(e.line) }),
                h("td", { class: "mono small", text: e.hashed ? "(gehasht)" : (e.hosts || []).join(", ") }),
                h("td", { class: "small", text: shortType(e.type) }),
                h("td", {}, fp(e.fingerprint)),
                h("td", {}, canWrite ? h("button", { class: "small ghost", title: "Zeile entfernen",
                  onclick: () => removeEntries([e.id], "Zeile " + e.line + " entfernen?") }, icon("trash", 13)) : null))))))
            : AW.emptyState("Keine verwaisten Einträge.");
        } else {
          const rows = data.hosts.filter((host) =>
            (filter === "all" || host.state === filter) &&
            (!search || (host.host + " " + host.address).toLowerCase().includes(search)));
          const selectable = rows.filter((r) => r.ssh && !r.templated);
          const allChecked = selectable.length && selectable.every((r) => picked.has(r.host));
          const selected = Array.from(picked);
          content = h("div", {},
            canWrite || canTest ? h("div", { class: "btn-row mb" },
              h("span", { class: "small faint", text: selected.length ? selected.length + " ausgewählt" : "Hosts anhaken für Sammelaktionen" }),
              h("div", { class: "grow" }),
              canWrite ? h("button", { class: "small", disabled: !selected.length,
                onclick: () => setupDialog(selected, { onChanged: load, onClose: load }) },
                icon("download", 13), "Schlüssel abrufen") : null,
              canTest ? h("button", { class: "small", disabled: !selected.length,
                onclick: () => quickTest(selected) }, icon("terminal", 13), "Verbindung testen") : null,
              canWrite && c.missing ? h("button", { class: "small primary",
                onclick: () => setupDialog(data.hosts.filter((x) => x.state === "missing").map((x) => x.host),
                  { onChanged: load, onClose: load, title: "Alle fehlenden Schlüssel abrufen" }) },
                icon("download", 13), "Alle fehlenden abrufen (" + c.missing + ")") : null) : null,
            h("div", { class: "kh-scroll tall" }, h("table", { class: "kh-table" },
              h("thead", {}, h("tr", {},
                h("th", {}, h("input", { type: "checkbox", style: { width: "auto" }, checked: !!allChecked,
                  onchange: (event) => {
                    for (const r of selectable) { if (event.target.checked) picked.add(r.host); else picked.delete(r.host); }
                    render();
                  } })),
                h("th", { text: "Host" }), h("th", { text: "Verbindung zu" }), h("th", { text: "Status" }),
                h("th", { text: "Schlüssel" }), h("th", {}))),
              h("tbody", {}, ...rows.map((host) => h("tr", {},
                h("td", {}, host.ssh && !host.templated ? h("input", { type: "checkbox", style: { width: "auto" },
                  checked: picked.has(host.host), onchange: (event) => {
                    if (event.target.checked) picked.add(host.host); else picked.delete(host.host);
                    render();
                  } }) : null),
                h("td", { class: "mono small", text: host.host }),
                h("td", { class: "mono small", text: host.ssh ? host.lookup : "–",
                          title: host.ssh ? "So sucht SSH den Host in known_hosts" : "" }),
                h("td", {}, h("span", { class: "badge tiny " + ({ known: "ok", missing: "changed" }[host.state] || "plain"),
                  title: host.state === "no_ssh" ? "ansible_connection: " + host.connection
                       : host.state === "templated" ? "Adresse enthält eine Jinja-Vorlage" : "",
                  text: STATE_LABELS[host.state] || host.state })),
                h("td", {}, ...host.keys.map((k) => h("div", { class: "kh-key" },
                  h("span", { class: "tiny faint", style: { minWidth: "64px" }, text: shortType(k.type) }),
                  fp(k.fingerprint))),
                  host.other_keys.length ? h("div", { class: "tiny faint",
                    text: "+ " + host.other_keys.length + " unter anderem Namen" }) : null),
                h("td", { class: "nowrap" },
                  canWrite && host.ssh && !host.templated ? h("button", { class: "small ghost", title: "Schlüssel abrufen / erneuern",
                    onclick: () => setupDialog([host.host], { onChanged: load, onClose: load }) }, icon("download", 13)) : null,
                  canTest && host.ssh ? h("button", { class: "small ghost", title: "Verbindung testen",
                    onclick: () => quickTest([host.host]) }, icon("terminal", 13)) : null,
                  canWrite && (host.keys.length || host.other_keys.length) ? h("button", { class: "small ghost",
                    title: "Schlüssel entfernen", onclick: () => removeHost(host) }, icon("trash", 13)) : null)))))));
        }
        AW.mount(tableHost,
          h("div", { class: "card-head" }, seg, h("div", { class: "grow" }),
            filter === "orphans" ? null : h("div", { style: { width: "260px" } }, searchInput)),
          h("div", { class: "card-body" }, content));
      }

      AW.mount(container,
        h("div", { class: "page-head" },
          h("div", { class: "grow" },
            h("h1", { text: "Hostschlüssel" }),
            h("div", { class: "sub", text: "SSH-Schlüssel der Inventory-Hosts in known_hosts – abrufen, prüfen, entfernen." })),
          h("div", { class: "btn-row" },
            h("button", { onclick: () => load() }, icon("refresh"), "Neu laden"))),
        headHost,
        h("div", { class: "card pad-0" }, tableHost));
      await load();
      return () => {};
    },
  };
})(window.AW);
