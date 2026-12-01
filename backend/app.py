import json
import platform
import socket
import subprocess
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import List, Optional
from urllib.parse import quote

import numpy as np
from fastapi import Depends, FastAPI, HTTPException
from fastapi.responses import FileResponse, HTMLResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image, ImageOps
from pydantic import BaseModel
from sqlmodel import Session, func, select

from . import export, jobs, person_parse, recognize, relations, timeline, warp, worker
from .config import FRONTEND_DIR, LIBRARY_DIR, PORT, THUMB_DIR, THUMBNAIL_MAX_SIZE
from .date_parse import MAX_YEAR, MIN_YEAR, normalize_date
from .db import engine, get_session, init_db
from .models import (
    Album,
    Face,
    Job,
    Person,
    PersonName,
    PersonPhotoOrder,
    PersonProfession,
    PersonRelation,
    Photo,
)
from .upload import router as upload_router

try:
    import pillow_heif

    pillow_heif.register_heif_opener()
except Exception:  # pragma: no cover - HEIC support is optional
    pass


def _is_wsl() -> bool:
    return "microsoft" in platform.uname().release.lower()


def _windows_host_ip() -> Optional[str]:
    """Under WSL, the phone must reach the Windows host's LAN IP, not the WSL NAT IP."""
    try:
        out = subprocess.run(
            [
                "powershell.exe",
                "-NoProfile",
                "-Command",
                "(Get-NetIPAddress -AddressFamily IPv4 | Where-Object "
                "{$_.InterfaceAlias -notmatch 'WSL|Loopback|Default Switch|Tailscale' "
                "-and $_.IPAddress -notlike '169.*' -and $_.IPAddress -notlike '127.*'} "
                "| Select-Object -First 1).IPAddress",
            ],
            capture_output=True,
            text=True,
            timeout=5,
        )
        ip = out.stdout.strip()
        return ip or None
    except Exception:
        return None


def _lan_ip() -> str:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        return s.getsockname()[0]
    except Exception:
        return "127.0.0.1"
    finally:
        s.close()


def _print_qr() -> None:
    host_ip = _windows_host_ip() if _is_wsl() else None
    ip = host_ip or _lan_ip()
    url = f"http://{ip}:{PORT}"
    try:
        import qrcode

        qr = qrcode.QRCode(border=1)
        qr.add_data(url)
        qr.make()
        qr.print_ascii(invert=True)
    except Exception:
        pass
    print(f"\nOpen on your phone (same Wi-Fi): {url}\n")
    if host_ip:
        print(
            "Detected WSL: your phone must reach the Windows host above.\n"
            "If it doesn't load, run scripts/wsl-forward.ps1 in an admin PowerShell once.\n"
        )


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    recognize.load()
    with Session(engine) as session:
        # Refresh stored person timelines in case dates/tags changed offline
        # (migrations, scripts).
        timeline.refresh(session)
        requeued = jobs.requeue_stale(session)
        if requeued:
            print(f"[jobs] requeued {requeued} stale job(s)")
        cleared = jobs.clear_done(session)
        if cleared:
            print(f"[jobs] cleared {cleared} finished job(s)")
    app.state.worker_pool = worker.start_pool()
    _print_qr()
    yield
    worker.stop_pool(getattr(app.state, "worker_pool", None))


app = FastAPI(title="Family Photo Face-Tagging", lifespan=lifespan)
app.include_router(upload_router)


# ----------------------------- serialization -----------------------------
def _parse_poly(raw: str):
    if not raw:
        return []
    try:
        return json.loads(raw)
    except Exception:
        return []


def _face_embedding(face: Face):
    if not face.embedding:
        return None
    return np.frombuffer(face.embedding, dtype=np.float32)


def _forward_matrix(photo: Photo):
    """Homography original -> aligned from the photo's transform, or None."""
    if not photo.edit_params or not photo.original_width:
        return None
    params = json.loads(photo.edit_params)
    matrix, _, _ = warp.build_forward_matrix(
        (photo.original_width, photo.original_height),
        params["rotation"],
        params["points"],
    )
    return matrix


def _poly_bbox(poly):
    xs = [p[0] for p in poly]
    ys = [p[1] for p in poly]
    x, y = min(xs), min(ys)
    return x, y, max(xs) - x, max(ys) - y


def _face_dict(session: Session, face: Face) -> dict:
    person_name = None
    if face.person_id is not None:
        person = session.get(Person, face.person_id)
        person_name = person.display_name if person else None
    return {
        "id": face.id,
        "x": face.x,
        "y": face.y,
        "w": face.w,
        "h": face.h,
        "poly_original": _parse_poly(face.poly_original),
        "poly_aligned": _parse_poly(face.poly_aligned),
        "confidence": face.confidence,
        "person_id": face.person_id,
        "person_name": person_name,
        "use_for_recognition": face.use_for_recognition is not False,
    }


def _photo_summary(session: Session, photo: Photo) -> dict:
    faces = session.exec(select(Face).where(Face.photo_id == photo.id)).all()
    untagged = sum(1 for f in faces if f.person_id is None)
    flags = jobs.pending_flags(session, photo.id)
    return {
        "id": photo.id,
        "album_id": photo.album_id,
        "filename": photo.filename,
        "display_filename": photo.display_filename,
        "width": photo.width,
        "height": photo.height,
        "processed": photo.processed,
        "date": photo.date,
        "face_count": len(faces),
        "untagged_count": untagged,
        "detect_pending": flags["detect_pending"],
        "align_pending": flags["align_pending"],
    }


def _attach_suggestions(
    session: Session, photo: Photo, faces: list, face_dicts: list
) -> None:
    """Add suggested_person_* fields to unnamed faces that match a known person."""
    by_id = {f.id: d for f, d in zip(faces, face_dicts)}
    for f in faces:
        if f.person_id is not None:
            continue
        emb = _face_embedding(f)
        if emb is None:
            continue
        match = recognize.query(emb)
        if not match:
            continue
        person = session.get(Person, match["person_id"])
        if not person:
            continue
        d = by_id[f.id]
        d["suggested_person_id"] = match["person_id"]
        d["suggested_person_name"] = person.display_name
        d["suggested_score"] = match["score"]
@app.get("/media/{filename}")
def media(filename: str, size: Optional[int] = None):
    library = LIBRARY_DIR.resolve()
    path = (library / filename).resolve()
    if library not in path.parents or not path.is_file():
        raise HTTPException(status_code=404, detail="Not found")
    if size:
        thumb = _thumbnail(path, size)
        if thumb is not None:
            return FileResponse(thumb, media_type="image/jpeg")
    return FileResponse(path)


def _thumbnail(src: Path, size: int) -> Optional[Path]:
    """Downscale src so its longest side is `size` px; cached JPEG in THUMB_DIR."""
    size = max(1, min(size, THUMBNAIL_MAX_SIZE))
    cache = THUMB_DIR / f"{src.name}.{size}.jpg"
    if cache.is_file() and cache.stat().st_mtime >= src.stat().st_mtime:
        return cache
    try:
        with Image.open(src) as im:
            img = ImageOps.exif_transpose(im).convert("RGB")
        img.thumbnail((size, size), Image.LANCZOS)
        img.save(cache, format="JPEG", quality=85)
    except Exception:
        return None
    return cache


# ------------------------------- photos -----------------------------------
@app.get("/api/photos")
def list_photos(
    filter: str = "all",
    album_id: Optional[int] = None,
    session: Session = Depends(get_session),
):
    query = select(Photo).order_by(
        func.coalesce(Photo.taken_at, Photo.imported_at).asc(), Photo.id.asc()
    )
    if album_id is not None:
        query = query.where(Photo.album_id == album_id)
    photos = session.exec(query).all()
    summaries = [_photo_summary(session, p) for p in photos]
    if filter == "untagged":
        summaries = [
            s for s in summaries if (not s["processed"]) or s["untagged_count"] > 0
        ]
    return {"photos": summaries}


@app.get("/api/photos/{photo_id}")
def get_photo(photo_id: int, session: Session = Depends(get_session)):
    timeline.ensure_fresh(session)  # e.g. ages computed by workers since
    photo = session.get(Photo, photo_id)
    if not photo:
        raise HTTPException(status_code=404, detail="Photo not found")
    return _photo_detail(session, photo)


def _photo_detail(session: Session, photo: Photo) -> dict:
    faces = session.exec(select(Face).where(Face.photo_id == photo.id)).all()
    face_dicts = [_face_dict(session, f) for f in faces]
    _attach_suggestions(session, photo, faces, face_dicts)
    flags = jobs.pending_flags(session, photo.id)
    return {
        "id": photo.id,
        "album_id": photo.album_id,
        "filename": photo.filename,
        "display_filename": photo.display_filename,
        "edited_filename": photo.edited_filename,
        "width": photo.width,
        "height": photo.height,
        "original_width": photo.original_width or photo.width,
        "original_height": photo.original_height or photo.height,
        "processed": photo.processed,
        "description": photo.description,
        "date": photo.date,
        "estimated_year": None if photo.date else photo.estimated_year,
        "pinned_year": None if photo.date else photo.pinned_year,
        "has_edit": bool(photo.edited_filename),
        "detect_pending": flags["detect_pending"],
        "align_pending": flags["align_pending"],
        "faces": face_dicts,
    }


def _photo_state_sig(session: Session, photo_id: int):
    """Cheap fingerprint of the fields the detail view reacts to, or None."""
    photo = session.get(Photo, photo_id)
    if photo is None:
        return None
    flags = jobs.pending_flags(session, photo_id)
    face_count = session.exec(
        select(func.count()).select_from(Face).where(Face.photo_id == photo_id)
    ).one()
    return (
        photo.processed,
        flags["detect_pending"],
        flags["align_pending"],
        photo.edited_filename or "",
        photo.width,
        photo.height,
        int(face_count),
    )


@app.get("/api/photos/{photo_id}/stream")
def stream_photo(photo_id: int):
    """Server-sent events: push the photo detail whenever background work
    (align/detect) changes its state, so the client never has to poll.

    Runs as a sync generator, so Starlette iterates it in a threadpool and the
    `time.sleep` never blocks the event loop.
    """

    def gen():
        last = object()
        deadline = time.monotonic() + 120.0
        while time.monotonic() < deadline:
            with Session(engine) as session:
                sig = _photo_state_sig(session, photo_id)
                if sig is None:
                    yield "event: gone\ndata: {}\n\n"
                    return
                if sig != last:
                    last = sig
                    detail = _photo_detail(session, session.get(Photo, photo_id))
                    yield f"data: {json.dumps(detail)}\n\n"
                    still_pending = sig[1] or sig[2] or not sig[0]
                    if not still_pending:
                        yield "event: done\ndata: {}\n\n"
                        return
            time.sleep(0.15)
        yield "event: timeout\ndata: {}\n\n"

    headers = {"Cache-Control": "no-cache", "X-Accel-Buffering": "no"}
    return StreamingResponse(
        gen(), media_type="text/event-stream", headers=headers
    )


class DescriptionBody(BaseModel):
    description: str
    # None leaves the date unchanged; "" clears it.
    date: Optional[str] = None


@app.post("/api/photos/{photo_id}/description")
def update_description(
    photo_id: int, body: DescriptionBody, session: Session = Depends(get_session)
):
    photo = session.get(Photo, photo_id)
    if not photo:
        raise HTTPException(status_code=404, detail="Photo not found")
    if body.date is not None:
        date = normalize_date(body.date)
        if date is None:
            raise HTTPException(
                status_code=400,
                detail="Date must be YYYY, YYYY/MM or YYYY/MM/DD",
            )
        date_changed = date != photo.date
        photo.date = date
        if date:
            # A real date supersedes any manual timeline placement.
            photo.pinned_year = None
    else:
        date_changed = False
    photo.description = body.description.strip()
    session.add(photo)
    session.commit()
    if date_changed:
        timeline.refresh(session)
    return {"id": photo.id, "description": photo.description, "date": photo.date}


def _purge_photo(
    session: Session, photo: Photo
) -> tuple[list[int], list[str], set[int]]:
    """Delete a photo's faces, queued jobs and photo row (without committing).

    Returns the reference-face ids to drop from the recognition index, the
    image files to unlink, and the persons whose photo order must be
    recomputed; the caller commits, then applies the side effects.
    """
    faces = session.exec(select(Face).where(Face.photo_id == photo.id)).all()
    ref_ids = [f.id for f in faces if f.person_id is not None]
    person_ids = {f.person_id for f in faces if f.person_id is not None}
    for f in faces:
        session.delete(f)
    for job in session.exec(select(Job).where(Job.photo_id == photo.id)).all():
        session.delete(job)
    timeline.delete_photo_rows(session, photo.id)
    files = [name for name in (photo.filename, photo.edited_filename) if name]
    session.delete(photo)
    return ref_ids, files, person_ids


@app.delete("/api/photos/{photo_id}")
def delete_photo(photo_id: int, session: Session = Depends(get_session)):
    photo = session.get(Photo, photo_id)
    if not photo:
        raise HTTPException(status_code=404, detail="Photo not found")
    ref_ids, files, person_ids = _purge_photo(session, photo)
    session.commit()
    if person_ids:
        timeline.refresh(session)
    for face_id in ref_ids:
        recognize.remove(face_id)
    for name in files:
        warp.delete_file(name)
    return {"status": "deleted", "id": photo_id}


# --------------------------- perspective correction -----------------------
@app.get("/api/photos/{photo_id}/adjust")
def adjust_info(photo_id: int, session: Session = Depends(get_session)):
    """Original image dimensions plus a best-guess quad for the corner editor."""
    photo = session.get(Photo, photo_id)
    if not photo:
        raise HTTPException(status_code=404, detail="Photo not found")
    original = LIBRARY_DIR / photo.filename
    try:
        suggestion = warp.auto_detect_quad(original)
    except Exception as exc:  # pragma: no cover - detection is best-effort
        print(f"[warp] auto-detect failed for {photo.filename}: {exc}")
        suggestion = None
    detected = suggestion is not None
    if suggestion is None:
        suggestion = [[0.05, 0.05], [0.95, 0.05], [0.95, 0.95], [0.05, 0.95]]

    with warp._load_rgb(original) as im:  # noqa: SLF001 - internal helper reuse
        ow, oh = im.size

    current = None
    if photo.edit_params:
        try:
            current = json.loads(photo.edit_params)
        except Exception:
            current = None

    return {
        "original_width": ow,
        "original_height": oh,
        "suggestion": suggestion,
        "detected": detected,
        "current": current,
        "has_edit": bool(photo.edited_filename),
        "filename": photo.filename,
    }


class WarpBody(BaseModel):
    rotation: int = 0
    points: List[List[float]]


@app.post("/api/photos/{photo_id}/warp")
def warp_photo(
    photo_id: int, body: WarpBody, session: Session = Depends(get_session)
):
    photo = session.get(Photo, photo_id)
    if not photo:
        raise HTTPException(status_code=404, detail="Photo not found")
    if len(body.points) != 4:
        raise HTTPException(status_code=400, detail="Exactly 4 points required")
    rotation = int(body.rotation) % 360
    if rotation not in (0, 90, 180, 270):
        raise HTTPException(status_code=400, detail="Rotation must be a multiple of 90")

    # Save the transform and let a background job build the aligned image and
    # remap face polygons. The request returns immediately so the UI stays snappy.
    photo.edit_params = json.dumps({"rotation": rotation, "points": body.points})
    session.add(photo)
    session.commit()
    jobs.enqueue(session, photo.id, "align")
    return {"id": photo.id, "status": "queued"}


@app.post("/api/photos/{photo_id}/warp/reset")
def reset_warp(photo_id: int, session: Session = Depends(get_session)):
    """Discard the corrected copy and go back to the original upload."""
    photo = session.get(Photo, photo_id)
    if not photo:
        raise HTTPException(status_code=404, detail="Photo not found")
    old_edited = photo.edited_filename
    photo.edit_params = ""
    if old_edited:
        photo.edited_filename = ""
        photo.width = photo.original_width or photo.width
        photo.height = photo.original_height or photo.height
        for f in session.exec(select(Face).where(Face.photo_id == photo_id)).all():
            if f.poly_aligned:
                f.poly_aligned = ""
                session.add(f)
    session.add(photo)
    session.commit()
    if old_edited:
        warp.delete_file(old_edited)
    return {"id": photo.id, "display_filename": photo.display_filename}


@app.post("/api/photos/{photo_id}/rerun-detection")
def rerun_detection(photo_id: int, session: Session = Depends(get_session)):
    """Queue a fresh detection on the current (aligned) image."""
    photo = session.get(Photo, photo_id)
    if not photo:
        raise HTTPException(status_code=404, detail="Photo not found")
    jobs.enqueue(session, photo.id, "rerun_detect")
    return {"id": photo.id, "status": "queued"}


# ------------------------------- faces ------------------------------------
class AssignBody(BaseModel):
    name: Optional[str] = None
    person_id: Optional[int] = None


@app.post("/api/faces/{face_id}/assign")
def assign_face(
    face_id: int, body: AssignBody, session: Session = Depends(get_session)
):
    face = session.get(Face, face_id)
    if not face:
        raise HTTPException(status_code=404, detail="Face not found")

    person: Optional[Person] = None
    if body.person_id is not None:
        person = session.get(Person, body.person_id)
        if not person:
            raise HTTPException(status_code=404, detail="Person not found")
    elif body.name is not None:
        name = body.name.strip()
        if not name:
            raise HTTPException(status_code=400, detail="Name cannot be empty")
        person = session.exec(
            select(Person).where(Person.display_name == name)
        ).first()
        if not person:
            person = _create_person_from_text(session, name)
    else:
        raise HTTPException(status_code=400, detail="Provide name or person_id")

    old_person_id = face.person_id
    face.person_id = person.id
    session.add(face)
    session.commit()
    _index_reference_face(session, face, person.id)
    timeline.refresh(session)
    return _face_dict(session, face)


def _index_reference_face(session: Session, face: Face, person_id: int) -> None:
    """Add a confirmed face's embedding to the in-memory recognition index."""
    if face.use_for_recognition is False:
        recognize.remove(face.id)
        return
    emb = _face_embedding(face)
    if emb is not None:
        recognize.add(face.id, person_id, emb)
    else:
        # Manual boxes have no embedding until a detection run computes one.
        print(f"[recognize] no embedding for face {face.id}; skipping index")


class RecognitionBody(BaseModel):
    enabled: bool


@app.post("/api/faces/{face_id}/recognition")
def set_face_recognition(
    face_id: int, body: RecognitionBody, session: Session = Depends(get_session)
):
    """Include/exclude a face from the recognition index without untagging it."""
    face = session.get(Face, face_id)
    if not face:
        raise HTTPException(status_code=404, detail="Face not found")
    face.use_for_recognition = body.enabled
    session.add(face)
    session.commit()
    if face.person_id is not None:
        _index_reference_face(session, face, face.person_id)
    return _face_dict(session, face)


@app.post("/api/faces/{face_id}/unassign")
def unassign_face(face_id: int, session: Session = Depends(get_session)):
    face = session.get(Face, face_id)
    if not face:
        raise HTTPException(status_code=404, detail="Face not found")
    old_person_id = face.person_id
    face.person_id = None
    session.add(face)
    session.commit()
    recognize.remove(face_id)
    if old_person_id is not None:
        timeline.refresh(session)
    return _face_dict(session, face)


@app.delete("/api/faces/{face_id}")
def delete_face(face_id: int, session: Session = Depends(get_session)):
    face = session.get(Face, face_id)
    if not face:
        raise HTTPException(status_code=404, detail="Face not found")
    old_person_id = face.person_id
    session.delete(face)
    session.commit()
    recognize.remove(face_id)
    if old_person_id is not None:
        timeline.refresh(session)
    return {"status": "deleted", "id": face_id}


class ManualFaceBody(BaseModel):
    x: float
    y: float
    w: float
    h: float
    # Which image the coordinates are in: "original", "aligned", or "auto".
    space: str = "auto"


@app.post("/api/photos/{photo_id}/faces")
def add_manual_face(
    photo_id: int, body: ManualFaceBody, session: Session = Depends(get_session)
):
    photo = session.get(Photo, photo_id)
    if not photo:
        raise HTTPException(status_code=404, detail="Photo not found")
    space = body.space
    if space == "auto":
        space = "aligned" if photo.edited_filename else "original"
    aligned = space == "aligned" and bool(photo.edited_filename)

    if aligned:
        max_w, max_h = float(photo.width), float(photo.height)
    else:
        max_w = float(photo.original_width or photo.width)
        max_h = float(photo.original_height or photo.height)
    x = max(0.0, min(body.x, max_w))
    y = max(0.0, min(body.y, max_h))
    w = min(body.w, max_w - x)
    h = min(body.h, max_h - y)
    if w < 1.0 or h < 1.0:
        raise HTTPException(status_code=400, detail="Box is too small")

    rect = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]
    matrix = _forward_matrix(photo)
    if aligned:
        poly_aligned = rect
        poly_original = (
            warp.map_points(np.linalg.inv(matrix), rect) if matrix is not None else rect
        )
        bx, by, bw, bh = _poly_bbox(poly_original)
    else:
        poly_original = rect
        poly_aligned = warp.map_points(matrix, rect) if matrix is not None else None
        bx, by, bw, bh = x, y, w, h

    face = Face(
        photo_id=photo_id,
        x=bx, y=by, w=bw, h=bh,
        confidence=1.0,
        poly_original=json.dumps(poly_original),
        poly_aligned=json.dumps(poly_aligned) if poly_aligned is not None else "",
    )
    session.add(face)
    session.commit()
    session.refresh(face)
    jobs.enqueue(session, photo_id, "age")
    return _face_dict(session, face)


# ------------------------------- people -----------------------------------
class PersonBody(BaseModel):
    name: str


class NameItem(BaseModel):
    value: str
    kind: str = "surname"  # surname | nickname | maiden


class ProfessionItem(BaseModel):
    title: str
    place: str = ""
    start_year: Optional[int] = None
    end_year: Optional[int] = None
    note: str = ""


class RelationItem(BaseModel):
    related_person_id: Optional[int] = None
    related_name_raw: str = ""
    kind: str = "custom"  # a RELATION_PRESETS key or "custom"
    custom_label: str = ""
    note: str = ""


class PersonUpdate(BaseModel):
    given_name: str = ""
    notes: str = ""
    birth_year: Optional[int] = None
    death_year: Optional[int] = None
    names: List[NameItem] = []
    professions: List[ProfessionItem] = []
    relations: List[RelationItem] = []


def _recompute_display(session: Session, person: Person) -> None:
    names = session.exec(
        select(PersonName)
        .where(PersonName.person_id == person.id)
        .order_by(PersonName.sort)
    ).all()
    pairs = [(n.value, n.kind) for n in names]
    person.display_name = person_parse.compute_display(
        person.given_name, pairs, person.raw_name
    )
    session.add(person)


def _create_person_from_text(session: Session, text: str) -> Person:
    """Create a Person from a typed name, splitting it into given + surnames."""
    parsed = person_parse.parse_name(text)
    person = Person(given_name=parsed["given"], raw_name=text.strip())
    session.add(person)
    session.commit()
    session.refresh(person)
    for i, (value, kind) in enumerate(parsed["surnames"]):
        session.add(
            PersonName(
                person_id=person.id, value=value, kind=kind,
                is_primary=(i == 0), sort=i,
            )
        )
    session.commit()
    _recompute_display(session, person)
    session.commit()
    session.refresh(person)
    return person


def _person_detail(session: Session, person: Person) -> dict:
    names = session.exec(
        select(PersonName)
        .where(PersonName.person_id == person.id)
        .order_by(PersonName.sort)
    ).all()
    profs = session.exec(
        select(PersonProfession).where(PersonProfession.person_id == person.id)
    ).all()
    rels = session.exec(
        select(PersonRelation).where(PersonRelation.person_id == person.id)
    ).all()
    rel_out = []
    for r in rels:
        target_name = None
        if r.related_person_id is not None:
            target = session.get(Person, r.related_person_id)
            target_name = target.display_name if target else None
        rel_out.append({
            "id": r.id,
            "related_person_id": r.related_person_id,
            "related_person_name": target_name,
            "related_name_raw": r.related_name_raw,
            "kind": r.kind,
            "custom_label": r.custom_label,
            "note": r.note,
            "is_auto": r.is_auto,
        })
    # Relations stored on other people that point at this person, so a person
    # page shows every relation they take part in, whichever side entered it.
    incoming = session.exec(
        select(PersonRelation).where(
            PersonRelation.related_person_id == person.id,
            PersonRelation.person_id != person.id,
        )
    ).all()
    incoming_out = []
    for r in incoming:
        owner = session.get(Person, r.person_id)
        incoming_out.append({
            "id": r.id,
            "person_id": r.person_id,
            "person_name": owner.display_name if owner else None,
            "kind": r.kind,
            "custom_label": r.custom_label,
            "note": r.note,
            "is_auto": r.is_auto,
        })
    incoming_out.sort(key=lambda d: (d["is_auto"], (d["person_name"] or "").casefold()))
    photo_count = session.exec(
        select(func.count(func.distinct(Face.photo_id))).where(
            Face.person_id == person.id
        )
    ).one()
    return {
        "id": person.id,
        "display_name": person.display_name,
        "given_name": person.given_name,
        "raw_name": person.raw_name,
        "notes": person.notes,
        "birth_year": person.birth_year,
        "death_year": person.death_year,
        "estimated_birth_year": person.estimated_birth_year,
        "photo_count": photo_count,
        "names": [
            {"id": n.id, "value": n.value, "kind": n.kind} for n in names
        ],
        "professions": [
            {
                "id": p.id, "title": p.title, "place": p.place,
                "start_year": p.start_year, "end_year": p.end_year, "note": p.note,
            }
            for p in profs
        ],
        "relations": rel_out,
        "incoming_relations": incoming_out,
        "relation_presets": person_parse.RELATION_PRESETS,
    }


@app.get("/api/persons")
def list_persons(session: Session = Depends(get_session)):
    persons = session.exec(select(Person).order_by(Person.display_name)).all()
    out = []
    for p in persons:
        count = session.exec(
            select(func.count(func.distinct(Face.photo_id))).where(
                Face.person_id == p.id
            )
        ).one()
        out.append({"id": p.id, "name": p.display_name, "photo_count": count})
    return {"persons": out}


@app.post("/api/persons")
def create_person(body: PersonBody, session: Session = Depends(get_session)):
    name = body.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="Name cannot be empty")
    existing = session.exec(
        select(Person).where(Person.display_name == name)
    ).first()
    if existing:
        return {"id": existing.id, "name": existing.display_name}
    person = _create_person_from_text(session, name)
    return {"id": person.id, "name": person.display_name}


@app.get("/api/persons/{person_id}")
def get_person(person_id: int, session: Session = Depends(get_session)):
    timeline.ensure_fresh(session)  # estimated_birth_year
    person = session.get(Person, person_id)
    if not person:
        raise HTTPException(status_code=404, detail="Person not found")
    return _person_detail(session, person)


@app.put("/api/persons/{person_id}")
def update_person(
    person_id: int, body: PersonUpdate, session: Session = Depends(get_session)
):
    """Full-replace the structured fields of a person (names, professions,
    relations) and recompute the display name."""
    person = session.get(Person, person_id)
    if not person:
        raise HTTPException(status_code=404, detail="Person not found")
    for y in (body.birth_year, body.death_year):
        if y is not None and not MIN_YEAR <= y <= MAX_YEAR:
            raise HTTPException(
                status_code=400, detail=f"Years must be between {MIN_YEAR} and {MAX_YEAR}"
            )
    if (
        body.birth_year is not None
        and body.death_year is not None
        and body.death_year < body.birth_year
    ):
        raise HTTPException(status_code=400, detail="Death year is before birth year")
    lifespan_changed = (person.birth_year, person.death_year) != (
        body.birth_year,
        body.death_year,
    )

    person.given_name = body.given_name.strip()
    person.notes = body.notes
    person.birth_year = body.birth_year
    person.death_year = body.death_year
    session.add(person)

    for row in session.exec(
        select(PersonName).where(PersonName.person_id == person_id)
    ).all():
        session.delete(row)
    for row in session.exec(
        select(PersonProfession).where(PersonProfession.person_id == person_id)
    ).all():
        session.delete(row)
    for row in session.exec(
        select(PersonRelation).where(
            PersonRelation.person_id == person_id,
            PersonRelation.is_auto == False,  # noqa: E712 - preserve auto rows
        )
    ).all():
        session.delete(row)
    session.commit()

    for i, n in enumerate(body.names):
        value = n.value.strip()
        if not value:
            continue
        kind = n.kind if n.kind in ("surname", "nickname", "maiden") else "surname"
        session.add(
            PersonName(
                person_id=person_id, value=value, kind=kind,
                is_primary=(i == 0), sort=i,
            )
        )
    for p in body.professions:
        title = p.title.strip()
        if not title:
            continue
        session.add(
            PersonProfession(
                person_id=person_id, title=title, place=p.place.strip(),
                start_year=p.start_year, end_year=p.end_year, note=p.note.strip(),
            )
        )
    for r in body.relations:
        kind = r.kind if r.kind in person_parse.RELATION_PRESETS else "custom"
        custom_label = r.custom_label.strip()
        if kind == "custom":
            preset = person_parse.preset_for_label(custom_label)
            if preset:
                kind, custom_label = preset, ""
        target_id = r.related_person_id
        if target_id is not None and not session.get(Person, target_id):
            target_id = None
        session.add(
            PersonRelation(
                person_id=person_id,
                related_person_id=target_id,
                related_name_raw=r.related_name_raw.strip(),
                kind=kind,
                custom_label=custom_label,
                note=r.note.strip(),
            )
        )
    session.commit()

    _recompute_display(session, person)
    session.commit()
    if lifespan_changed:
        timeline.refresh(session)
    session.refresh(person)
    return _person_detail(session, person)


@app.delete("/api/persons/{person_id}")
def delete_person(person_id: int, session: Session = Depends(get_session)):
    """Remove a person everywhere: their names, professions, relations (in both
    directions), timeline order rows, and the person row itself. Faces tagged
    with them are kept but untagged and dropped from the recognition index, so
    the detection work on those photos survives."""
    person = session.get(Person, person_id)
    if not person:
        raise HTTPException(status_code=404, detail="Person not found")

    faces = session.exec(select(Face).where(Face.person_id == person_id)).all()
    ref_ids = [f.id for f in faces]
    for face in faces:
        face.person_id = None
        session.add(face)

    for row in session.exec(
        select(PersonName).where(PersonName.person_id == person_id)
    ).all():
        session.delete(row)
    for row in session.exec(
        select(PersonProfession).where(PersonProfession.person_id == person_id)
    ).all():
        session.delete(row)
    for row in session.exec(
        select(PersonRelation).where(PersonRelation.person_id == person_id)
    ).all():
        session.delete(row)
    # Relations other people hold that point at this person would otherwise
    # dangle (the FK column is nullable but the name would be lost).
    for row in session.exec(
        select(PersonRelation).where(PersonRelation.related_person_id == person_id)
    ).all():
        session.delete(row)
    for row in session.exec(
        select(PersonPhotoOrder).where(PersonPhotoOrder.person_id == person_id)
    ).all():
        session.delete(row)

    session.delete(person)
    session.commit()
    for face_id in ref_ids:
        recognize.remove(face_id)
    timeline.refresh(session)
    return {"status": "deleted", "id": person_id, "untagged_faces": len(ref_ids)}


@app.get("/api/persons/{person_id}/photos")
def person_photos(person_id: int, session: Session = Depends(get_session)):
    person = session.get(Person, person_id)
    if not person:
        raise HTTPException(status_code=404, detail="Person not found")
    # Precomputed chronological order (see timeline.py): oldest first, undated
    # photos slotted in at the year the timeline solver estimated for them.
    summaries = []
    for row in timeline.ordered_photos(session, person_id):
        photo = session.get(Photo, row.photo_id)
        if not photo:
            continue
        s = _photo_summary(session, photo)
        s["estimated_year"] = row.estimated_year
        s["pinned_year"] = None if photo.date else photo.pinned_year
        summaries.append(s)
    return {
        "person": {"id": person.id, "name": person.display_name},
        "photos": summaries,
    }


class MoveBody(BaseModel):
    # Neighbours in the person's timeline where the photo was dropped
    # (None at either end).
    prev_id: Optional[int] = None
    next_id: Optional[int] = None


@app.post("/api/persons/{person_id}/photos/{photo_id}/move")
def move_person_photo(
    person_id: int,
    photo_id: int,
    body: MoveBody,
    session: Session = Depends(get_session),
):
    """Manually place an undated photo between two neighbours. The photo gets a
    pinned year that anchors it in every timeline it appears in."""
    if not session.get(Person, person_id):
        raise HTTPException(status_code=404, detail="Person not found")
    photo = session.get(Photo, photo_id)
    if not photo:
        raise HTTPException(status_code=404, detail="Photo not found")
    if photo.date:
        raise HTTPException(
            status_code=400, detail="Dated photos follow their date; edit the date instead"
        )
    rows = {r.photo_id: r for r in timeline.ordered_photos(session, person_id)}
    if photo_id not in rows:
        raise HTTPException(status_code=400, detail="Photo is not in this timeline")

    def neighbour_year(pid: Optional[int]) -> Optional[float]:
        if pid is None or pid == photo_id or pid not in rows:
            return None
        p = session.get(Photo, pid)
        year = timeline.anchor_year(p) if p else None
        return year if year is not None else rows[pid].estimated_year

    year = timeline.pin_between(neighbour_year(body.prev_id), neighbour_year(body.next_id))
    if year is None:
        raise HTTPException(status_code=400, detail="Neighbours have no known year")
    photo.pinned_year = year
    session.add(photo)
    session.commit()
    timeline.refresh(session)
    return person_photos(person_id, session)


@app.delete("/api/photos/{photo_id}/pin")
def unpin_photo(photo_id: int, session: Session = Depends(get_session)):
    """Drop a manual timeline placement; the photo's year is estimated again."""
    photo = session.get(Photo, photo_id)
    if not photo:
        raise HTTPException(status_code=404, detail="Photo not found")
    photo.pinned_year = None
    session.add(photo)
    session.commit()
    timeline.refresh(session)
    return {"id": photo.id, "pinned_year": None}


# ------------------------------- relations --------------------------------
def _relation_label(r: PersonRelation) -> str:
    if r.kind == "custom":
        return r.custom_label.strip() or "related"
    return r.kind


@app.get("/api/relations/graph")
def relations_graph(session: Session = Depends(get_session)):
    """Graph of every person (nodes) linked by explicit family/friend relations
    and by co-appearance in the same photo. Consumed by the Relations view."""
    persons = session.exec(select(Person).order_by(Person.display_name)).all()
    nodes = []
    for p in persons:
        photo_count = session.exec(
            select(func.count(func.distinct(Face.photo_id))).where(
                Face.person_id == p.id
            )
        ).one()
        nodes.append(
            {
                "id": p.id,
                "label": p.display_name or f"Person {p.id}",
                "photo_count": photo_count,
                "ghost": False,
            }
        )

    # Explicit, directed family/friend relations. Unresolved targets (a raw name
    # with no linked person) become dashed "ghost" nodes so no relation is lost.
    family_edges = []
    ghost_ids = {}
    for r in session.exec(select(PersonRelation)).all():
        target = r.related_person_id
        if target is None:
            raw = r.related_name_raw.strip()
            if not raw:
                continue
            key = f"raw:{raw.lower()}"
            if key not in ghost_ids:
                ghost_ids[key] = raw
                nodes.append(
                    {"id": key, "label": raw, "photo_count": 0, "ghost": True}
                )
            target = key
        family_edges.append(
            {
                "from": r.person_id,
                "to": target,
                "label": _relation_label(r),
                "is_auto": r.is_auto,
            }
        )

    # Undirected co-occurrence: people whose faces share a photo, weighted by the
    # number of shared photos.
    rows = session.exec(
        select(Face.photo_id, Face.person_id).where(Face.person_id.is_not(None))
    ).all()
    by_photo: dict[int, set] = {}
    for photo_id, person_id in rows:
        by_photo.setdefault(photo_id, set()).add(person_id)
    pair_counts: dict[tuple, int] = {}
    for people in by_photo.values():
        ordered = sorted(people)
        for i in range(len(ordered)):
            for j in range(i + 1, len(ordered)):
                pair = (ordered[i], ordered[j])
                pair_counts[pair] = pair_counts.get(pair, 0) + 1
    together_edges = [
        {"from": a, "to": b, "weight": n} for (a, b), n in pair_counts.items()
    ]

    return {
        "nodes": nodes,
        "family_edges": family_edges,
        "together_edges": together_edges,
    }


@app.get("/api/relations/shared")
def relations_shared(
    a: int, b: int, session: Session = Depends(get_session)
):
    """Photos in which persons ``a`` and ``b`` both have a tagged face."""
    person_a = session.get(Person, a)
    person_b = session.get(Person, b)
    if not person_a or not person_b:
        raise HTTPException(status_code=404, detail="Person not found")
    ids_a = set(
        session.exec(
            select(Face.photo_id).where(Face.person_id == a).distinct()
        ).all()
    )
    ids_b = set(
        session.exec(
            select(Face.photo_id).where(Face.person_id == b).distinct()
        ).all()
    )
    shared = ids_a & ids_b
    photos = [session.get(Photo, pid) for pid in shared]
    photos = [p for p in photos if p]
    photos.sort(key=lambda p: (p.taken_at or p.imported_at))
    return {
        "person_a": {"id": person_a.id, "name": person_a.display_name},
        "person_b": {"id": person_b.id, "name": person_b.display_name},
        "photos": [_photo_summary(session, p) for p in photos],
    }


@app.post("/api/relations/deduce")
def relations_deduce(session: Session = Depends(get_session)):
    """Regenerate all transitively deducible relations. Previous auto rows are
    discarded and recomputed from the user-entered (manual) relations."""
    for row in session.exec(
        select(PersonRelation).where(
            PersonRelation.is_auto == True  # noqa: E712
        )
    ).all():
        session.delete(row)
    session.commit()

    manual = session.exec(
        select(PersonRelation).where(
            PersonRelation.is_auto == False,  # noqa: E712
            PersonRelation.related_person_id.is_not(None),
        )
    ).all()
    triples = [(r.person_id, r.related_person_id, r.kind) for r in manual]

    # Triples that already exist as manual relations must not be duplicated.
    existing = {(r.person_id, r.related_person_id, r.kind) for r in manual}

    created = 0
    for person_id, related_id, kind in relations.deduce(triples):
        if (person_id, related_id, kind) in existing:
            continue
        existing.add((person_id, related_id, kind))
        session.add(
            PersonRelation(
                person_id=person_id,
                related_person_id=related_id,
                kind=kind,
                is_auto=True,
            )
        )
        created += 1
    session.commit()
    return {"created": created}


# ------------------------------- albums -----------------------------------
class AlbumBody(BaseModel):
    name: Optional[str] = None


def _album_stats(session: Session, album_id: int) -> dict:
    image_count = session.exec(
        select(func.count(Photo.id)).where(Photo.album_id == album_id)
    ).one()
    face_count = session.exec(
        select(func.count(Face.id))
        .select_from(Face)
        .join(Photo, Face.photo_id == Photo.id)
        .where(Photo.album_id == album_id)
    ).one()
    identity_count = session.exec(
        select(func.count(func.distinct(Face.person_id)))
        .select_from(Face)
        .join(Photo, Face.photo_id == Photo.id)
        .where(Photo.album_id == album_id, Face.person_id.is_not(None))
    ).one()
    return {
        "image_count": image_count,
        "face_count": face_count,
        "identity_count": identity_count,
    }


def _next_album_name(session: Session) -> str:
    n = session.exec(select(func.count(Album.id))).one() + 1
    name = f"Album_{n}"
    while session.exec(select(Album).where(Album.name == name)).first():
        n += 1
        name = f"Album_{n}"
    return name


@app.get("/api/albums")
def list_albums(session: Session = Depends(get_session)):
    albums = session.exec(select(Album).order_by(Album.id)).all()
    out = [
        {"id": a.id, "name": a.name, **_album_stats(session, a.id)} for a in albums
    ]
    return {"albums": out}


@app.post("/api/albums")
def create_album(
    body: Optional[AlbumBody] = None, session: Session = Depends(get_session)
):
    name = (body.name or "").strip() if body else ""
    if not name:
        name = _next_album_name(session)
    if session.exec(select(Album).where(Album.name == name)).first():
        raise HTTPException(status_code=400, detail="Album name already exists")
    album = Album(name=name)
    session.add(album)
    session.commit()
    session.refresh(album)
    return {"id": album.id, "name": album.name}


@app.patch("/api/albums/{album_id}")
def rename_album(
    album_id: int, body: AlbumBody, session: Session = Depends(get_session)
):
    album = session.get(Album, album_id)
    if not album:
        raise HTTPException(status_code=404, detail="Album not found")
    name = (body.name or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="Name cannot be empty")
    dup = session.exec(
        select(Album).where(Album.name == name, Album.id != album_id)
    ).first()
    if dup:
        raise HTTPException(status_code=400, detail="Album name already exists")
    album.name = name
    session.add(album)
    session.commit()
    return {"id": album.id, "name": album.name}


@app.delete("/api/albums/{album_id}")
def delete_album(album_id: int, session: Session = Depends(get_session)):
    album = session.get(Album, album_id)
    if not album:
        raise HTTPException(status_code=404, detail="Album not found")
    ref_ids: list[int] = []
    files: list[str] = []
    person_ids: set[int] = set()
    for photo in session.exec(select(Photo).where(Photo.album_id == album_id)).all():
        photo_refs, photo_files, photo_persons = _purge_photo(session, photo)
        ref_ids += photo_refs
        files += photo_files
        person_ids |= photo_persons
    session.delete(album)
    session.commit()
    if person_ids:
        timeline.refresh(session)
    for face_id in ref_ids:
        recognize.remove(face_id)
    for name in files:
        warp.delete_file(name)
    return {"status": "deleted", "id": album_id}


@app.get("/api/albums/{album_id}/export")
def export_album(album_id: int, session: Session = Depends(get_session)):
    album = session.get(Album, album_id)
    if not album:
        raise HTTPException(status_code=404, detail="Album not found")
    pdf = export.build_album_pdf(session, album)
    # HTTP headers are latin-1; keep an ASCII fallback and hand the real UTF-8
    # (e.g. Latvian) name via RFC 5987 filename* for modern browsers.
    ascii_name = "".join(
        c if c.isascii() and (c.isalnum() or c in " -_") else "_" for c in album.name
    ).strip()
    fallback = f"{ascii_name or 'album'}.pdf"
    utf8_name = quote(f"{album.name}.pdf")
    headers = {
        "Content-Disposition": (
            f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{utf8_name}"
        )
    }
    return StreamingResponse(pdf, media_type="application/pdf", headers=headers)


# ------------------------------- jobs -------------------------------------
@app.get("/api/jobs")
def list_jobs(session: Session = Depends(get_session)):
    rows = session.exec(select(Job).order_by(Job.id.desc())).all()
    out = []
    for j in rows:
        photo = session.get(Photo, j.photo_id)
        out.append(
            {
                "id": j.id,
                "photo_id": j.photo_id,
                "display_filename": photo.display_filename if photo else None,
                "kind": j.kind,
                "status": j.status,
                "priority": j.priority,
                "error": j.error,
                "created_at": j.created_at,
                "started_at": j.started_at,
                "updated_at": j.updated_at,
            }
        )
    return {"jobs": out}


# ------------------------------- frontend ---------------------------------
@app.get("/")
def index():
    """Serve the SPA shell, cache-busting app.js/style.css by mtime so browsers
    pick up edits without a manual hard refresh."""
    html = (FRONTEND_DIR / "index.html").read_text(encoding="utf-8")
    for name in ("app.js", "style.css"):
        try:
            version = int((FRONTEND_DIR / "static" / name).stat().st_mtime)
        except OSError:
            continue
        html = html.replace(f"/static/{name}", f"/static/{name}?v={version}")
    return HTMLResponse(html, headers={"Cache-Control": "no-cache"})


app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True), name="frontend")
