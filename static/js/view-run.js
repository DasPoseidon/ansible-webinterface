/* Live-Ansicht eines Laufs: wer ist wo, was ist passiert, was sagt das Protokoll. */
"use strict";

(function (AW) {
  const { h, icon, toast, modal, confirmDialog, API, fail, statusBadge } = AW;

  const MAX_LINES = 20000;
  const MAX_RENDER = 8000;

  const HOST_STATE_LABELS = {
    wartet: "wartet", laeuft: "läuft", bereit: "bereit", fertig: "fertig",
    failed: "fehlgeschlagen", unreachable: "nicht erreichbar", wiederholt: "wiederholt",
  };
  const RESULT_LABELS = {
    ok: "ok", changed: "geändert", failed: "fehlgeschlagen",
    skipped: "übersprungen", unreachable: "nicht erreichbar",
  };

  /* -- Ereignisse auf den Zustand anwenden (wie im Dienst) ------------- */

  function emptyHost(name) {
    return { name, state: "wartet", current_task: null, current_task_name: "",
             counts: { ok: 0, changed: 0, failed: 0, skipped: 0, unreachable: 0 },
             last_duration: null, last_error: null, updated_at: null };
  }

  function hostOf(state, name) {
    if (!state.hosts[name]) state.hosts[name] = emptyHost(name);
    return state.hosts[name];
  }

  function applyEvent(state, event) {
    switch (event.e) {
      case "play_start": {
        const play = { uuid: event.play_uuid, name: event.name || "(ohne Namen)",
                       pattern: event.pattern || [], hosts: event.hosts || [],
                       check_mode: !!event.check_mode, tasks: [], started_at: event.t };
        state.plays.push(play);
        state.current_play = play.uuid;
        for (const name of play.hosts) hostOf(state, name);
        break;
      }
      case "task_start": {
        if (state.tasks[event.task_uuid]) break;
        const task = { uuid: event.task_uuid, play_uuid: event.play_uuid || state.current_play,
                       name: event.name || event.action || "(Task)", action: event.action || "",
                       path: event.path || "", is_handler: !!event.is_handler,
                       no_log: !!event.no_log, order: state.task_order.length,
                       started_at: event.t, running: [], results: {},
                       counts: { ok: 0, changed: 0, failed: 0, skipped: 0, unreachable: 0 } };
        state.tasks[task.uuid] = task;
        state.task_order.push(task.uuid);
        state.current_task = task.uuid;
        const play = state.plays.find((item) => item.uuid === task.play_uuid);
        if (play) play.tasks.push(task.uuid);
        break;
      }
      case "host_task_start": {
        const host = hostOf(state, event.host);
        host.state = "laeuft";
        host.current_task = event.task_uuid;
        host.current_task_name = event.task_name || "";
        host.updated_at = event.t;
        const task = state.tasks[event.task_uuid];
        if (task && !task.running.includes(event.host)) task.running.push(event.host);
        break;
      }
      case "host_result": {
        const host = hostOf(state, event.host);
        const data = event.data || {};
        const ignored = !!event.ignore_errors;
        let key = host.counts[event.status] !== undefined ? event.status : "ok";
        if (event.status === "failed" && ignored) key = "ok";
        host.counts[key] = (host.counts[key] || 0) + 1;
        host.last_duration = event.duration;
        host.updated_at = event.t;
        host.current_task = null;
        host.current_task_name = "";
        if ((event.status === "failed" || event.status === "unreachable") && !ignored) {
          host.state = event.status;
          host.last_error = String(data.msg || data.stderr || data.reason || "");
        } else if (host.state !== "failed" && host.state !== "unreachable") {
          host.state = "bereit";
        }
        const task = state.tasks[event.task_uuid];
        if (task) {
          task.running = task.running.filter((name) => name !== event.host);
          task.counts[key] = (task.counts[key] || 0) + 1;
          task.results[event.host] = {
            status: event.status, ignored, duration: event.duration,
            msg: data.msg || null, rc: data.rc, stderr: data.stderr || null,
            item_count: data.item_count, censored: !!data.censored,
            delegated_to: data.delegated_to, ts: event.t,
          };
        }
        break;
      }
      case "item_result": {
        const task = state.tasks[event.task_uuid];
        if (!task) break;
        task.items = task.items || [];
        if (task.items.length < 500) {
          const data = event.data || {};
          task.items.push({ host: event.host, status: event.status, item: data.item,
                            msg: data.msg || null });
        }
        break;
      }
      case "diff": {
        const task = state.tasks[event.task_uuid];
        if (!task) break;
        task.diffs = task.diffs || [];
        if (task.diffs.length < 50) task.diffs.push({ host: event.host, diff: event.diff });
        break;
      }
      case "retry": {
        const host = hostOf(state, event.host);
        host.state = "wiederholt";
        break;
      }
      case "stats": {
        state.stats = event.hosts || {};
        for (const name of Object.keys(state.stats)) {
          const host = hostOf(state, name);
          const summary = state.stats[name];
          host.current_task = null;
          host.current_task_name = "";
          if (summary.unreachable) host.state = "unreachable";
          else if (summary.failures) host.state = "failed";
          else host.state = "fertig";
        }
        break;
      }
      case "no_hosts_matched":
        state.notices.push("Kein Host passte auf das Muster dieses Plays.");
        break;
      case "no_hosts_remaining":
        state.notices.push("Keine Hosts mehr übrig – der Lauf wurde abgebrochen.");
        break;
      default: break;
    }
  }

  /* -- Ansicht ---------------------------------------------------------- */

  AW.views.run = {
    label: "Lauf", title: "Lauf", cap: "runs.view",

    async mount(container, route) {
      const runId = route.segments[0];
      if (!runId) { AW.go("runs"); return; }

      let meta = null;
      let state = { plays: [], tasks: {}, task_order: [], hosts: {}, stats: {},
                    notices: [], current_task: null, progress: {} };
      let lines = [];
      let selectedTask = null;
      let taskView = "matrix";
      let bottom = null;   // Untere Zeile: nebeneinander (Liste) oder untereinander (Matrix)
      try {
        const stored = localStorage.getItem("aw.taskView");
        if (stored === "liste" || stored === "matrix") taskView = stored;
      } catch (err) { /* ohne gemerkte Auswahl eben die Matrix */ }
      let socket = null;
      let dirty = false;
      let renderTimer = null;
      let finishedToastShown = false;
      // Serie: die anderen Laeufe, die mit diesem zusammen gestartet wurden
      const seriesHost = h("div", {});
      let seriesRuns = [];
      let seriesTimer = null;
      let seriesFollow = true;
      try { seriesFollow = sessionStorage.getItem("aw.seriesFollow") !== "0"; } catch (err) { /* egal */ }

      /* Kopfbereich */
      const titleNode = h("h1", { text: "Lauf " + runId });
      const subNode = h("div", { class: "sub" });
      const badgeRow = h("div", { class: "btn-row" });
      const actions = h("div", { class: "btn-row" });
      const statsHost = h("div", { class: "grid stats", style: { marginBottom: "16px" } });
      const noticeHost = h("div", {});
      const hostsHost = h("div", { class: "hosts" });
      const hostsCount = h("span", { class: "faint small" });
      const tasksHost = h("div", { class: "tasks" });
      // Die Matrix wird waehrend eines Laufs mehrmals pro Sekunde neu gezeichnet.
      // Der scrollende Rahmen muss dabei dasselbe Element bleiben - ein neues
      // (oder kurz aus dem Dokument genommenes) beginnt wieder oben links.
      const matrixWrap = h("div", { class: "matrix-wrap" });
      const matrixKey = h("div", {});
      const matrixLegend = h("div", {});
      const tasksWrap = h("div", { class: "list-scroll" }, tasksHost);
      const viewToggle = h("div", { class: "seg" },
        ...[["matrix", "Matrix"], ["liste", "Liste"]].map(([value, label]) =>
          h("button", { class: "small" + (taskView === value ? " on" : ""),
            onclick: () => {
              taskView = value;
              try { localStorage.setItem("aw.taskView", value); } catch (err) { /* egal */ }
              if (bottom) bottom.className = "run-bottom " + (value === "matrix" ? "stack" : "split wide-left");
              for (const button of viewToggle.children) {
                button.classList.toggle("on", button.textContent === label);
              }
              renderTasks();
            } }, label)));

      /* Protokoll */
      const consoleNode = h("div", { class: "console" });
      const autoScroll = h("input", { type: "checkbox", checked: true });
      const wrapToggle = h("input", { type: "checkbox", checked: true });
      const onlyProblems = h("input", { type: "checkbox" });
      const logSearch = h("input", { type: "search", placeholder: "im Protokoll suchen …" });
      let searchTerm = "";

      function lineMatchesFilter(text) {
        if (onlyProblems.checked) {
          const plain = AW.stripAnsi(text);
          if (!/fatal:|FAILED|failed=|unreachable|ERROR|WARNING|\*\*\*/i.test(plain)) return false;
        }
        if (searchTerm && !AW.stripAnsi(text).toLowerCase().includes(searchTerm)) return false;
        return true;
      }

      function lineNode(text) {
        const node = h("span", { class: "ln" });
        if (searchTerm) {
          const plain = AW.stripAnsi(text);
          const index = plain.toLowerCase().indexOf(searchTerm);
          if (index >= 0) {
            node.appendChild(document.createTextNode(plain.slice(0, index)));
            node.appendChild(h("mark", { text: plain.slice(index, index + searchTerm.length) }));
            node.appendChild(document.createTextNode(plain.slice(index + searchTerm.length) + "\n"));
            return node;
          }
        }
        node.appendChild(AW.ansiToFragment(text + "\n"));
        return node;
      }

      function renderConsole() {
        const visible = lines.filter(lineMatchesFilter).slice(-MAX_RENDER);
        AW.clear(consoleNode);
        const frag = document.createDocumentFragment();
        for (const text of visible) frag.appendChild(lineNode(text));
        consoleNode.appendChild(frag);
        if (autoScroll.checked) consoleNode.scrollTop = consoleNode.scrollHeight;
      }

      function appendLines(incoming) {
        for (const text of incoming) {
          lines.push(text);
          if (lines.length > MAX_LINES) lines.shift();
        }
        const atBottom = consoleNode.scrollHeight - consoleNode.scrollTop -
                         consoleNode.clientHeight < 60;
        if (searchTerm || onlyProblems.checked) { renderConsole(); return; }
        const frag = document.createDocumentFragment();
        for (const text of incoming) frag.appendChild(lineNode(text));
        consoleNode.appendChild(frag);
        while (consoleNode.childElementCount > MAX_RENDER) consoleNode.firstChild.remove();
        if (autoScroll.checked && atBottom) consoleNode.scrollTop = consoleNode.scrollHeight;
      }

      consoleNode.addEventListener("scroll", () => {
        const atBottom = consoleNode.scrollHeight - consoleNode.scrollTop -
                         consoleNode.clientHeight < 60;
        if (!atBottom && autoScroll.checked) autoScroll.checked = false;
      });
      logSearch.addEventListener("input", AW.debounce(() => {
        searchTerm = logSearch.value.toLowerCase().trim();
        renderConsole();
      }, 220));
      onlyProblems.addEventListener("change", renderConsole);
      wrapToggle.addEventListener("change", () => {
        consoleNode.style.whiteSpace = wrapToggle.checked ? "pre-wrap" : "pre";
      });
      autoScroll.addEventListener("change", () => {
        if (autoScroll.checked) consoleNode.scrollTop = consoleNode.scrollHeight;
      });

      /* -- Kopf und Kennzahlen ------------------------------------------ */

      function renderHead() {
        if (!meta) return;
        const request = meta.request || {};
        titleNode.textContent = request.playbook || runId;
        const bits = [
          request.limit ? "--limit " + request.limit : "ganzes Inventory",
          (request.tags || []).length ? "--tags " + request.tags.join(",") : null,
          (request.skip_tags || []).length ? "--skip-tags " + request.skip_tags.join(",") : null,
          request.check ? "Probelauf (--check)" : null,
          request.diff ? "--diff" : null,
          request.forks ? "--forks " + request.forks : null,
          request.verbosity ? "-" + "v".repeat(request.verbosity) : null,
        ].filter(Boolean);
        const sel = meta.selection;
        AW.mount(subNode,
          h("span", { class: "mono", text: bits.join("  ·  ") }),
          sel ? h("details", { class: "sel-info small" },
            h("summary", {}, h("span", { class: "badge tiny changed",
              text: "nur ausgewählte Schritte: " + sel.selected + " von " + sel.total })),
            h("div", { class: "fields-row mt" },
              h("div", {}, h("div", { class: "tiny faint mb", text: "ausgeführt" }),
                h("ul", { class: "small", style: { margin: "0", paddingLeft: "18px" } },
                  ...(sel.kept || []).map((label) => h("li", { text: label })))),
              h("div", {}, h("div", { class: "tiny faint mb", text: "weggelassen" }),
                h("ul", { class: "small faint", style: { margin: "0", paddingLeft: "18px" } },
                  ...(sel.skipped || []).map((label) => h("li", { text: label })))))) : null,
          h("div", { class: "tiny faint mt",
            text: "Lauf " + runId + " · ausgelöst von " + (request.user || "–") +
                  " (" + (AW.runsHelpers.SOURCE_LABELS[request.source] || request.source) + ")" +
                  " · Start " + AW.fmtTime(meta.created_at) +
                  (request.label ? " · " + request.label : "") }));

        AW.mount(badgeRow, statusBadge(meta.status),
          meta.rc !== null && meta.rc !== undefined
            ? h("span", { class: "badge plain", title: meta.rc_meaning || "",
                          text: "rc " + meta.rc }) : null,
          meta.rc_meaning ? h("span", { class: "small faint", text: meta.rc_meaning }) : null);

        const active = meta.status === "running" || meta.status === "queued";
        AW.clear(actions);
        if (active && AW.can("runs.cancel")) {
          actions.appendChild(h("button", { class: "danger", onclick: cancelRun },
            icon("stop"), "Abbrechen"));
        }
        if (!active && AW.can("runs.start")) {
          actions.appendChild(h("button", { onclick: repeatRun }, icon("refresh"), "Erneut starten"));
        }
        actions.appendChild(h("a", { class: "btn", href: "/api/runs/" + encodeURIComponent(runId) + "/log?download=1",
          download: "" }, icon("download"), h("span", { class: "hide-xs", text: "Protokoll" })));
        if (!active && AW.can("runs.cancel")) {
          actions.appendChild(h("button", { class: "ghost icon", title: "Lauf löschen",
            onclick: deleteRun }, icon("trash")));
        }

        const progress = meta.progress || {};
        const counts = meta.counts || {};
        AW.mount(statsHost,
          h("div", { class: "stat" }, h("div", { class: "k", text: "Dauer" }),
            h("div", { class: "v", text: AW.fmtDuration(meta.duration) })),
          h("div", { class: "stat" }, h("div", { class: "k", text: "Schritte" }),
            h("div", { class: "v" }, String(progress.tasks_done || 0),
              h("small", { text: " / " + (progress.tasks_total || "?") })),
            h("div", { style: { marginTop: "7px" } }, AW.runsHelpers.progressBar(meta))),
          h("div", { class: "stat" }, h("div", { class: "k", text: "Hosts" }),
            h("div", { class: "v", text: String(Object.keys(state.hosts).length || meta.host_count || 0) })),
          h("div", { class: "stat" }, h("div", { class: "k", text: "ok / geändert" }),
            h("div", { class: "v" }, h("span", { class: "c-ok", text: String(counts.ok || 0) }),
              h("small", { text: " / " }), h("span", { class: "c-changed", text: String(counts.changed || 0) }))),
          h("div", { class: "stat" }, h("div", { class: "k", text: "Fehler" }),
            h("div", { class: "v" },
              h("span", { class: (counts.failed || counts.unreachable) ? "c-failed" : "",
                          text: String((counts.failed || 0) + (counts.unreachable || 0)) }),
              counts.tolerated
                ? h("small", { title: "Nicht erreichbar, im Inventory aber als optional markiert",
                               text: " + " + counts.tolerated + " optional" })
                : null)));

        const notices = (state.notices || []).concat(meta.error ? [meta.error] : []);
        AW.clear(noticeHost);
        if (meta.status === "interrupted") {
          noticeHost.appendChild(h("div", { class: "notice warn" },
            h("strong", { text: "Dieser Lauf wurde nicht zu Ende geführt" }),
            h("div", { class: "small mt", text:
              "Der Dienst wurde beendet, während das Playbook lief. Was Ansible bis dahin " +
              "gemacht hat, steht im Protokoll – der tatsächliche Zustand der Hosts ist offen." })));
        }
        if (meta.status === "queued" && meta.request && meta.request.after) {
          noticeHost.appendChild(h("div", { class: "notice small" },
            "Wartet, bis der vorige Lauf der Serie fertig ist: ",
            h("a", { href: AW.linkTo("run", { segments: [meta.request.after] }), text: meta.request.after })));
        }
        for (const text of notices) {
          noticeHost.appendChild(h("div", { class: "notice warn small", text }));
        }
      }

      /* -- Serie -------------------------------------------------------- */

      const SERIES_ICONS = { success: "✓", failed: "✗", error: "✗", cancelled: "–",
                             interrupted: "!", running: "▶", queued: "…" };

      async function loadSeries() {
        const batch = meta && meta.request && meta.request.batch_id;
        if (!batch) return;
        try {
          const data = await API.get("/api/runs?batch=" + encodeURIComponent(batch) + "&limit=100");
          seriesRuns = (data.runs || []).slice().sort((a, b) =>
            (a.request.batch_index || 0) - (b.request.batch_index || 0));
        } catch (err) { return; }
        renderSeries();
        const anyActive = seriesRuns.some((r) => r.status === "running" || r.status === "queued");
        clearTimeout(seriesTimer);
        if (anyActive) seriesTimer = setTimeout(loadSeries, 3000);
        // Mitlaufen: ist dieser Lauf fertig und der naechste gestartet, dorthin wechseln
        const mineDone = meta.status !== "running" && meta.status !== "queued";
        if (seriesFollow && mineDone && followArmed) {
          const index = meta.request.batch_index || 0;
          const next = seriesRuns.find((r) => (r.request.batch_index || 0) > index &&
                                              (r.status === "running" || r.status === "queued"));
          if (next && next.status === "running") {
            followArmed = false;
            toast("Weiter mit Lauf " + next.request.batch_index + " der Serie: " + next.request.playbook, "info");
            AW.go("run", { segments: [next.id] });
          }
        }
      }
      // Nur weiterspringen, wenn man diesen Lauf aktiv verfolgt hat
      let followArmed = false;

      function renderSeries() {
        const request = (meta && meta.request) || {};
        if (!request.batch_id || !seriesRuns.length) { AW.clear(seriesHost); return; }
        const active = seriesRuns.filter((r) => r.status === "running" || r.status === "queued");
        const done = seriesRuns.filter((r) => r.status === "success").length;
        const mode = request.batch_mode === "parallel" ? "gleichzeitig"
          : "nacheinander" + (request.stop_on_failure ? ", Stopp bei Fehler" : "");
        const followBox = h("input", { type: "checkbox", checked: seriesFollow, style: { width: "auto" },
          onchange: (event) => {
            seriesFollow = event.target.checked;
            try { sessionStorage.setItem("aw.seriesFollow", seriesFollow ? "1" : "0"); } catch (err) { /* egal */ }
          } });
        AW.mount(seriesHost, h("div", { class: "card", style: { marginBottom: "16px" } },
          h("div", { class: "btn-row" },
            h("strong", { text: "Serie: Lauf " + request.batch_index + " von " + request.batch_total }),
            h("span", { class: "small faint", text: mode + " · " + done + " erfolgreich" +
                                                     (active.length ? " · " + active.length + " offen" : "") }),
            h("div", { class: "grow" }),
            request.batch_mode === "sequential" && active.length
              ? h("label", { class: "small", style: { display: "inline-flex", gap: "6px", alignItems: "center" } },
                  followBox, "automatisch zum nächsten Lauf") : null,
            active.length && AW.can("runs.cancel")
              ? h("button", { class: "small danger", onclick: cancelSeries }, icon("stop", 13), "Serie abbrechen")
              : null,
            !active.length && AW.can("runs.start")
              ? h("button", { class: "small", onclick: () => AW.go("start", {
                  playbooks: seriesRuns.map((r) => r.request.playbook).join("|"),
                  limit: request.limit || "", check: request.check ? "1" : "", diff: request.diff ? "1" : "",
                  forks: request.forks || "", verbosity: request.verbosity || "",
                  batch_mode: request.batch_mode, stop: request.stop_on_failure ? "1" : "0" }) },
                  icon("refresh", 13), "Serie erneut starten")
              : null),
          h("div", { class: "series-runs" }, ...seriesRuns.map((r) => h("a", {
            class: (r.id === runId ? "cur " : "") + "st-" + r.status,
            href: AW.linkTo("run", { segments: [r.id] }),
            title: (AW.STATUS_LABELS[r.status] || r.status) + (r.error ? " – " + r.error : ""),
          },
            h("span", { class: "c-" + ({ success: "ok", failed: "failed", error: "failed",
                                         cancelled: "skipped", running: "changed" }[r.status] || "skipped"),
                        text: SERIES_ICONS[r.status] || "?" }),
            h("span", { text: r.request.batch_index + ". " + r.request.playbook }))))));
      }

      async function cancelSeries() {
        const ok = await AW.confirmDialog({ title: "Ganze Serie abbrechen?",
          body: "Der laufende Lauf wird abgebrochen, alle wartenden werden nicht mehr gestartet.",
          confirmLabel: "Serie abbrechen", danger: true });
        if (!ok) return;
        try {
          await API.post("/api/runs/batch/" + encodeURIComponent(meta.request.batch_id) + "/cancel", {});
          toast("Serie abgebrochen", "warn");
          loadSeries();
        } catch (err) { fail(err, "Abbruch nicht möglich"); }
      }

      /* -- Hostmatrix --------------------------------------------------- */

      function renderHosts() {
        const names = Object.keys(state.hosts).sort();
        hostsCount.textContent = names.length ? names.length + " Hosts" : "";
        AW.clear(hostsHost);
        if (!names.length) {
          hostsHost.appendChild(h("div", { class: "faint small",
            text: meta && meta.status === "queued"
              ? "Der Lauf wartet noch auf einen freien Platz."
              : "Noch keine Hostmeldungen – Ansible startet gerade." }));
          return;
        }
        const tolerated = new Set((meta && meta.tolerated_hosts) || []);
        for (const name of names) {
          const host = state.hosts[name];
          const counts = host.counts || {};
          const isTolerated = tolerated.has(name);
          const dotClass = host.state === "laeuft" ? "s-running"
            : (host.state === "failed" && !isTolerated) ? "s-failed"
            : (host.state === "unreachable" && !isTolerated) ? "s-unreachable"
            : isTolerated ? "s-skipped"
            : (host.state === "fertig" || host.state === "bereit") ? "s-ok" : "s-waiting";
          hostsHost.appendChild(h("div", { class: "host " + host.state +
                                                  (isTolerated ? " optional-unreachable" : "") },
            h("div", { class: "host-top" },
              h("span", { class: "state-dot " + dotClass +
                                 (host.state === "laeuft" ? " pulse" : "") }),
              h("span", { class: "host-name", title: name, text: name }),
              isTolerated
                ? h("span", { class: "badge plain tiny",
                              title: "Nicht erreichbar – im Inventory als optional markiert, " +
                                     "zählt daher nicht als Fehler",
                              text: "optional" })
                : null,
              h("span", { class: "tiny faint", text: HOST_STATE_LABELS[host.state] || host.state })),
            h("div", { class: "host-task", title: host.current_task_name || "",
              text: host.current_task_name
                ? "▶ " + host.current_task_name
                : (host.last_duration !== null && host.last_duration !== undefined
                    ? "letzter Schritt " + AW.fmtDuration(host.last_duration) : "") }),
            h("div", { class: "host-counts" },
              h("span", { class: "c-ok" }, "ok ", h("b", { text: String(counts.ok || 0) })),
              h("span", { class: "c-changed" }, "geänd. ", h("b", { text: String(counts.changed || 0) })),
              counts.failed ? h("span", { class: "c-failed" }, "fehl. ", h("b", { text: String(counts.failed) })) : null,
              counts.unreachable ? h("span", { class: "c-unreachable" }, "unerr. ", h("b", { text: String(counts.unreachable) })) : null,
              counts.skipped ? h("span", { class: "c-skipped" }, "übersp. ", h("b", { text: String(counts.skipped) })) : null),
            host.last_error ? h("div", { class: isTolerated ? "host-err faint" : "host-err",
                                         title: host.last_error,
                                         text: host.last_error }) : null));
        }
      }

      /* -- Schritte ----------------------------------------------------- */

      function renderTasks() {
        if (taskView === "matrix") { renderMatrix(); return; }
        tasksWrap.className = "list-scroll";
        if (tasksWrap.firstChild !== tasksHost || tasksWrap.childNodes.length !== 1) {
          AW.mount(tasksWrap, tasksHost);
        }
        const scroll = tasksWrap.scrollTop;
        AW.clear(tasksHost);
        if (!state.task_order.length) {
          tasksHost.appendChild(AW.emptyState("Noch keine Schritte."));
          return;
        }
        const seen = new Set();
        for (const play of state.plays) {
          tasksHost.appendChild(h("div", { class: "play-head" },
            icon("server", 13),
            h("span", { text: play.name }),
            h("span", { class: "pat", text: (play.pattern || []).join(",") }),
            play.check_mode ? h("span", { class: "badge plain tiny", text: "Probelauf" }) : null,
            h("div", { class: "grow" }),
            h("span", { class: "tiny faint", text: (play.hosts || []).length + " Hosts" })));
          for (const uuid of play.tasks) {
            seen.add(uuid);
            tasksHost.appendChild(taskRow(state.tasks[uuid]));
          }
        }
        for (const uuid of state.task_order) {
          if (!seen.has(uuid)) tasksHost.appendChild(taskRow(state.tasks[uuid]));
        }
        tasksWrap.scrollTop = scroll;
      }

      /* Reihenfolge der Schritte, mit Markierung wo ein Play beginnt. */
      function orderedTasks() {
        const out = [];
        const seen = new Set();
        for (const play of state.plays) {
          let first = true;
          for (const uuid of play.tasks) {
            const task = state.tasks[uuid];
            if (!task) continue;
            seen.add(uuid);
            out.push({ task, play, playStart: first });
            first = false;
          }
        }
        for (const uuid of state.task_order) {
          if (!seen.has(uuid) && state.tasks[uuid]) {
            out.push({ task: state.tasks[uuid], play: null, playStart: false });
          }
        }
        return out;
      }

      const MARK_LABELS = {
        "m-ok": "ok", "m-changed": "geändert", "m-failed": "fehlgeschlagen",
        "m-unreachable": "nicht erreichbar", "m-skipped": "übersprungen",
        "m-ignored": "Fehler, ignoriert", "m-running": "läuft",
        "m-none": "nicht ausgeführt",
      };

      function cellMark(task, hostName) {
        const result = (task.results || {})[hostName];
        if (result) {
          const cls = result.status === "failed" ? (result.ignored ? "m-ignored" : "m-failed")
            : result.status === "unreachable" ? "m-unreachable"
            : result.status === "changed" ? "m-changed"
            : result.status === "skipped" ? "m-skipped" : "m-ok";
          const extra = result.duration !== null && result.duration !== undefined
            ? " · " + AW.fmtDuration(result.duration) : "";
          return { cls, title: MARK_LABELS[cls] + extra + (result.msg ? " · " + result.msg.slice(0, 80) : "") };
        }
        if ((task.running || []).includes(hostName)) return { cls: "m-running", title: "läuft gerade" };
        return { cls: "m-none", title: "für diesen Host nicht ausgeführt" };
      }

      function renderMatrix() {
        tasksWrap.className = "";
        const entries = orderedTasks();
        const hosts = Object.keys(state.hosts).sort();
        if (!entries.length || !hosts.length) {
          AW.mount(tasksWrap, AW.emptyState(
            meta && meta.status === "queued"
              ? "Der Lauf wartet noch auf einen freien Platz."
              : "Noch keine Schritte."));
          return;
        }
        // Geruest nur einmal einhaengen, danach nur noch den Inhalt tauschen
        if (tasksWrap.firstChild !== matrixWrap) {
          AW.mount(tasksWrap, matrixWrap, matrixKey, matrixLegend);
        }
        const keepTop = matrixWrap.scrollTop;
        const keepLeft = matrixWrap.scrollLeft;
        const tolerated = new Set((meta && meta.tolerated_hosts) || []);

        const headCells = [h("th", { class: "host-col", text: "Host" })];
        for (const entry of entries) {
          const counts = entry.task.counts || {};
          headCells.push(h("th", {
            class: (counts.failed ? "has-failed " : "") + (entry.playStart ? "play-start" : ""),
            title: (entry.play ? entry.play.name + " · " : "") + entry.task.name,
            onclick: () => showTask(entry.task.uuid),
          }, String(entry.task.order + 1)));
        }

        const rows = [];
        for (const name of hosts) {
          const host = state.hosts[name];
          const cells = [h("td", { class: "host-col", title: name },
            name,
            tolerated.has(name)
              ? h("span", { class: "matrix-host-state faint",
                            title: "Im Inventory als optional markiert – Unerreichbarkeit ist kein Fehler",
                            text: "opt" })
              : (host.state === "laeuft"
                  ? h("span", { class: "matrix-host-state", text: "▶" })
                  : null))];
          for (const entry of entries) {
            const mark = cellMark(entry.task, name);
            cells.push(h("td", {
              class: "cell" + (entry.playStart ? " play-start" : ""),
              title: name + " · " + entry.task.name + ": " + mark.title,
              onclick: () => showTask(entry.task.uuid),
            }, h("span", { class: "mark " + mark.cls })));
          }
          rows.push(h("tr", {}, cells));
        }

        const legend = h("div", { class: "matrix-legend" },
          ...entries.map((entry) => h("div", {
            title: entry.task.name,
            onclick: () => showTask(entry.task.uuid),
          },
            h("span", { class: "n", text: (entry.task.order + 1) + "." }),
            h("span", { class: "t", text: entry.task.name }))));

        const key = h("div", { class: "matrix-key" },
          ...["m-ok", "m-changed", "m-failed", "m-ignored", "m-unreachable", "m-skipped", "m-none"]
            .map((cls) => h("span", {}, h("span", { class: "mark " + cls }), MARK_LABELS[cls])));

        matrixWrap.replaceChildren(
          h("table", { class: "matrix" },
            h("thead", {}, h("tr", {}, headCells)),
            h("tbody", {}, rows)));
        matrixKey.replaceChildren(key);
        matrixLegend.replaceChildren(legend);
        matrixWrap.scrollTop = keepTop;
        matrixWrap.scrollLeft = keepLeft;
      }

      function taskRow(task) {
        if (!task) return null;
        const counts = task.counts || {};
        const dots = [];
        const names = Object.keys(task.results || {}).sort();
        for (const name of names) {
          const result = task.results[name];
          const cls = result.status === "failed" && !result.ignored ? "s-failed"
            : result.status === "unreachable" ? "s-unreachable"
            : result.status === "changed" ? "s-changed"
            : result.status === "skipped" ? "s-skipped" : "s-ok";
          dots.push(h("span", { class: "state-dot " + cls,
                                title: name + ": " + (RESULT_LABELS[result.status] || result.status) }));
        }
        for (const name of task.running || []) {
          dots.push(h("span", { class: "state-dot s-running pulse", title: name + ": läuft" }));
        }
        const durations = names.map((n) => task.results[n].duration).filter((d) => d !== null && d !== undefined);
        const maxDuration = durations.length ? Math.max.apply(null, durations) : null;
        const isRunning = (task.running || []).length > 0;
        return h("div", {
          class: "task" + (counts.failed ? " has-failed" : "") +
                 (selectedTask === task.uuid ? " on" : ""),
          onclick: () => showTask(task.uuid),
        },
          h("div", { class: "task-num", text: String(task.order + 1) }),
          h("div", { class: "task-main" },
            h("div", { class: "task-name" },
              task.is_handler ? h("span", { class: "badge plain tiny", text: "Handler" }) : null,
              " " + task.name,
              task.no_log ? h("span", { class: "badge plain tiny", text: "no_log" }) : null),
            h("div", { class: "task-meta", title: task.path,
                       text: [task.action, task.path].filter(Boolean).join("  ·  ") }),
            dots.length ? h("div", { class: "task-dots" }, dots) : null),
          h("div", { class: "task-right" },
            isRunning ? h("span", { class: "spinner small" }) : null,
            maxDuration !== null ? h("span", { class: "task-dur", text: AW.fmtDuration(maxDuration) }) : null,
            icon("chevronR", 14)));
      }

      /* -- Schritt-Details ---------------------------------------------- */

      async function showTask(uuid) {
        selectedTask = uuid;
        renderTasks();
        const task = state.tasks[uuid];
        if (!task) return;
        const names = Object.keys(task.results || {}).sort();
        const body = h("div", {});

        body.appendChild(h("dl", { class: "kv mb" },
          h("dt", { text: "Modul" }), h("dd", { text: task.action || "–" }),
          h("dt", { text: "Quelle" }), h("dd", { text: task.path || "–" }),
          h("dt", { text: "Art" }), h("dd", { text: task.is_handler ? "Handler" : "Task" })));

        if (task.no_log) {
          body.appendChild(h("div", { class: "notice warn small" },
            "Dieser Schritt ist mit no_log markiert. Ergebnisse werden absichtlich nicht angezeigt."));
        }

        if (names.length) {
          const rows = names.map((name) => {
            const result = task.results[name];
            return h("tr", {},
              h("td", { class: "nowrap" },
                h("span", { class: "badge " + (result.status === "changed" ? "changed" :
                  result.status === "failed" ? (result.ignored ? "changed" : "failed") :
                  result.status === "unreachable" ? "unreachable" :
                  result.status === "skipped" ? "skipped" : "ok") },
                  RESULT_LABELS[result.status] || result.status),
                result.ignored ? h("span", { class: "tiny faint", text: " ignoriert" }) : null),
              h("td", { class: "mono", text: name }),
              h("td", { class: "num nowrap", text: AW.fmtDuration(result.duration) }),
              h("td", { class: "num", text: result.rc === null || result.rc === undefined ? "–" : String(result.rc) }),
              h("td", { class: "wrap-any small",
                text: result.censored ? "(unterdrückt)" :
                      (result.msg || result.stderr || (result.item_count ? result.item_count + " Elemente" : "–")) }));
          });
          body.appendChild(h("div", { class: "table-wrap card pad-0" },
            h("table", {}, h("thead", {}, h("tr", {},
              h("th", { text: "Ergebnis" }), h("th", { text: "Host" }),
              h("th", { class: "num", text: "Dauer" }), h("th", { class: "num", text: "rc" }),
              h("th", { text: "Meldung" }))), h("tbody", {}, rows))));
        } else {
          body.appendChild(h("div", { class: "notice small", text: "Für diesen Schritt liegen noch keine Ergebnisse vor." }));
        }

        if ((task.items || []).length) {
          body.appendChild(h("details", { class: "box mt" },
            h("summary", { text: "Schleifen-Elemente (" + task.items.length + ")" }),
            h("div", {}, h("div", { class: "table-wrap" }, h("table", {},
              h("thead", {}, h("tr", {}, h("th", { text: "Host" }), h("th", { text: "Ergebnis" }),
                h("th", { text: "Element" }), h("th", { text: "Meldung" }))),
              h("tbody", {}, ...task.items.map((item) => h("tr", {},
                h("td", { class: "mono small", text: item.host }),
                h("td", {}, h("span", { class: "badge " + (item.status === "failed" ? "failed" :
                  item.status === "changed" ? "changed" : item.status === "skipped" ? "skipped" : "ok") },
                  RESULT_LABELS[item.status] || item.status)),
                h("td", { class: "mono small wrap-any", text: String(item.item === null || item.item === undefined ? "–" : item.item) }),
                h("td", { class: "small wrap-any", text: item.msg || "" })))))))));
        }

        for (const entry of task.diffs || []) {
          for (const part of entry.diff || []) {
            const text = part.prepared || buildDiffText(part);
            if (!text) continue;
            body.appendChild(h("details", { class: "box mt", open: (task.diffs || []).length === 1 },
              h("summary", { text: "Änderung auf " + entry.host + (part.path ? " – " + part.path : "") }),
              h("div", {}, h("pre", { class: "diff" }, AW.diffToFragment(text)))));
          }
        }

        const rawBox = h("div", { class: "mt" },
          h("button", { class: "small", onclick: async (event) => {
            event.target.disabled = true;
            try {
              const data = await API.get("/api/runs/" + encodeURIComponent(runId) +
                "/events?limit=400&task=" + encodeURIComponent(uuid));
              AW.mount(rawBox, h("pre", { class: "diff",
                text: data.events.map((e) => JSON.stringify(e, null, 1)).join("\n") }));
            } catch (err) { fail(err, "Ereignisse nicht abrufbar"); }
          } }, icon("eye"), "Rohereignisse dieses Schritts anzeigen"));
        body.appendChild(rawBox);

        modal({ title: "Schritt " + (task.order + 1) + ": " + task.name,
                width: "900px", body });
      }

      function buildDiffText(part) {
        if (part.before === undefined && part.after === undefined) return "";
        const before = String(part.before === undefined ? "" : part.before).split("\n");
        const after = String(part.after === undefined ? "" : part.after).split("\n");
        const out = ["--- vorher", "+++ nachher"];
        for (const line of before) out.push("-" + line);
        for (const line of after) out.push("+" + line);
        return out.join("\n");
      }

      /* -- Aktionen ----------------------------------------------------- */

      async function cancelRun() {
        const ok = await confirmDialog({
          title: "Lauf abbrechen?",
          body: "Ansible wird unterbrochen. Schritte, die auf den Hosts schon ausgeführt wurden, " +
                "bleiben ausgeführt – es wird nichts zurückgerollt.",
          confirmLabel: "Ja, abbrechen", danger: true,
        });
        if (!ok) return;
        try {
          await API.post("/api/runs/" + encodeURIComponent(runId) + "/cancel");
          toast("Abbruch angefordert", "ok");
        } catch (err) { fail(err, "Abbruch nicht möglich"); }
      }

      async function deleteRun() {
        const ok = await confirmDialog({
          title: "Lauf löschen?",
          body: "Protokoll und Ereignisse dieses Laufs werden entfernt.",
          confirmLabel: "Löschen", danger: true,
        });
        if (!ok) return;
        try {
          await API.del("/api/runs/" + encodeURIComponent(runId));
          toast("Lauf gelöscht", "ok");
          AW.go("runs");
        } catch (err) { fail(err, "Löschen nicht möglich"); }
      }

      function repeatRun() {
        const request = meta.request || {};
        try {
          if (request.selection) {
            sessionStorage.setItem("aw.repeatSelection", JSON.stringify({
              playbook: request.playbook, sha256: request.selection.sha256,
              keep: request.selection.keep || [] }));
          } else {
            sessionStorage.removeItem("aw.repeatSelection");
          }
        } catch (err) { /* ohne Speicher startet die Wiederholung mit allen Schritten */ }
        AW.go("start", {
          playbook: request.playbook || "", limit: request.limit || "",
          tags: (request.tags || []).join(","), skip_tags: (request.skip_tags || []).join(","),
          check: request.check ? "1" : "", diff: request.diff ? "1" : "",
          forks: request.forks || "", verbosity: request.verbosity || "",
        });
      }

      /* -- Aufbau ------------------------------------------------------- */

      AW.mount(container,
        h("div", { class: "page-head" },
          h("div", { class: "grow" },
            h("div", { class: "btn-row", style: { marginBottom: "4px" } },
              h("a", { href: AW.linkTo("runs"), class: "small" }, "‹ alle Läufe"),
              badgeRow),
            titleNode, subNode),
          actions),
        seriesHost, noticeHost, statsHost,
        h("div", { class: "card pad-0", style: { marginBottom: "16px" } },
          h("div", { class: "card-head" }, icon("server", 14), h("h2", { text: "Hosts" }),
            h("div", { class: "grow" }), hostsCount),
          h("div", { class: "card-body" }, hostsHost)),
        bottom = h("div", { class: "run-bottom " + (taskView === "matrix" ? "stack" : "split wide-left") },
          h("div", { class: "card pad-0" },
            h("div", { class: "card-head" }, icon("list", 14), h("h2", { text: "Schritte" }),
              h("div", { class: "grow" }),
              viewToggle,
              h("span", { class: "tiny faint hide-xs", text: "anklicken für Details" })),
            tasksWrap),
          h("div", { class: "card pad-0" },
            h("div", { class: "card-head" }, icon("terminal", 14), h("h2", { text: "Protokoll" }),
              h("div", { class: "grow" })),
            h("div", { class: "card-body" },
              h("div", { class: "log-toolbar" },
                logSearch,
                h("label", { class: "check" }, onlyProblems, h("span", { text: "nur Auffälligkeiten" })),
                h("label", { class: "check" }, autoScroll, h("span", { text: "mitlaufen" })),
                h("label", { class: "check" }, wrapToggle, h("span", { text: "umbrechen" })),
                h("div", { class: "grow" }),
                h("button", { class: "small ghost", title: "Protokolltext kopieren",
                  onclick: () => AW.copyText(lines.map(AW.stripAnsi).join("\n")) }, "kopieren")),
              consoleNode))));

      /* -- Daten laden und live halten ---------------------------------- */

      function scheduleRender() {
        dirty = true;
        if (renderTimer) return;
        renderTimer = setTimeout(() => {
          renderTimer = null;
          if (!dirty) return;
          dirty = false;
          renderHead();
          renderHosts();
          renderTasks();
        }, 250);
      }

      function applySnapshot(snapshot) {
        if (snapshot.meta) meta = snapshot.meta;
        if (snapshot.state) {
          state = Object.assign({ plays: [], tasks: {}, task_order: [], hosts: {},
                                  stats: {}, notices: [] }, snapshot.state);
        }
        if (snapshot.log_tail) {
          lines = snapshot.log_tail.slice();
          renderConsole();
        }
        renderHead();
        renderHosts();
        renderTasks();
      }

      try {
        applySnapshot(await API.get("/api/runs/" + encodeURIComponent(runId)));
      } catch (err) {
        AW.mount(container, h("div", { class: "notice error" },
          h("strong", { text: "Lauf nicht gefunden" }),
          h("div", { class: "small mt", text: err.detail || String(err) }),
          h("div", { class: "mt" }, h("a", { class: "btn", href: AW.linkTo("runs") }, "Zur Übersicht"))));
        return;
      }

      const connNote = h("div", {});
      container.insertBefore(connNote, noticeHost);

      socket = API.socket("/ws/runs/" + encodeURIComponent(runId), {
        onOpen: () => AW.clear(connNote),
        onReconnect: (attempt) => {
          AW.mount(connNote, h("div", { class: "notice warn small" },
            "Live-Verbindung unterbrochen – neuer Versuch (" + attempt + ") …"));
        },
        onMessage: (message) => {
          if (message.type === "init") { applySnapshot(message); return; }
          if (message.type === "log") { appendLines(message.lines || []); return; }
          if (message.type === "events") {
            for (const event of message.events || []) applyEvent(state, event);
            if (message.progress && meta) meta.progress = message.progress;
            scheduleRender();
            return;
          }
          if (message.type === "status") {
            const wasActive = meta && (meta.status === "running" || meta.status === "queued");
            meta = message.meta;
            if (meta.request && meta.request.batch_id) {
              if (wasActive && meta.status !== "running" && meta.status !== "queued") followArmed = true;
              loadSeries();
            }
            if (message.state) state = Object.assign(state, message.state);
            scheduleRender();
            if (!finishedToastShown && meta.status !== "running" && meta.status !== "queued") {
              finishedToastShown = true;
              const kind = meta.status === "success" ? "ok" :
                           (meta.status === "cancelled" ? "warn" : "error");
              toast("Lauf " + (AW.STATUS_LABELS[meta.status] || meta.status) +
                    " nach " + AW.fmtDuration(meta.duration), kind, 8000);
            }
            return;
          }
          if (message.type === "overflow") {
            AW.mount(connNote, h("div", { class: "notice warn small" },
              "Es kamen mehr Meldungen als darstellbar – ein Teil wurde übersprungen. " +
              "Das vollständige Protokoll steht im Download."));
          }
        },
      });

      const ticker = setInterval(() => {
        if (meta && (meta.status === "running" || meta.status === "queued")) {
          meta.duration = Math.round(((Date.now() / 1000) - (meta.started_at || meta.created_at)) * 10) / 10;
          renderHead();
        }
      }, 1000);

      loadSeries();
      return () => {
        if (socket) socket.close();
        clearInterval(ticker); clearTimeout(renderTimer); clearTimeout(seriesTimer);
      };
    },
  };
})(window.AW);
