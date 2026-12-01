"use strict";

const app = document.getElementById("app");

// --------------------------- API helpers ---------------------------
async function api(path, options) {
  const res = await fetch(path, options);
  if (!res.ok) {
    let detail = res.statusText;
    try {
      detail = (await res.json()).detail || detail;
    } catch (_) {}
    throw new Error(detail);
  }
  return res.json();
}

const getJSON = (p) => api(p);
const postJSON = (p, body) =>
  api(p, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
const putJSON = (p, body) =>
  api(p, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
const del = (p) => api(p, { method: "DELETE" });

function el(html) {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

function esc(s) {
  return String(s == null ? "" : s).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

// Danger confirmation: the user must type the confirmation word (default
// "delete", matched case-insensitively; pass an upper-case word such as
// "DELETE" to require the exact casing) before the action proceeds.
// Resolves true when confirmed, false when cancelled/dismissed.
function confirmDelete(message, word = "delete") {
  return new Promise((resolve) => {
    const overlay = el(`
      <div class="editor-overlay">
        <div class="editor-panel confirm-panel">
          <div class="editor-head">
            <strong>Confirm deletion</strong>
            <span class="muted">${esc(message)}</span>
          </div>
          <label class="muted">Type <strong>${esc(word)}</strong> to confirm.</label>
          <input type="text" class="confirm-input" placeholder="${esc(word)}" autocomplete="off" />
          <div class="editor-tools">
            <span class="editor-spacer"></span>
            <button class="secondary" data-act="cancel">Cancel</button>
            <button class="danger" data-act="confirm" disabled>Delete</button>
          </div>
        </div>
      </div>
    `);
    document.body.appendChild(overlay);
    const input = overlay.querySelector(".confirm-input");
    const confirmBtn = overlay.querySelector('[data-act="confirm"]');
    // An upper-case word (e.g. "DELETE") demands the exact casing; a plain
    // lower-case one stays forgiving.
    const strict = word !== word.toLowerCase();
    const matches = () =>
      strict
        ? input.value.trim() === word
        : input.value.trim().toLowerCase() === word.toLowerCase();
    const done = (result) => {
      document.removeEventListener("keydown", onKey);
      overlay.remove();
      resolve(result);
    };
    function onKey(e) {
      if (e.key === "Escape") done(false);
      else if (e.key === "Enter" && matches()) done(true);
    }
    input.addEventListener("input", () => {
      confirmBtn.disabled = !matches();
    });
    confirmBtn.addEventListener("click", () => matches() && done(true));
    overlay
      .querySelector('[data-act="cancel"]')
      .addEventListener("click", () => done(false));
    overlay.addEventListener("pointerdown", (e) => {
      if (e.target === overlay) done(false);
    });
    document.addEventListener("keydown", onKey);
    input.focus();
  });
}

// --------------------------- Router ---------------------------
const routes = [
  [/^\/albums$/, viewAlbums],
  [/^\/jobs$/, viewJobs],
  [/^\/upload$/, viewUpload],
  [/^\/photos$/, viewPhotos],
  [/^\/photo\/(\d+)$/, viewPhotoDetail],
  [/^\/people$/, viewPeople],
  [/^\/relations$/, viewRelations],
  [/^\/person\/(\d+)$/, viewPerson],
];

function router() {
  const hash = location.hash.replace(/^#/, "") || "/albums";
  const path = hash.split("?")[0];
  updateAlbumChip();
  for (const [re, handler] of routes) {
    const m = path.match(re);
    if (m) {
      handler(...m.slice(1));
      return;
    }
  }
  location.hash = "#/albums";
}

window.addEventListener("hashchange", router);
window.addEventListener("load", router);

function setView(node) {
  app.innerHTML = "";
  app.appendChild(node);
}

// --------------------------- Active album ---------------------------
function getActiveAlbum() {
  const id = localStorage.getItem("activeAlbumId");
  if (!id) return null;
  return { id: Number(id), name: localStorage.getItem("activeAlbumName") || `Album ${id}` };
}

function setActiveAlbum(id, name) {
  localStorage.setItem("activeAlbumId", String(id));
  localStorage.setItem("activeAlbumName", name || "");
  updateAlbumChip();
}

function updateAlbumChip() {
  const chip = document.getElementById("albumChip");
  if (!chip) return;
  const a = getActiveAlbum();
  chip.textContent = a ? `📁 ${a.name}` : "No album";
}

// --------------------------- Upload ---------------------------
function viewUpload() {
  const active = getActiveAlbum();
  const view = el(`
    <div>
      <h1>Upload photos</h1>
      <div class="uploader">
        <p class="muted">Uploading to <strong>${active ? esc(active.name) : "no album"}</strong>.
          ${active ? "" : `Pick one in <a href="#/albums">Albums</a> first.`}<br/>
          Take photos with your camera, then pick them here. Full resolution is preserved.</p>
        <input type="file" accept="image/*" multiple id="fileInput" />
        <button id="uploadBtn" disabled>Upload</button>
        <div class="upload-list" id="uploadList"></div>
      </div>
    </div>
  `);
  const input = view.querySelector("#fileInput");
  const btn = view.querySelector("#uploadBtn");
  const list = view.querySelector("#uploadList");

  input.addEventListener("change", () => {
    btn.disabled = input.files.length === 0;
  });

  btn.addEventListener("click", async () => {
    if (!input.files.length) return;
    btn.disabled = true;
    btn.textContent = "Uploading…";
    list.innerHTML = "";
    const fd = new FormData();
    for (const f of input.files) fd.append("files", f);
    const album = getActiveAlbum();
    if (album) fd.append("album_id", String(album.id));
    try {
      const data = await api("/api/upload", { method: "POST", body: fd });
      for (const r of data.results) {
        list.appendChild(
          el(
            `<div class="upload-row"><span>${esc(r.filename)}</span><span class="tag ${r.status}">${r.status}</span></div>`
          )
        );
      }
      btn.textContent = "Done — upload more";
      input.value = "";
    } catch (e) {
      list.appendChild(el(`<div class="upload-row"><span>Error</span><span>${esc(e.message)}</span></div>`));
      btn.textContent = "Upload";
    } finally {
      btn.disabled = false;
    }
  });

  setView(view);
}

// --------------------------- Photos grid ---------------------------
async function viewPhotos() {
  const active = getActiveAlbum();
  if (!active) {
    location.hash = "#/albums";
    return;
  }
  const params = new URLSearchParams(location.hash.split("?")[1] || "");
  const filter = params.get("filter") || "all";

  const view = el(`
    <div>
      <h1>Photos <span class="muted">— ${esc(active.name)}</span></h1>
      <div class="toolbar">
        <a href="#/photos?filter=all" class="chip ${filter === "all" ? "active" : ""}">All</a>
        <a href="#/photos?filter=untagged" class="chip ${filter === "untagged" ? "active" : ""}">Needs tagging</a>
        <span class="toolbar-spacer"></span>
        <a href="#/albums" class="chip">Switch album</a>
        <a href="#/upload" class="chip">Upload</a>
      </div>
      <div id="gridWrap"></div>
    </div>
  `);
  setView(view);

  const wrap = view.querySelector("#gridWrap");
  try {
    const { photos } = await getJSON(
      `/api/photos?filter=${filter}&album_id=${active.id}`
    );
    if (!photos.length) {
      wrap.appendChild(
        el(`<div class="empty">No photos in this album. <a href="#/upload">Upload some</a>.</div>`)
      );
      return;
    }
    const grid = el(`<div class="grid"></div>`);
    for (const p of photos) {
      let badge = "";
      if (p.align_pending) badge = `<span class="badge">aligning…</span>`;
      else if (!p.processed || p.detect_pending) badge = `<span class="badge">detecting…</span>`;
      else if (p.untagged_count > 0)
        badge = `<span class="badge warn">${p.untagged_count} to tag</span>`;
      else if (p.face_count > 0) badge = `<span class="badge ok">tagged</span>`;
      else badge = `<span class="badge">no faces</span>`;
      const card = el(
        `<div class="card">${badge}<img loading="lazy" src="/media/${esc(p.display_filename || p.filename)}?size=200" alt=""/></div>`
      );
      card.addEventListener("click", () => (location.hash = `#/photo/${p.id}`));
      grid.appendChild(card);
    }
    wrap.appendChild(grid);
  } catch (e) {
    wrap.appendChild(el(`<div class="empty">${esc(e.message)}</div>`));
  }
}

// --------------------------- Photo detail ---------------------------
const SVGNS = "http://www.w3.org/2000/svg";

// Face-box visibility chosen while browsing one person's photos.
let personOverlayPref = { personId: null, show: true };

// Where the photo was opened from: `#/photo/:id?person=N` browses that person's
// photos (timeline order); otherwise the active album grid.
function photoContext() {
  const params = new URLSearchParams(location.hash.split("?")[1] || "");
  const personId = Number(params.get("person")) || null;
  return personId
    ? {
        personId,
        query: `?person=${personId}`,
        backHash: `#/person/${personId}`,
        backLabel: "← Back to person",
      }
    : { personId: null, query: "", backHash: "#/photos", backLabel: "← Back to photos" };
}

async function setupNav(view, photo, id) {
  const prevBtn = view.querySelector(".nav-prev");
  const nextBtn = view.querySelector(".nav-next");
  const ctx = photoContext();
  const go = (pid) => (location.hash = `#/photo/${pid}${ctx.query}`);
  let prevId = null;
  let nextId = null;

  // Keyboard: ←/→ move Prev/Next, Esc returns to the grid. Registered up front
  // so Esc works even before neighbours load; self-removes once the view is gone.
  function onKey(e) {
    if (!view.isConnected) {
      window.removeEventListener("keydown", onKey);
      return;
    }
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (document.querySelector(".editor-overlay")) return; // a modal owns the keys
    if (e.key === "ArrowLeft" && prevId != null) {
      e.preventDefault();
      go(prevId);
    } else if (e.key === "ArrowRight" && nextId != null) {
      e.preventDefault();
      go(nextId);
    } else if (e.key === "Escape") {
      e.preventDefault();
      location.hash = ctx.backHash;
    }
  }
  window.addEventListener("keydown", onKey);

  try {
    const { photos } = await getJSON(
      ctx.personId
        ? `/api/persons/${ctx.personId}/photos`
        : `/api/photos?filter=all&album_id=${photo.album_id}`
    );
    if (!view.isConnected) return;
    const ids = photos.map((p) => p.id);
    const i = ids.indexOf(Number(id));
    if (i === -1) return;
    prevId = i > 0 ? ids[i - 1] : null;
    nextId = i < ids.length - 1 ? ids[i + 1] : null;
    if (prevId != null) {
      prevBtn.disabled = false;
      prevBtn.addEventListener("click", () => go(prevId));
    }
    if (nextId != null) {
      nextBtn.disabled = false;
      nextBtn.addEventListener("click", () => go(nextId));
    }
  } catch {
    /* leave Prev/Next disabled */
  }
}

async function viewPhotoDetail(id) {
  const navCtx = photoContext();
  const view = el(`
    <div>
      <div class="toolbar detail-nav">
        <a class="back" href="${navCtx.backHash}">${navCtx.backLabel}</a>
        <span class="toolbar-spacer"></span>
        <button class="chip nav-prev" disabled>← Prev</button>
        <button class="chip nav-next" disabled>Next →</button>
      </div>
      <div class="detail">
        <div class="stage-col">
          <div class="stage" id="stage"></div>
          <div class="stage-tools" id="stageTools"></div>
          <div id="descWrap"></div>
        </div>
        <div class="side" id="side"></div>
      </div>
    </div>
  `);
  setView(view);

  const stage = view.querySelector("#stage");
  const side = view.querySelector("#side");
  const descWrap = view.querySelector("#descWrap");
  const stageTools = view.querySelector("#stageTools");
  let photo, persons;
  try {
    [photo, persons] = await Promise.all([
      getJSON(`/api/photos/${id}`),
      getJSON(`/api/persons`),
    ]);
  } catch (e) {
    stage.appendChild(el(`<div class="empty">${esc(e.message)}</div>`));
    return;
  }

  // Prev/Next navigate within the context grid (album or person), in its order.
  setupNav(view, photo, id);

  // Which image space we're viewing: "aligned" (perspective-corrected) or
  // "original". Auto-follows the aligned copy once it exists unless the user
  // explicitly toggles.
  let space = photo.has_edit ? "aligned" : "original";
  let spaceLocked = false;

  // Whether the face polygons/labels are drawn over the photo (view-only).
  // Within a person context the choice carries over while browsing Prev/Next.
  let showOverlay =
    navCtx.personId && personOverlayPref.personId === navCtx.personId
      ? personOverlayPref.show
      : true;

  const dims = () =>
    space === "aligned"
      ? [photo.width || 1, photo.height || 1]
      : [photo.original_width || photo.width || 1, photo.original_height || photo.height || 1];
  const srcName = () =>
    space === "aligned"
      ? photo.edited_filename || photo.display_filename || photo.filename
      : photo.filename;

  const img = el(`<img src="/media/${esc(srcName())}" alt=""/>`);
  const overlay = document.createElementNS(SVGNS, "svg");
  overlay.setAttribute("class", "face-overlay");
  overlay.setAttribute("preserveAspectRatio", "xMidYMid meet");
  const labels = el(`<div class="face-labels"></div>`);
  stage.appendChild(img);
  stage.appendChild(overlay);
  stage.appendChild(labels);

  // Date + description editor (persists across face reloads).
  const guess =
    photo.pinned_year != null
      ? `≈ ${Math.floor(photo.pinned_year)} — placed manually on a person timeline`
      : photo.estimated_year != null
        ? `≈ ${Math.floor(photo.estimated_year)} — estimated from faces and ages`
        : "";
  const descBox = el(`
    <div class="desc-box">
      <label class="desc-label" for="photoDate">Date</label>
      <input id="photoDate" class="desc-input date-input" type="text" maxlength="10"
        autocomplete="off" placeholder="YYYY/MM/DD" value="${esc(photo.date || "")}"/>
      <div class="desc-hint muted">YYYY, YYYY/MM or YYYY/MM/DD${guess ? ` · undated: ${esc(guess)}` : ""}</div>
      <label class="desc-label">Description</label>
      <textarea class="desc-input" rows="3" placeholder="Add a note about this photo…">${esc(photo.description || "")}</textarea>
      <div class="desc-actions">
        <button class="save desc-save">Save</button>
        <span class="desc-status muted"></span>
      </div>
    </div>
  `);
  descWrap.appendChild(descBox);
  const dateInput = descBox.querySelector(".date-input");
  const descInput = descBox.querySelector("textarea.desc-input");
  const descStatus = descBox.querySelector(".desc-status");
  const DATE_RE = /^\d{4}(\/\d{1,2}(\/\d{1,2})?)?$/;
  dateInput.addEventListener("input", () => {
    const v = dateInput.value.trim();
    dateInput.classList.toggle("invalid", v !== "" && !DATE_RE.test(v));
  });
  const saveDesc = async () => {
    const date = dateInput.value.trim();
    if (date && !DATE_RE.test(date)) {
      descStatus.textContent = "Date must be YYYY, YYYY/MM or YYYY/MM/DD";
      return;
    }
    descStatus.textContent = "Saving…";
    try {
      const res = await postJSON(`/api/photos/${id}/description`, {
        description: descInput.value,
        date,
      });
      photo.description = res.description;
      photo.date = res.date;
      dateInput.value = res.date;
      dateInput.classList.remove("invalid");
      descStatus.textContent = "Saved";
    } catch (e) {
      descStatus.textContent = e.message;
    }
  };
  descBox.querySelector(".desc-save").addEventListener("click", saveDesc);
  dateInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") saveDesc();
  });

  // datalist for autocomplete
  const datalistId = "personsList";
  const datalist = el(`<datalist id="${datalistId}"></datalist>`);
  for (const p of persons.persons) {
    datalist.appendChild(el(`<option value="${esc(p.name)}"></option>`));
  }
  side.appendChild(datalist);

  function polyOf(f) {
    let poly = space === "aligned" ? f.poly_aligned : f.poly_original;
    if (!poly || !poly.length) {
      poly =
        f.poly_original && f.poly_original.length
          ? f.poly_original
          : [
              [f.x, f.y],
              [f.x + f.w, f.y],
              [f.x + f.w, f.y + f.h],
              [f.x, f.y + f.h],
            ];
    }
    return poly;
  }

  function render() {
    const [W, H] = dims();
    overlay.setAttribute("viewBox", `0 0 ${W} ${H}`);
    overlay.innerHTML = "";
    labels.innerHTML = "";
    side.querySelectorAll(".face-item, .side-head, .empty, .stage-note").forEach((n) => n.remove());

    refreshTools();

    if (photo.align_pending) {
      side.appendChild(
        el(`<div class="empty">Aligning image…<br/><span class="muted">boxes update when it's ready</span></div>`)
      );
    }
    if (!photo.processed || photo.detect_pending) {
      side.appendChild(
        el(`<div class="empty">Detecting faces…<br/><span class="muted">this runs in the background</span></div>`)
      );
      return;
    }
    if (!photo.faces.length) {
      side.appendChild(el(`<div class="empty">No faces detected.</div>`));
      return;
    }

    side.appendChild(el(`<div class="side-head"><strong>${photo.faces.length} face(s)</strong></div>`));

    photo.faces.forEach((f, i) => {
      const named = f.person_id != null;
      const poly = polyOf(f);
      const pointsAttr = poly.map((p) => `${p[0]},${p[1]}`).join(" ");
      const polyEl = document.createElementNS(SVGNS, "polygon");
      polyEl.setAttribute("points", pointsAttr);
      polyEl.setAttribute("class", `facepoly ${named ? "named" : ""}`);
      overlay.appendChild(polyEl);

      const [W2, H2] = dims();
      const cx = (poly.reduce((s, p) => s + p[0], 0) / poly.length / W2) * 100;
      const cy = (poly.reduce((s, p) => s + p[1], 0) / poly.length / H2) * 100;
      const label = el(
        `<div class="facelabel ${named ? "named" : ""}" style="left:${cx}%;top:${cy}%">${i + 1}${named ? ": " + esc(f.person_name) : ""}</div>`
      );
      labels.appendChild(label);

      const suggested = !named && f.suggested_person_name != null;
      const item = el(`
        <div class="face-item ${named ? "named" : ""}" data-fid="${f.id}">
          <div><span class="num-pill">${i + 1}</span>
            <span class="muted"> confidence ${(f.confidence * 100).toFixed(0)}%</span></div>
          ${suggested ? `<div class="suggestion">Looks like <strong>${esc(f.suggested_person_name)}</strong> (${(f.suggested_score * 100).toFixed(0)}%) <button class="confirm">Confirm</button></div>` : ""}
          <div class="row">
            <input type="text" list="${datalistId}" placeholder="Type a name…"
              value="${named ? esc(f.person_name) : ""}" />
            <button class="save">Save</button>
          </div>
          <label class="use-recog" title="Include this face in the recognition index">
            <input type="checkbox" class="recog" ${f.use_for_recognition !== false ? "checked" : ""} />
            Use for face recognition
          </label>
          <div class="row">
            ${named ? `<button class="secondary clear">Remove name</button>` : ""}
            <button class="danger notface">Not a face</button>
          </div>
        </div>
      `);
      side.appendChild(item);

      const confirmBtn = item.querySelector(".confirm");
      if (confirmBtn)
        confirmBtn.addEventListener("click", async () => {
          try {
            await postJSON(`/api/faces/${f.id}/assign`, {
              person_id: f.suggested_person_id,
            });
            await reload();
          } catch (e) {
            alert(e.message);
          }
        });

      const input = item.querySelector("input");
      const highlight = (on) => {
        polyEl.classList.toggle("active", on);
      };
      polyEl.addEventListener("click", () => {
        input.focus();
        item.scrollIntoView({ behavior: "smooth", block: "center" });
      });
      input.addEventListener("focus", () => highlight(true));
      input.addEventListener("blur", () => highlight(false));

      const save = async () => {
        const name = input.value.trim();
        if (!name) return;
        try {
          await postJSON(`/api/faces/${f.id}/assign`, { name });
          await reload();
        } catch (e) {
          alert(e.message);
        }
      };
      item.querySelector(".save").addEventListener("click", save);
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") save();
      });

      const recogBox = item.querySelector(".recog");
      recogBox.addEventListener("change", async () => {
        try {
          await postJSON(`/api/faces/${f.id}/recognition`, {
            enabled: recogBox.checked,
          });
          await reload();
        } catch (e) {
          recogBox.checked = !recogBox.checked;
          alert(e.message);
        }
      });

      const clearBtn = item.querySelector(".clear");
      if (clearBtn)
        clearBtn.addEventListener("click", async () => {
          await postJSON(`/api/faces/${f.id}/unassign`, {});
          await reload();
        });

      item.querySelector(".notface").addEventListener("click", async () => {
        if (!confirm("Remove this detection?")) return;
        await del(`/api/faces/${f.id}`);
        await reload();
      });
    });
  }

  async function reload() {
    [photo, persons] = await Promise.all([
      getJSON(`/api/photos/${id}`),
      getJSON(`/api/persons`),
    ]);
    datalist.innerHTML = "";
    for (const p of persons.persons)
      datalist.appendChild(el(`<option value="${esc(p.name)}"></option>`));
    applyPhoto(photo);
  }

  // Apply a fresh photo payload (from a fetch or an SSE push) and re-render.
  function applyPhoto(next) {
    photo = next;
    if (!spaceLocked && photo.has_edit) space = "aligned";
    if (space === "aligned" && !photo.has_edit) space = "original";
    const src = `/media/${esc(srcName())}`;
    if (!img.src.endsWith(src)) img.src = src;
    render();
    ensureStream();
  }

  // --- Static stage tools (built once; visibility refreshed on render) ---
  const drawBtn = el(`<button class="secondary draw-toggle">+ Add face box</button>`);
  const drawHint = el(`<span class="muted draw-hint" hidden>Drag on the photo to mark a face.</span>`);
  const overlayBtn = el(`<button class="secondary overlay-toggle active">Hide face boxes</button>`);
  const adjustBtn = el(`<button class="secondary">✂ Adjust / Crop</button>`);
  const rerunBtn = el(`<button class="secondary">↻ Rerun face detection</button>`);
  const resetBtn = el(`<button class="secondary" hidden>↩ Revert to original</button>`);
  const deletePhotoBtn = el(`<button class="danger">🗑 Delete photo</button>`);
  const spaceToggle = el(`
    <span class="space-toggle" hidden>
      <button data-sp="aligned">Aligned</button>
      <button data-sp="original">Original</button>
    </span>
  `);
  const statusNote = el(`<span class="muted stage-status"></span>`);
  stageTools.appendChild(drawBtn);
  stageTools.appendChild(overlayBtn);
  stageTools.appendChild(adjustBtn);
  stageTools.appendChild(rerunBtn);
  stageTools.appendChild(resetBtn);
  stageTools.appendChild(deletePhotoBtn);
  stageTools.appendChild(spaceToggle);
  stageTools.appendChild(drawHint);
  stageTools.appendChild(statusNote);

  function applyOverlayVisibility() {
    stage.classList.toggle("no-overlay", !showOverlay);
    overlayBtn.classList.toggle("active", showOverlay);
    overlayBtn.textContent = showOverlay ? "Hide face boxes" : "Show face boxes";
  }
  overlayBtn.addEventListener("click", () => {
    showOverlay = !showOverlay;
    if (navCtx.personId)
      personOverlayPref = { personId: navCtx.personId, show: showOverlay };
    applyOverlayVisibility();
  });
  applyOverlayVisibility();

  adjustBtn.addEventListener("click", () => openAdjustEditor(id, reload));
  rerunBtn.addEventListener("click", async () => {
    try {
      await postJSON(`/api/photos/${id}/rerun-detection`, {});
      await reload();
    } catch (e) {
      alert(e.message);
    }
  });
  resetBtn.addEventListener("click", async () => {
    if (!confirm("Discard the crop and go back to the original photo?")) return;
    try {
      await postJSON(`/api/photos/${id}/warp/reset`, {});
      spaceLocked = false;
      space = "original";
      await reload();
    } catch (e) {
      alert(e.message);
    }
  });
  deletePhotoBtn.addEventListener("click", async () => {
    const ok = await confirmDelete(
      "This permanently removes the photo and its face tags."
    );
    if (!ok) return;
    try {
      await del(`/api/photos/${id}`);
      closeStream();
      location.hash = navCtx.backHash;
    } catch (e) {
      alert(e.message);
    }
  });
  spaceToggle.querySelectorAll("button").forEach((b) => {
    b.addEventListener("click", () => {
      space = b.dataset.sp;
      spaceLocked = true;
      img.src = `/media/${esc(srcName())}`;
      render();
      syncSideHeight();
    });
  });

  function refreshTools() {
    resetBtn.hidden = !photo.has_edit;
    spaceToggle.hidden = !photo.has_edit;
    spaceToggle.querySelectorAll("button").forEach((b) => {
      b.classList.toggle("active", b.dataset.sp === space);
    });
    rerunBtn.disabled = photo.detect_pending || photo.align_pending;
    let note = "";
    if (photo.align_pending) note = "Aligning…";
    else if (photo.detect_pending) note = "Detecting…";
    statusNote.textContent = note;
  }

  let drawMode = false;
  function setDrawMode(on) {
    drawMode = on;
    stage.classList.toggle("drawing", on);
    drawBtn.classList.toggle("active", on);
    drawBtn.textContent = on ? "Cancel" : "+ Add face box";
    drawHint.hidden = !on;
  }
  drawBtn.addEventListener("click", () => setDrawMode(!drawMode));

  let draft = null;
  let startX = 0;
  let startY = 0;

  function frac(e) {
    const rect = stage.getBoundingClientRect();
    const fx = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const fy = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
    return [fx, fy];
  }

  stage.addEventListener("pointerdown", (e) => {
    if (!drawMode) return;
    e.preventDefault();
    [startX, startY] = frac(e);
    draft = el(
      `<div class="facebox draft" style="left:${startX * 100}%;top:${startY * 100}%;width:0;height:0"></div>`
    );
    stage.appendChild(draft);
    stage.setPointerCapture(e.pointerId);
  });

  stage.addEventListener("pointermove", (e) => {
    if (!draft) return;
    const [fx, fy] = frac(e);
    draft.style.left = Math.min(fx, startX) * 100 + "%";
    draft.style.top = Math.min(fy, startY) * 100 + "%";
    draft.style.width = Math.abs(fx - startX) * 100 + "%";
    draft.style.height = Math.abs(fy - startY) * 100 + "%";
  });

  async function finishDraft(e) {
    if (!draft) return;
    const [fx, fy] = frac(e);
    const left = Math.min(fx, startX);
    const top = Math.min(fy, startY);
    const w = Math.abs(fx - startX);
    const h = Math.abs(fy - startY);
    draft.remove();
    draft = null;
    setDrawMode(false);
    if (w < 0.01 || h < 0.01) return; // ignore accidental clicks
    const [W, H] = dims();
    try {
      await postJSON(`/api/photos/${id}/faces`, {
        x: left * W,
        y: top * H,
        w: w * W,
        h: h * H,
        space,
      });
      await reload();
    } catch (err) {
      alert(err.message);
    }
  }

  stage.addEventListener("pointerup", finishDraft);
  stage.addEventListener("pointercancel", () => {
    if (draft) {
      draft.remove();
      draft = null;
    }
    setDrawMode(false);
  });

  if (img.complete) render();
  else img.addEventListener("load", render);

  // Keep the face list the same height as the image so it scrolls beside it.
  const isNarrow = () => window.matchMedia("(max-width: 760px)").matches;
  function syncSideHeight() {
    if (isNarrow()) {
      side.style.maxHeight = "";
      side.style.overflowY = "";
      return;
    }
    const h = stage.getBoundingClientRect().height;
    if (h > 0) {
      side.style.maxHeight = h + "px";
      side.style.overflowY = "auto";
    }
  }
  if (img.complete) syncSideHeight();
  else img.addEventListener("load", syncSideHeight);
  const onResize = () => {
    if (!document.body.contains(view)) {
      window.removeEventListener("resize", onResize);
      return;
    }
    syncSideHeight();
  };
  window.addEventListener("resize", onResize);

  // Reactive updates: subscribe to a server-sent event stream that pushes the
  // photo detail the instant background work (align/detect) changes state.
  let stream = null;
  function closeStream() {
    if (stream) {
      stream.close();
      stream = null;
    }
  }
  function ensureStream() {
    const pending = !photo.processed || photo.detect_pending || photo.align_pending;
    if (!document.body.contains(view)) {
      closeStream();
      return;
    }
    if (!pending) {
      closeStream();
      return;
    }
    if (stream) return;
    stream = new EventSource(`/api/photos/${id}/stream`);
    stream.onmessage = (ev) => {
      if (!document.body.contains(view)) {
        closeStream();
        return;
      }
      try {
        applyPhoto(JSON.parse(ev.data));
      } catch {
        /* ignore malformed frame */
      }
    };
    const stop = () => closeStream();
    stream.addEventListener("done", stop);
    stream.addEventListener("gone", stop);
    // A "timeout" frame closes the long-lived stream; reopen if still pending.
    stream.addEventListener("timeout", () => {
      closeStream();
      ensureStream();
    });
    stream.onerror = () => {
      if (!document.body.contains(view)) closeStream();
    };
  }
  ensureStream();
}

// --------------------- Perspective correction editor ---------------------
async function openAdjustEditor(id, onDone) {
  let info;
  try {
    info = await getJSON(`/api/photos/${id}/adjust`);
  } catch (e) {
    alert(e.message);
    return;
  }

  const DEFAULT_QUAD = [
    [0.05, 0.05],
    [0.95, 0.05],
    [0.95, 0.95],
    [0.05, 0.95],
  ];
  const clamp = (v) => Math.min(1, Math.max(0, v));
  const rotateCW = (cs) => cs.map((c) => ({ x: 1 - c.y, y: c.x }));

  const overlay = el(`
    <div class="editor-overlay">
      <div class="editor-panel">
        <div class="editor-head">
          <strong>Adjust photo</strong>
          <span class="muted">Drag the 4 corners onto the edges of the real photo.</span>
        </div>
        <div class="editor-canvas-wrap"><canvas class="editor-canvas"></canvas></div>
        <div class="editor-tools">
          <button class="secondary" data-act="rotate">⟳ Rotate 90°</button>
          <button class="secondary" data-act="auto">⤢ Auto-detect edges</button>
          <span class="editor-spacer"></span>
          <button class="secondary" data-act="cancel">Cancel</button>
          <button class="save" data-act="apply">Apply</button>
        </div>
        <div class="editor-status muted"></div>
      </div>
    </div>
  `);
  document.body.appendChild(overlay);

  const canvas = overlay.querySelector(".editor-canvas");
  const ctx = canvas.getContext("2d");
  const status = overlay.querySelector(".editor-status");

  const ow = info.original_width || 1;
  const oh = info.original_height || 1;

  let rotation = 0;
  let corners = (info.suggestion || DEFAULT_QUAD).map(([x, y]) => ({ x, y }));
  if (info.current && Array.isArray(info.current.points) && info.current.points.length === 4) {
    rotation = (((info.current.rotation || 0) % 360) + 360) % 360;
    corners = info.current.points.map(([x, y]) => ({ x, y }));
  }
  status.textContent = info.current
    ? "Loaded your previous crop."
    : info.detected
    ? "Corners set from auto-detected edges — drag to fine-tune."
    : "Couldn't auto-detect edges — drag the corners onto the photo.";

  const dispDims = () => (rotation % 180 === 0 ? [ow, oh] : [oh, ow]);
  const view = { cw: 0, ch: 0 };

  function layout() {
    const [dw, dh] = dispDims();
    const maxW = Math.min(window.innerWidth - 80, 900);
    const maxH = window.innerHeight - 220;
    const scale = Math.min(maxW / dw, maxH / dh, 1);
    view.cw = Math.max(1, Math.round(dw * scale));
    view.ch = Math.max(1, Math.round(dh * scale));
    canvas.width = view.cw;
    canvas.height = view.ch;
  }

  function draw() {
    ctx.clearRect(0, 0, view.cw, view.ch);
    ctx.save();
    ctx.translate(view.cw / 2, view.ch / 2);
    ctx.rotate((rotation * Math.PI) / 180);
    const scale = view.cw / dispDims()[0];
    ctx.drawImage(img, (-ow * scale) / 2, (-oh * scale) / 2, ow * scale, oh * scale);
    ctx.restore();

    const pts = corners.map((c) => ({ x: c.x * view.cw, y: c.y * view.ch }));
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#38bdf8";
    ctx.fillStyle = "rgba(56,189,248,0.12)";
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    pts.forEach((p) => {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 9, 0, Math.PI * 2);
      ctx.fillStyle = "#0ea5e9";
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = "#fff";
      ctx.stroke();
    });
  }

  const rerender = () => {
    layout();
    draw();
  };

  const img = new Image();
  img.onload = rerender;
  img.onerror = () => {
    status.textContent = "Could not load the original image.";
  };
  img.src = `/media/${esc(info.filename || "")}`;

  function canvasPoint(e) {
    const rect = canvas.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * view.cw;
    const py = ((e.clientY - rect.top) / rect.height) * view.ch;
    return { px, py };
  }

  let dragIdx = -1;
  canvas.addEventListener("pointerdown", (e) => {
    const { px, py } = canvasPoint(e);
    let best = -1;
    let bestD = 22 * 22;
    corners.forEach((c, i) => {
      const dx = c.x * view.cw - px;
      const dy = c.y * view.ch - py;
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    if (best >= 0) {
      dragIdx = best;
      canvas.setPointerCapture(e.pointerId);
    }
  });
  canvas.addEventListener("pointermove", (e) => {
    if (dragIdx < 0) return;
    const { px, py } = canvasPoint(e);
    corners[dragIdx] = { x: clamp(px / view.cw), y: clamp(py / view.ch) };
    draw();
  });
  const endDrag = () => (dragIdx = -1);
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);

  function close() {
    document.removeEventListener("keydown", onKey);
    overlay.remove();
  }
  function onKey(e) {
    if (e.key === "Escape") close();
  }
  document.addEventListener("keydown", onKey);
  overlay.addEventListener("pointerdown", (e) => {
    if (e.target === overlay) close();
  });

  overlay.querySelector('[data-act="rotate"]').addEventListener("click", () => {
    rotation = (rotation + 90) % 360;
    corners = rotateCW(corners);
    rerender();
  });
  overlay.querySelector('[data-act="auto"]').addEventListener("click", () => {
    let cs = (info.suggestion || DEFAULT_QUAD).map(([x, y]) => ({ x, y }));
    for (let r = rotation; r > 0; r -= 90) cs = rotateCW(cs);
    corners = cs;
    draw();
    status.textContent = info.detected
      ? "Snapped to detected edges. Fine-tune by dragging."
      : "No clear photo edges found — drag the corners manually.";
  });
  overlay.querySelector('[data-act="cancel"]').addEventListener("click", close);
  overlay.querySelector('[data-act="apply"]').addEventListener("click", async () => {
    status.textContent = "Applying…";
    try {
      await postJSON(`/api/photos/${id}/warp`, {
        rotation,
        points: corners.map((c) => [c.x, c.y]),
      });
      close();
      await onDone();
    } catch (e) {
      status.textContent = e.message;
    }
  });
}

// --------------------------- People ---------------------------
// Lowercase and strip diacritics, so "jurmala" matches "Jūrmala".
function foldText(s) {
  return (s || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

// People sort order, shared by #/people and the person page's Prev/Next nav so
// both walk the list in the same order. Persisted across views and reloads.
const PEOPLE_SORT_KEY = "peopleSort";

function getPeopleSort() {
  return localStorage.getItem(PEOPLE_SORT_KEY) === "photos" ? "photos" : "name";
}

function setPeopleSort(mode) {
  localStorage.setItem(PEOPLE_SORT_KEY, mode === "photos" ? "photos" : "name");
}

// Sorted copy of the /api/persons list (which arrives ordered by name).
function sortPersons(persons, mode = getPeopleSort()) {
  const byName = (a, b) => a.name.localeCompare(b.name);
  const out = persons.slice();
  out.sort(
    mode === "photos"
      ? (a, b) => b.photo_count - a.photo_count || byName(a, b)
      : byName
  );
  return out;
}

async function viewPeople() {
  const view = el(`
    <div>
      <h1>People</h1>
      <div class="toolbar">
        <input type="text" id="peopleFilter" class="people-filter"
               placeholder="Filter by name…" autocomplete="off" />
        <button class="chip" data-sort="name">A–Z</button>
        <button class="chip" data-sort="photos">Most photos</button>
        <span class="muted" id="peopleCount"></span>
      </div>
      <div class="people-list" id="peopleList"></div>
    </div>
  `);
  setView(view);
  const list = view.querySelector("#peopleList");
  const toolbar = view.querySelector(".toolbar");
  const filter = view.querySelector("#peopleFilter");
  const count = view.querySelector("#peopleCount");

  let persons;
  try {
    ({ persons } = await getJSON(`/api/persons`));
  } catch (e) {
    toolbar.remove();
    list.appendChild(el(`<div class="empty">${esc(e.message)}</div>`));
    return;
  }
  if (!persons.length) {
    toolbar.remove();
    list.appendChild(el(`<div class="empty">No people tagged yet.</div>`));
    return;
  }

  const rows = persons.map((p) => {
    const row = el(
      `<div class="person-row"><span>${esc(p.name)}</span><span class="muted">${p.photo_count} photo(s)</span></div>`
    );
    row.addEventListener("click", () => (location.hash = `#/person/${p.id}`));
    return { row, person: p, key: foldText(p.name) };
  });
  const noMatch = el(`<div class="empty" hidden>No matching people.</div>`);

  const sortBtns = [...view.querySelectorAll("[data-sort]")];
  function applySort() {
    const mode = getPeopleSort();
    for (const b of sortBtns)
      b.classList.toggle("active", b.dataset.sort === mode);
    const rank = new Map(
      sortPersons(persons, mode).map((p, i) => [p.id, i])
    );
    rows.sort((a, b) => rank.get(a.person.id) - rank.get(b.person.id));
    for (const r of rows) list.appendChild(r.row);
    list.appendChild(noMatch);
  }
  for (const b of sortBtns) {
    b.addEventListener("click", () => {
      setPeopleSort(b.dataset.sort);
      applySort();
    });
  }
  applySort();

  const label = (n) => `${n} ${n === 1 ? "person" : "people"}`;
  function applyFilter() {
    const q = foldText(filter.value.trim());
    let shown = 0;
    for (const r of rows) {
      const hit = !q || r.key.includes(q);
      r.row.hidden = !hit;
      if (hit) shown++;
    }
    noMatch.hidden = shown > 0;
    count.textContent = q
      ? `${shown} of ${label(rows.length)}`
      : label(rows.length);
  }

  filter.addEventListener("input", applyFilter);
  filter.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && filter.value) {
      filter.value = "";
      applyFilter();
    }
  });
  applyFilter();
  filter.focus();
}

// --------------------------- Relations ---------------------------
// Lazily load the vendored vis-network UMD bundle only when the Relations view
// is first opened, so the rest of the SPA never pays for it.
let _visLoader = null;
function loadVisNetwork() {
  if (window.vis && window.vis.Network) return Promise.resolve();
  if (_visLoader) return _visLoader;
  _visLoader = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "/static/vendor/vis-network.min.js";
    s.onload = () => resolve();
    s.onerror = () => {
      _visLoader = null;
      reject(new Error("Failed to load the graph library."));
    };
    document.head.appendChild(s);
  });
  return _visLoader;
}

// Node positions and the viewport are cached, so re-opening Relations shows the
// exact same map instead of a fresh layout. New relations only add edges, which
// never move anything; genuinely new people are seeded next to their neighbours
// and settled with everything else pinned.
const REL_LAYOUT_KEY = "relations.layout.v1";
function loadRelLayout() {
  try {
    const raw = localStorage.getItem(REL_LAYOUT_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw);
    return v && v.positions ? v : null;
  } catch (e) {
    return null;
  }
}
function saveRelLayout(network) {
  try {
    const positions = {};
    for (const [id, p] of Object.entries(network.getPositions())) {
      positions[id] = { x: Math.round(p.x), y: Math.round(p.y) };
    }
    const vp = network.getViewPosition();
    localStorage.setItem(
      REL_LAYOUT_KEY,
      JSON.stringify({
        positions,
        viewport: { x: vp.x, y: vp.y, scale: network.getScale() },
      })
    );
  } catch (e) {
    /* quota / private mode: the graph just lays out fresh next time */
  }
}
function clearRelLayout() {
  try {
    localStorage.removeItem(REL_LAYOUT_KEY);
  } catch (e) {}
}

// Which edge kinds are shown is a separate preference from the layout: it
// survives a Re-layout, and unlike physics it is restored as you left it.
const REL_FILTER_KEY = "relations.filters.v1";
function loadRelFilters() {
  const shown = { family: true, together: true };
  try {
    const raw = localStorage.getItem(REL_FILTER_KEY);
    if (raw) {
      const v = JSON.parse(raw) || {};
      if (typeof v.family === "boolean") shown.family = v.family;
      if (typeof v.together === "boolean") shown.together = v.together;
    }
  } catch (e) {}
  return shown;
}
function saveRelFilters(shown) {
  try {
    localStorage.setItem(REL_FILTER_KEY, JSON.stringify(shown));
  } catch (e) {}
}

async function viewRelations() {
  const view = el(`
    <div class="relations-view">
      <h1>Relations</h1>
      <div class="toolbar">
        <button class="chip active" data-toggle="family">Family / friends</button>
        <button class="chip active" data-toggle="together">Seen together</button>
        <button class="chip active" data-toggle="physics">Physics</button>
        <button class="chip" data-act="fit">Fit</button>
        <button class="chip" data-act="relayout" title="Throw the saved layout away and arrange the graph from scratch">Re-layout</button>
        <button class="chip" data-act="deduce" title="Infer relations that logically follow from the ones you entered">✨ Auto-deduce relations</button>
        <span class="muted" data-role="deduce-status"></span>
        <span class="editor-spacer"></span>
        <span class="muted graph-hint">Click a person to open · click a grey link for shared photos · dashed green = auto-deduced</span>
      </div>
      <div id="graph" class="graph-canvas"></div>
      <div id="sharedWrap" class="shared-photos"></div>
    </div>
  `);
  setView(view);
  const canvas = view.querySelector("#graph");
  const sharedWrap = view.querySelector("#sharedWrap");

  let data;
  try {
    await loadVisNetwork();
    data = await getJSON(`/api/relations/graph`);
  } catch (e) {
    canvas.appendChild(el(`<div class="empty">${esc(e.message)}</div>`));
    return;
  }

  if (!data.nodes.length) {
    canvas.appendChild(
      el(`<div class="empty">No people yet — tag some faces first.</div>`)
    );
    return;
  }

  const css = getComputedStyle(document.documentElement);
  const accent = css.getPropertyValue("--accent").trim() || "#4f8cff";
  const accent2 = css.getPropertyValue("--accent-2").trim() || "#2ecc71";
  const muted = css.getPropertyValue("--muted").trim() || "#9aa0ac";
  const text = css.getPropertyValue("--text").trim() || "#e6e8ec";
  const panel = css.getPropertyValue("--panel-2").trim() || "#20242d";
  const border = css.getPropertyValue("--border").trim() || "#2a2f3a";

  const layout = loadRelLayout();
  const savedPos = (layout && layout.positions) || {};
  const nodeDefs = data.nodes.map((n) => ({
    id: n.id,
    label: n.label,
    value: Math.max(1, n.photo_count),
    title: n.ghost
      ? "Unlinked name"
      : `${n.photo_count} photo(s)`,
    shape: "dot",
    color: n.ghost
      ? { background: panel, border: muted }
      : { background: accent, border: text },
    borderWidth: n.ghost ? 1 : 2,
    shapeProperties: { borderDashes: n.ghost ? [4, 3] : false },
    font: { color: text },
  }));
  const freshIds = [];
  for (const n of nodeDefs) {
    const p = savedPos[String(n.id)];
    if (p) {
      n.x = p.x;
      n.y = p.y;
    } else {
      freshIds.push(n.id);
    }
  }
  // Only trust the cache when it actually covers part of this graph.
  const restored = nodeDefs.length > 0 && freshIds.length < nodeDefs.length;
  const hasFresh = restored && freshIds.length > 0;
  const nodes = new vis.DataSet(nodeDefs);

  const familyEdges = data.family_edges.map((e, i) => ({
    id: `f${i}`,
    from: e.from,
    to: e.to,
    label: e.label,
    group: "family",
    arrows: "to",
    dashes: e.is_auto ? [6, 4] : false,
    color: { color: accent2, highlight: accent2, opacity: e.is_auto ? 0.7 : 1 },
    font: { color: muted, size: 11, strokeWidth: 0, align: "middle" },
    smooth: { type: "dynamic" },
  }));

  const maxWeight = data.together_edges.reduce(
    (m, e) => Math.max(m, e.weight),
    1
  );
  const togetherEdges = data.together_edges.map((e, i) => ({
    id: `t${i}`,
    from: e.from,
    to: e.to,
    group: "together",
    title: `${e.weight} shared photo(s)`,
    width: 1 + (e.weight / maxWeight) * 5,
    color: { color: muted, opacity: 0.5, highlight: accent },
    dashes: true,
    smooth: false,
  }));

  // Place brand-new people next to whoever they are linked to, so the rest of
  // the map does not have to shift to make room for them.
  if (hasFresh) {
    const neighbours = new Map();
    for (const e of [...familyEdges, ...togetherEdges]) {
      for (const [a, b] of [
        [e.from, e.to],
        [e.to, e.from],
      ]) {
        if (!neighbours.has(a)) neighbours.set(a, []);
        neighbours.get(a).push(b);
      }
    }
    for (const id of freshIds) {
      const pts = (neighbours.get(id) || [])
        .map((nb) => savedPos[String(nb)])
        .filter(Boolean);
      if (!pts.length) continue;
      const cx = pts.reduce((sum, p) => sum + p.x, 0) / pts.length;
      const cy = pts.reduce((sum, p) => sum + p.y, 0) / pts.length;
      nodes.update({
        id,
        x: cx + (Math.random() - 0.5) * 80,
        y: cy + (Math.random() - 0.5) * 80,
      });
    }
    // Pin the known people while physics settles the new ones in.
    for (const n of nodeDefs) {
      if (savedPos[String(n.id)]) {
        nodes.update({ id: n.id, fixed: { x: true, y: true } });
      }
    }
  }

  const edges = new vis.DataSet();
  const shown = loadRelFilters();
  function syncEdges() {
    edges.clear();
    if (shown.family) edges.add(familyEdges);
    if (shown.together) edges.add(togetherEdges);
  }
  syncEdges();
  for (const kind of ["family", "together"]) {
    view
      .querySelector(`[data-toggle="${kind}"]`)
      .classList.toggle("active", shown[kind]);
  }

  const network = new vis.Network(
    canvas,
    { nodes, edges },
    {
      nodes: {
        scaling: { min: 8, max: 40, label: { min: 12, max: 22 } },
      },
      edges: { selectionWidth: 2 },
      interaction: { hover: true, tooltipDelay: 120, multiselect: true },
      physics: {
        enabled: !restored || hasFresh,
        barnesHut: { gravitationalConstant: -3000, springLength: 140 },
        stabilization: { iterations: 200 },
      },
    }
  );

  const physicsBtn = view.querySelector('[data-toggle="physics"]');
  physicsBtn.classList.toggle("active", !restored || hasFresh);

  function restoreViewport() {
    const vp = layout && layout.viewport;
    if (vp) network.moveTo({ position: { x: vp.x, y: vp.y }, scale: vp.scale });
    else network.fit();
  }

  let saveTimer = null;
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (view.isConnected) saveRelLayout(network);
    }, 400);
  }

  if (restored) {
    restoreViewport();
    if (hasFresh) {
      network.once("stabilizationIterationsDone", () => {
        network.setOptions({ physics: { enabled: false } });
        physicsBtn.classList.remove("active");
        for (const n of nodeDefs) nodes.update({ id: n.id, fixed: false });
        restoreViewport();
        saveRelLayout(network);
      });
    }
  } else {
    network.once("stabilizationIterationsDone", () => saveRelLayout(network));
  }
  network.on("dragEnd", scheduleSave);
  network.on("zoom", scheduleSave);

  network.on("click", (params) => {
    const nodeId = params.nodes[0];
    if (typeof nodeId === "number") {
      location.hash = `#/person/${nodeId}`;
      return;
    }
    const edgeId = params.edges[0];
    if (edgeId != null) {
      const edge = edges.get(edgeId);
      if (edge && typeof edge.from === "number" && typeof edge.to === "number") {
        showSharedPhotos(edge.from, edge.to);
        return;
      }
    }
    // Background click: clear the panel.
    sharedWrap.innerHTML = "";
  });

  async function showSharedPhotos(aId, bId) {
    sharedWrap.innerHTML = "";
    const panel = el(`
      <div class="shared-panel">
        <div class="shared-head">
          <strong class="shared-title">Loading shared photos…</strong>
          <button class="chip shared-close" title="Close">✕</button>
        </div>
        <div class="grid shared-grid"></div>
      </div>
    `);
    sharedWrap.appendChild(panel);
    panel
      .querySelector(".shared-close")
      .addEventListener("click", () => (sharedWrap.innerHTML = ""));
    const title = panel.querySelector(".shared-title");
    const grid = panel.querySelector(".shared-grid");
    try {
      const res = await getJSON(
        `/api/relations/shared?a=${aId}&b=${bId}`
      );
      title.textContent =
        `${res.person_a.name} & ${res.person_b.name} — ` +
        `${res.photos.length} shared photo(s)`;
      if (!res.photos.length) {
        grid.appendChild(el(`<div class="empty">No shared photos.</div>`));
        return;
      }
      for (const p of res.photos) {
        const card = el(
          `<div class="card"><img loading="lazy" src="/media/${esc(
            p.display_filename || p.filename
          )}?size=200" alt=""/></div>`
        );
        card.addEventListener(
          "click",
          () => (location.hash = `#/photo/${p.id}`)
        );
        grid.appendChild(card);
      }
      panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch (e) {
      title.textContent = e.message;
    }
  }

  view.querySelectorAll("[data-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const kind = btn.dataset.toggle;
      const on = !btn.classList.contains("active");
      btn.classList.toggle("active", on);
      if (kind === "physics") {
        network.setOptions({ physics: { enabled: on } });
        if (!on) scheduleSave();
      } else {
        shown[kind] = on;
        saveRelFilters(shown);
        syncEdges();
      }
    });
  });

  view.querySelector('[data-act="fit"]').addEventListener("click", () => {
    network.once("animationFinished", scheduleSave);
    network.fit({ animation: true });
  });

  view.querySelector('[data-act="relayout"]').addEventListener("click", () => {
    clearRelLayout();
    viewRelations();
  });

  view
    .querySelector('[data-act="deduce"]')
    .addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      const status = view.querySelector('[data-role="deduce-status"]');
      btn.disabled = true;
      status.textContent = "Deducing…";
      saveRelLayout(network);
      try {
        const res = await postJSON(`/api/relations/deduce`, {});
        await viewRelations();
        const s = document.querySelector('[data-role="deduce-status"]');
        if (s) s.textContent = `Added ${res.created} auto relation(s)`;
      } catch (err) {
        status.textContent = err.message;
        btn.disabled = false;
      }
    });
}

// Prev/Next follow the /api/persons order, i.e. the same order as #/people.
function setupPersonNav(view, list, id) {
  const ids = list.map((p) => p.id);
  const i = ids.indexOf(Number(id));
  const prevId = i > 0 ? ids[i - 1] : null;
  const nextId = i !== -1 && i < ids.length - 1 ? ids[i + 1] : null;
  const prevBtn = view.querySelector(".nav-prev");
  const nextBtn = view.querySelector(".nav-next");
  if (prevId != null) {
    prevBtn.disabled = false;
    prevBtn.addEventListener("click", () => (location.hash = `#/person/${prevId}`));
  }
  if (nextId != null) {
    nextBtn.disabled = false;
    nextBtn.addEventListener("click", () => (location.hash = `#/person/${nextId}`));
  }

  function onKey(e) {
    if (!view.isConnected) {
      window.removeEventListener("keydown", onKey);
      return;
    }
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (document.querySelector(".editor-overlay")) return;
    if (e.key === "ArrowLeft" && prevId != null) {
      e.preventDefault();
      location.hash = `#/person/${prevId}`;
    } else if (e.key === "ArrowRight" && nextId != null) {
      e.preventDefault();
      location.hash = `#/person/${nextId}`;
    }
  }
  window.addEventListener("keydown", onKey);
}

async function viewPerson(id) {
  const view = el(`
    <div>
      <div class="toolbar detail-nav">
        <a class="back" href="#/people">← Back to people</a>
        <span class="toolbar-spacer"></span>
        <button class="chip nav-prev" disabled>← Prev</button>
        <button class="chip nav-next" disabled>Next →</button>
      </div>
      <h1 id="pname">Person</h1>
      <div id="editorWrap"></div>
      <h2 class="section-title">Photos</h2>
      <div id="gridWrap"></div>
    </div>
  `);
  setView(view);
  const editorWrap = view.querySelector("#editorWrap");
  const wrap = view.querySelector("#gridWrap");

  let detail, persons, photoData;
  try {
    [detail, persons, photoData] = await Promise.all([
      getJSON(`/api/persons/${id}`),
      getJSON(`/api/persons`),
      getJSON(`/api/persons/${id}/photos`),
    ]);
  } catch (e) {
    editorWrap.appendChild(el(`<div class="empty">${esc(e.message)}</div>`));
    return;
  }

  const others = persons.persons.filter((p) => p.id !== detail.id);
  const presets = detail.relation_presets || [];

  setupPersonNav(view, sortPersons(persons.persons), detail.id);
  setName();
  renderEditor();
  renderPhotos();

  function setName() {
    view.querySelector("#pname").textContent = detail.display_name || "(unnamed)";
  }

  function section(title, cls) {
    const box = el(`<fieldset class="person-section">
      <legend>${esc(title)}</legend>
      <div class="rows ${cls}-rows"></div>
      <button class="secondary add-row" type="button">+ Add</button>
    </fieldset>`);
    return {
      box,
      list: box.querySelector(".rows"),
      add: box.querySelector(".add-row"),
    };
  }

  function removeBtn() {
    const b = el(
      `<button class="danger icon-btn" type="button" title="Remove">✕</button>`
    );
    b.addEventListener("click", () => b.closest(".erow").remove());
    return b;
  }

  function nameRow(n) {
    const row = el(`<div class="erow name-row">
      <input class="v" type="text" placeholder="name" value="${esc(n.value || "")}" />
      <select class="k">
        <option value="surname">surname</option>
        <option value="nickname">nickname</option>
        <option value="maiden">maiden</option>
      </select>
    </div>`);
    row.querySelector(".k").value = n.kind || "surname";
    row.appendChild(removeBtn());
    return row;
  }

  function profRow(p) {
    const row = el(`<div class="erow prof-row">
      <input class="title" type="text" placeholder="profession" value="${esc(p.title || "")}" />
      <input class="place" type="text" placeholder="place" value="${esc(p.place || "")}" />
      <input class="sy" type="number" placeholder="from" value="${p.start_year ?? ""}" />
      <input class="ey" type="number" placeholder="to" value="${p.end_year ?? ""}" />
    </div>`);
    row.appendChild(removeBtn());
    return row;
  }

  function relRow(r) {
    const opts = presets
      .map((k) => `<option value="${esc(k)}">${esc(k)}</option>`)
      .join("");
    const peopleOpts = others
      .map((p) => `<option value="${p.id}">${esc(p.name)}</option>`)
      .join("");
    const row = el(`<div class="erow rel-row">
      <select class="kind"><option value="custom">custom…</option>${opts}</select>
      <input class="custom" type="text" placeholder="relation" value="${esc(r.custom_label || "")}" />
      <span class="relword">of</span>
      <select class="target"><option value="">— not linked —</option>${peopleOpts}</select>
      <input class="raw" type="text" placeholder="name (if unlinked)" value="${esc(r.related_name_raw || "")}" />
    </div>`);
    const kindSel = row.querySelector(".kind");
    kindSel.value = presets.includes(r.kind) ? r.kind : "custom";
    const customInput = row.querySelector(".custom");
    const toggleCustom = () => {
      customInput.style.display = kindSel.value === "custom" ? "" : "none";
    };
    kindSel.addEventListener("change", toggleCustom);
    toggleCustom();
    if (r.related_person_id != null)
      row.querySelector(".target").value = String(r.related_person_id);
    row.appendChild(removeBtn());
    return row;
  }

  function renderEditor() {
    editorWrap.innerHTML = "";
    const form = el(`<div class="person-editor"></div>`);

    form.appendChild(
      el(`<label class="field"><span>Given name</span>
        <input id="givenName" type="text" value="${esc(detail.given_name)}" /></label>`)
    );

    const estBirth =
      detail.estimated_birth_year != null ? `≈ ${Math.floor(detail.estimated_birth_year)}` : "";
    form.appendChild(
      el(`<div class="field"><span>Life span <span class="muted">(bounds the dating of their photos${estBirth ? `; birth estimated from photos ${estBirth}` : ""})</span></span>
        <div class="erow">
          <input id="birthYear" class="sy" type="number" placeholder="${esc(estBirth || "born")}" title="Birth year" value="${detail.birth_year ?? ""}" />
          <span class="relword">–</span>
          <input id="deathYear" class="ey" type="number" placeholder="died" title="Death year" value="${detail.death_year ?? ""}" />
        </div></div>`)
    );

    const namesSec = section("Surnames & nicknames", "name");
    for (const n of detail.names) namesSec.list.appendChild(nameRow(n));
    namesSec.add.addEventListener("click", () =>
      namesSec.list.appendChild(nameRow({}))
    );
    form.appendChild(namesSec.box);

    const profSec = section("Professions", "prof");
    for (const p of detail.professions) profSec.list.appendChild(profRow(p));
    profSec.add.addEventListener("click", () =>
      profSec.list.appendChild(profRow({}))
    );
    form.appendChild(profSec.box);

    const relSec = section("Relations", "rel");
    const manualRels = detail.relations.filter((r) => !r.is_auto);
    const autoRels = detail.relations.filter((r) => r.is_auto);
    for (const r of manualRels) relSec.list.appendChild(relRow(r));
    relSec.add.addEventListener("click", () => relSec.list.appendChild(relRow({})));
    if (autoRels.length) {
      const auto = el(
        `<div class="auto-rels"><span class="muted">Auto-deduced:</span></div>`
      );
      for (const r of autoRels) {
        const label =
          r.kind === "custom" ? r.custom_label || "related" : r.kind;
        const tgt = r.related_person_name || r.related_name_raw || "?";
        auto.appendChild(
          el(`<span class="auto-chip">${esc(label)} of ${esc(tgt)}</span>`)
        );
      }
      relSec.box.appendChild(auto);
    }
    const incoming = detail.incoming_relations || [];
    if (incoming.length) {
      const inc = el(
        `<div class="auto-rels incoming-rels"><span class="muted">Set on other people's pages:</span></div>`
      );
      const me = detail.display_name || "this person";
      for (const r of incoming) {
        const label =
          r.kind === "custom" ? r.custom_label || "related" : r.kind;
        const who = r.person_name || "?";
        inc.appendChild(
          el(`<a class="auto-chip${r.is_auto ? "" : " incoming-chip"}" href="#/person/${r.person_id}"
            title="${r.is_auto ? "Auto-deduced; " : ""}edit on ${esc(who)}'s page">${esc(who)} is ${esc(label)} of ${esc(me)}</a>`)
        );
      }
      relSec.box.appendChild(inc);
    }
    form.appendChild(relSec.box);

    form.appendChild(
      el(`<label class="field"><span>Notes</span>
        <textarea id="notes" rows="2">${esc(detail.notes)}</textarea></label>`)
    );

    const bar = el(`<div class="editor-tools">
      <span class="muted" id="saveStatus"></span>
      <span class="editor-spacer"></span>
      <button class="danger" id="deleteBtn">🗑 Delete person</button>
      <button class="primary" id="saveBtn">Save changes</button></div>`);
    bar.querySelector("#saveBtn").addEventListener("click", save);
    bar.querySelector("#deleteBtn").addEventListener("click", deletePerson);
    form.appendChild(bar);

    editorWrap.appendChild(form);
  }

  function intOrNull(v) {
    v = String(v).trim();
    if (!v) return null;
    const n = parseInt(v, 10);
    return Number.isNaN(n) ? null : n;
  }

  async function deletePerson() {
    const name = detail.display_name || "(unnamed)";
    const count = photoData && photoData.photos ? photoData.photos.length : 0;
    const ok = await confirmDelete(
      `Delete “${name}” everywhere? Their ${count} tagged photo(s) stay, but the ` +
        `tags, relations and all details are removed. This cannot be undone.`,
      "DELETE"
    );
    if (!ok) return;
    const status = view.querySelector("#saveStatus");
    status.textContent = "Deleting…";
    try {
      await del(`/api/persons/${id}`);
      location.hash = "#/people";
    } catch (e) {
      status.textContent = "Error: " + e.message;
    }
  }

  async function save() {
    const body = {
      given_name: view.querySelector("#givenName").value,
      notes: view.querySelector("#notes").value,
      birth_year: intOrNull(view.querySelector("#birthYear").value),
      death_year: intOrNull(view.querySelector("#deathYear").value),
      names: [...editorWrap.querySelectorAll(".name-row")]
        .map((r) => ({
          value: r.querySelector(".v").value,
          kind: r.querySelector(".k").value,
        }))
        .filter((n) => n.value.trim()),
      professions: [...editorWrap.querySelectorAll(".prof-row")]
        .map((r) => ({
          title: r.querySelector(".title").value,
          place: r.querySelector(".place").value,
          start_year: intOrNull(r.querySelector(".sy").value),
          end_year: intOrNull(r.querySelector(".ey").value),
        }))
        .filter((p) => p.title.trim()),
      relations: [...editorWrap.querySelectorAll(".rel-row")]
        .map((r) => {
          const kind = r.querySelector(".kind").value;
          const tid = r.querySelector(".target").value;
          return {
            kind,
            custom_label:
              kind === "custom" ? r.querySelector(".custom").value : "",
            related_person_id: tid ? Number(tid) : null,
            related_name_raw: r.querySelector(".raw").value,
          };
        })
        .filter(
          (r) =>
            (r.kind && r.kind !== "custom") ||
            r.custom_label.trim() ||
            r.related_person_id ||
            r.related_name_raw.trim()
        ),
    };
    const status = view.querySelector("#saveStatus");
    status.textContent = "Saving…";
    try {
      detail = await putJSON(`/api/persons/${id}`, body);
      setName();
      renderEditor();
      view.querySelector("#saveStatus").textContent = "Saved ✓";
      // Life-span changes re-date photos, so refresh the timeline too.
      photoData = await getJSON(`/api/persons/${id}/photos`);
      renderPhotos();
    } catch (e) {
      status.textContent = "Error: " + e.message;
    }
  }

  function renderPhotos() {
    if (!photoData.photos.length) {
      wrap.replaceChildren(el(`<div class="empty">No photos.</div>`));
      return;
    }
    const grid = el(`<div class="grid"></div>`);
    let anyDraggable = false;
    for (const p of photoData.photos) {
      let label = "";
      if (p.date) label = `<span class="date-label">${esc(p.date)}</span>`;
      else if (p.pinned_year != null)
        label = `<span class="date-label pinned" title="Placed manually">📌 ≈ ${Math.floor(p.pinned_year)}<button class="unpin" type="button" title="Remove manual placement">×</button></span>`;
      else if (p.estimated_year != null)
        label = `<span class="date-label estimated" title="Estimated from face similarity and apparent ages of everyone in the photo">≈ ${Math.floor(p.estimated_year)}</span>`;
      // Dated photos follow their date; only undated ones can be dragged.
      const draggable = !p.date;
      anyDraggable = anyDraggable || draggable;
      const card = el(
        `<div class="card" data-id="${p.id}" ${draggable ? "data-draggable" : ""}>${label}<img loading="lazy" draggable="false" src="/media/${esc(p.display_filename || p.filename)}?size=200" alt=""/></div>`
      );
      card.addEventListener(
        "click",
        () => (location.hash = `#/photo/${p.id}?person=${id}`)
      );
      const unpin = card.querySelector(".unpin");
      if (unpin)
        unpin.addEventListener("click", async (e) => {
          e.stopPropagation();
          try {
            await del(`/api/photos/${p.id}/pin`);
            photoData = await getJSON(`/api/persons/${id}/photos`);
            renderPhotos();
          } catch (err) {
            alert(err.message);
          }
        });
      grid.appendChild(card);
    }
    enableGridReorder(grid, async (photoId, prevId, nextId) => {
      grid.classList.add("busy");
      try {
        photoData = await postJSON(`/api/persons/${id}/photos/${photoId}/move`, {
          prev_id: prevId,
          next_id: nextId,
        });
      } catch (err) {
        alert(err.message);
      }
      renderPhotos();
    });
    const hint = anyDraggable
      ? el(`<div class="muted timeline-hint">Oldest first. ≈ years are estimated from faces, apparent ages and birth/death years — drag an undated photo to fix its place (long-press on touch).</div>`)
      : el(`<div class="muted timeline-hint">Oldest first.</div>`);
    wrap.replaceChildren(hint, grid);
  }
}

// Reorder cards of a .grid with the mouse, or long-press then drag on touch.
// Only cards with [data-draggable] can be picked up; any card can be a drop
// neighbour. Calls onDrop(id, prevId, nextId) with the dragged card's new
// neighbours (null at either end); nothing happens if they did not change.
function enableGridReorder(grid, onDrop) {
  const LONG_PRESS_MS = 350;
  const EDGE = 60;
  let drag = null;
  let justDragged = false;

  const cardIds = () => [...grid.querySelectorAll(".card")].map((c) => Number(c.dataset.id));

  grid.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || drag) return;
    const card = e.target.closest(".card[data-draggable]");
    if (!card || e.target.closest("button")) return;
    drag = {
      card,
      id: Number(card.dataset.id),
      pointerId: e.pointerId,
      touch: e.pointerType !== "mouse",
      x0: e.clientX,
      y0: e.clientY,
      x: e.clientX,
      y: e.clientY,
      active: false,
    };
    if (drag.touch) drag.timer = setTimeout(start, LONG_PRESS_MS);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", onKey);
  });

  // Once a touch drag is active, stop the page from scrolling under the finger.
  grid.addEventListener(
    "touchmove",
    (e) => {
      if (drag && drag.active) e.preventDefault();
    },
    { passive: false }
  );
  grid.addEventListener("contextmenu", (e) => {
    if (drag) e.preventDefault();
  });
  // Swallow the click that follows a drop so it doesn't open the photo.
  grid.addEventListener(
    "click",
    (e) => {
      if (justDragged) {
        e.stopPropagation();
        e.preventDefault();
        justDragged = false;
      }
    },
    true
  );

  function start() {
    if (!drag || drag.active) return;
    drag.active = true;
    const r = drag.card.getBoundingClientRect();
    const ghost = drag.card.cloneNode(true);
    ghost.classList.add("drag-ghost");
    ghost.style.width = `${r.width}px`;
    ghost.style.height = `${r.height}px`;
    drag.offX = drag.x - r.left;
    drag.offY = drag.y - r.top;
    drag.ghost = ghost;
    document.body.appendChild(ghost);
    drag.card.classList.add("dragging");
    if (navigator.vibrate) navigator.vibrate(15);
    drag.scroller = setInterval(autoScroll, 16);
    update();
  }

  function onMove(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    drag.x = e.clientX;
    drag.y = e.clientY;
    const dist = Math.hypot(drag.x - drag.x0, drag.y - drag.y0);
    if (!drag.active) {
      if (drag.touch) {
        if (dist > 10) cancel(); // moved before the long-press: it's a scroll
      } else if (dist > 6) {
        start();
      }
      return;
    }
    update();
  }

  function autoScroll() {
    if (!drag) return;
    if (drag.y < EDGE) window.scrollBy(0, -12);
    else if (drag.y > window.innerHeight - EDGE) window.scrollBy(0, 12);
    else return;
    update();
  }

  function clearMarks() {
    for (const c of grid.querySelectorAll(".drop-before, .drop-after"))
      c.classList.remove("drop-before", "drop-after");
  }

  function update() {
    drag.ghost.style.left = `${drag.x - drag.offX}px`;
    drag.ghost.style.top = `${drag.y - drag.offY}px`;
    clearMarks();
    drag.target = null;
    const hit = document.elementFromPoint(drag.x, drag.y);
    const over = hit && hit.closest(".card");
    if (!over || !grid.contains(over) || over === drag.card) return;
    const r = over.getBoundingClientRect();
    drag.before = drag.x < r.left + r.width / 2;
    drag.target = over;
    over.classList.add(drag.before ? "drop-before" : "drop-after");
  }

  function onUp(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const d = drag;
    cancel();
    if (!d.active) return;
    justDragged = true;
    setTimeout(() => (justDragged = false), 0);
    if (!d.target) return;
    const all = cardIds();
    const oldIdx = all.indexOf(d.id);
    const oldPrev = oldIdx > 0 ? all[oldIdx - 1] : null;
    const oldNext = oldIdx < all.length - 1 ? all[oldIdx + 1] : null;
    const rest = all.filter((x) => x !== d.id);
    const idx = rest.indexOf(Number(d.target.dataset.id)) + (d.before ? 0 : 1);
    const prev = idx > 0 ? rest[idx - 1] : null;
    const next = idx < rest.length ? rest[idx] : null;
    if (prev === oldPrev && next === oldNext) return;
    onDrop(d.id, prev, next);
  }

  function onKey(e) {
    if (e.key === "Escape") cancel();
  }

  function cancel() {
    if (!drag) return;
    clearTimeout(drag.timer);
    clearInterval(drag.scroller);
    if (drag.ghost) drag.ghost.remove();
    drag.card.classList.remove("dragging");
    clearMarks();
    drag = null;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", cancel);
    window.removeEventListener("keydown", onKey);
  }
}

// --------------------------- Albums ---------------------------
async function viewAlbums() {
  const view = el(`
    <div>
      <h1>Albums</h1>
      <div class="toolbar">
        <button id="newAlbum">+ New album</button>
        <span class="muted">Pick an album to work in; uploads and the photo grid are scoped to it.</span>
      </div>
      <div class="album-list" id="albumList"></div>
    </div>
  `);
  setView(view);
  const list = view.querySelector("#albumList");

  view.querySelector("#newAlbum").addEventListener("click", async () => {
    try {
      await postJSON(`/api/albums`, {});
      await load();
    } catch (e) {
      alert(e.message);
    }
  });

  async function load() {
    list.innerHTML = "";
    let albums;
    try {
      ({ albums } = await getJSON(`/api/albums`));
    } catch (e) {
      list.appendChild(el(`<div class="empty">${esc(e.message)}</div>`));
      return;
    }
    const activeId = getActiveAlbum() ? getActiveAlbum().id : null;
    if (!albums.length) {
      list.appendChild(el(`<div class="empty">No albums yet. Create one to start.</div>`));
      return;
    }
    for (const a of albums) {
      const isActive = a.id === activeId;
      const card = el(`
        <div class="album-card ${isActive ? "active" : ""}">
          <div class="album-head">
            <input class="album-name" value="${esc(a.name)}" />
            <button class="secondary save-name">Rename</button>
          </div>
          <div class="album-stats">
            <span><strong>${a.image_count}</strong> images</span>
            <span><strong>${a.face_count}</strong> faces</span>
            <span><strong>${a.identity_count}</strong> identities</span>
          </div>
          <div class="album-actions">
            <button class="work">${isActive ? "✓ Working here" : "Work in this album"}</button>
            <button class="secondary export-pdf">Export PDF</button>
            <button class="danger delete-album">Delete</button>
          </div>
        </div>
      `);
      const nameInput = card.querySelector(".album-name");
      card.querySelector(".save-name").addEventListener("click", async () => {
        try {
          const r = await api(`/api/albums/${a.id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: nameInput.value }),
          });
          if (getActiveAlbum() && getActiveAlbum().id === a.id)
            setActiveAlbum(a.id, r.name);
          await load();
        } catch (e) {
          alert(e.message);
        }
      });
      card.querySelector(".work").addEventListener("click", () => {
        setActiveAlbum(a.id, nameInput.value.trim() || a.name);
        location.hash = "#/photos";
      });
      card.querySelector(".export-pdf").addEventListener("click", (e) => {
        const btn = e.currentTarget;
        if (!a.image_count) {
          alert("This album has no photos to export.");
          return;
        }
        btn.disabled = true;
        btn.textContent = "Preparing…";
        const iframe = document.createElement("iframe");
        iframe.style.display = "none";
        iframe.src = `/api/albums/${a.id}/export`;
        document.body.appendChild(iframe);
        setTimeout(() => {
          iframe.remove();
          btn.disabled = false;
          btn.textContent = "Export PDF";
        }, 4000);
      });
      card.querySelector(".delete-album").addEventListener("click", async () => {
        const ok = await confirmDelete(
          `Delete “${a.name}” and its ${a.image_count} photo(s)? This cannot be undone.`
        );
        if (!ok) return;
        try {
          await del(`/api/albums/${a.id}`);
          if (getActiveAlbum() && getActiveAlbum().id === a.id) {
            localStorage.removeItem("activeAlbumId");
            localStorage.removeItem("activeAlbumName");
            updateAlbumChip();
          }
          await load();
        } catch (e) {
          alert(e.message);
        }
      });
      list.appendChild(card);
    }
  }

  await load();
}

// --------------------------- Jobs ---------------------------
async function viewJobs() {
  const view = el(`
    <div>
      <h1>Jobs</h1>
      <p class="muted">Background face detection &amp; alignment, newest first. Failed jobs stay listed with their error.</p>
      <div id="jobsWrap"></div>
    </div>
  `);
  setView(view);
  const wrap = view.querySelector("#jobsWrap");
  let timer = null;

  async function load() {
    let jobs;
    try {
      ({ jobs } = await getJSON(`/api/jobs`));
    } catch (e) {
      wrap.innerHTML = "";
      wrap.appendChild(el(`<div class="empty">${esc(e.message)}</div>`));
      return;
    }
    wrap.innerHTML = "";
    if (!jobs.length) {
      wrap.appendChild(el(`<div class="empty">No jobs yet.</div>`));
      return;
    }
    const listEl = el(`<div class="jobs-list"></div>`);
    let anyActive = false;
    for (const j of jobs) {
      if (j.status === "pending" || j.status === "running") anyActive = true;
      const thumb = j.display_filename
        ? `<img loading="lazy" src="/media/${esc(j.display_filename)}?size=200" alt=""/>`
        : "";
      const when = j.updated_at
        ? new Date(j.updated_at * 1000).toLocaleTimeString()
        : "";
      const row = el(`
        <a class="job-row" href="#/photo/${j.photo_id}">
          <div class="job-thumb">${thumb}</div>
          <div class="job-main">
            <div class="job-kind">${esc(j.kind)} <span class="muted">· photo ${j.photo_id}</span></div>
            ${j.error ? `<div class="job-error">${esc(j.error)}</div>` : `<div class="muted job-when">${when}</div>`}
          </div>
          <span class="job-status ${esc(j.status)}">${esc(j.status)}</span>
        </a>
      `);
      listEl.appendChild(row);
    }
    wrap.appendChild(listEl);

    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (anyActive) {
      timer = setTimeout(() => {
        if (document.body.contains(view)) load();
      }, 2000);
    }
  }

  await load();
}
