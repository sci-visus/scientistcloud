"""
Volume Explorer.

One OpenVisus dataset, one transfer-function window:
- a 2D slice at the chosen direction, offset, and time
- a histogram range brush that hides scalars outside the window
- a coarse vtk.js volume using that same window as opacity
- a depth image under a line drawn on the slice
- streamlines when the IDX has a velocity field, seeded on that line

With scientistCloudLib on PYTHONPATH this uses the shared loaders and can
save a default view. Without it, put SCDash_volume_explorer.py in this
directory and open an idx directly:

    LOCAL_BASE_DIR=/path/to/data.idx python VolumeExplorer.py

or visit /VolumeExplorer/?uuid=https://host/data.idx
"""
from __future__ import annotations

import importlib
import json
import os
import sys
import traceback
from urllib.parse import parse_qs, unquote

import numpy as np
from dash import ALL, Dash, Input, Output, Patch, State, ctx, dcc, html, no_update
from flask import Flask, jsonify, request
import plotly.graph_objects as go

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)


def _import_module(package_name, flat_name):
    """Package first, then a copy of the module sitting next to this file."""
    try:
        return importlib.import_module(package_name)
    except ImportError:
        pass
    try:
        return importlib.import_module(flat_name)
    except ImportError:
        return None


_volume_mod = _import_module(
    "SCLib_Dashboards.SCDash_volume_explorer",
    "SCDash_volume_explorer",
)
if _volume_mod is None:
    raise ImportError(
        "Place SCDash_volume_explorer.py next to VolumeExplorer.py, "
        "or add scientistCloudLib to PYTHONPATH."
    )

_VOLUME_EXPORTS = (
    "PALETTES",
    "AXIS_NAMES",
    "PLANE_NAMES",
    "apply_opacity_window",
    "axis_ranges_from_slice_box",
    "clamp_layer",
    "compute_streamlines",
    "default_scalar_field",
    "downsample_2d",
    "field_descriptors",
    "find_velocity",
    "finite_minmax",
    "fraction_point",
    "initial_window",
    "layer_count",
    "logic_shape_from_db",
    "logic_window_from_view",
    "map_offset",
    "mask_to_window",
    "orthogonal_axes",
    "palette_family",
    "palette_record",
    "plane_from_volume",
    "polydata_mesh_state",
    "read_box_volume",
    "read_coarse_volume",
    "read_depth_columns",
    "read_plane",
    "read_vector_volume",
    "sample_curtain",
    "scalar_histogram",
    "seeds_for_streamlines",
    "volume_mesh_state",
)
globals().update({name: getattr(_volume_mod, name) for name in _VOLUME_EXPORTS})

_portal_mod = _import_module(
    "SCLib_Dashboards.SCDash_openvisus_load",
    "SCDash_openvisus_load",
)
_USING_SCLIB = _portal_mod is not None and hasattr(_portal_mod, "resolve_openvisus_load_target")


class _StandaloneTarget:
    def __init__(self, load_url):
        self.load_url = load_url


def _standalone_resolve(portal_uuid="", local_dev_path=None, **_ignored):
    """Open a local idx or a remote idx URL when ScientistCloud is not installed."""
    if local_dev_path:
        return _StandaloneTarget(str(local_dev_path))
    key = str(portal_uuid or "").strip()
    if key.startswith(("http://", "https://")) or key.endswith(".idx") or os.path.exists(key):
        return _StandaloneTarget(os.path.abspath(key) if os.path.exists(key) else key)
    raise RuntimeError(
        "Pass ?uuid=https://host/data.idx or ?uuid=/path/to/data.idx, or set LOCAL_BASE_DIR."
    )


def _standalone_load_prefs(*_args, **_kwargs):
    return None


def _standalone_save_prefs(*_args, **_kwargs):
    return False, "Saving a default view needs ScientistCloud."


def _standalone_find(*_args, **_kwargs):
    return None


def _standalone_owns(*_args, **_kwargs):
    return False


if _USING_SCLIB:
    find_dataset_document = _portal_mod.find_dataset_document
    load_dataset_view_prefs = _portal_mod.load_dataset_view_prefs
    resolve_openvisus_load_target = _portal_mod.resolve_openvisus_load_target
    save_dataset_view_prefs = _portal_mod.save_dataset_view_prefs
    user_owns_dataset = _portal_mod.user_owns_dataset
else:
    find_dataset_document = _standalone_find
    load_dataset_view_prefs = _standalone_load_prefs
    resolve_openvisus_load_target = _standalone_resolve
    save_dataset_view_prefs = _standalone_save_prefs
    user_owns_dataset = _standalone_owns
    print("[VolumeExplorer] ScientistCloud library not found; opening idx paths and URLs only.")

try:
    import OpenVisus as ov
except ImportError:
    from OpenVisus import LoadDataset as _load_dataset

    class _OpenVisusModule:
        LoadDataset = staticmethod(_load_dataset)

    ov = _OpenVisusModule()

try:
    import dash_vtk
except ImportError:
    dash_vtk = None

try:
    from mongo_connection import get_mongo_client
except ImportError:
    get_mongo_client = None


PORT = int(os.environ.get("DASHBOARD_PORT", "8065"))
# Without the library there is no nginx /dashboard prefix, so the page is served
# at /VolumeExplorer/ the same way a local preview is.
_LOCAL_DEV = (
    os.getenv("SC_DASHBOARD_LOCAL_DEV", "").lower() in ("1", "true", "yes")
    or not _USING_SCLIB
)
_LOCAL_DATASET = os.getenv("LOCAL_BASE_DIR", "").strip()
# The slice follows the quality slider. The 3D read stays at this level:
# coarser than -6 collapses the depth axis and those samples miss the value window.
VOLUME_QUALITY = -6
DEPLOY_SERVER = os.getenv("DEPLOY_SERVER") or ""
DB_NAME = os.getenv("DB_NAME")
COLLECTION = None
if get_mongo_client and DB_NAME:
    try:
        COLLECTION = get_mongo_client()[DB_NAME]["visstoredatas"]
    except Exception as mongo_ex:
        print(f"[VolumeExplorer] Mongo unavailable: {mongo_ex}")


class _Cache:
    def __init__(self):
        self.url = None
        self.db = None
        self.logic_shape = ()
        self.timesteps = [0]
        self.fields = []
        self.velocity = None
        self.scalar_field = None
        self.volumes = {}
        self.vectors = {}
        self.curtains = {}
        self.plane = None


CACHE = _Cache()
server = Flask(__name__)
# Local runs have no nginx prefix, so the page and its scripts share one path.
_REQUEST_PREFIX = "/VolumeExplorer/" if _LOCAL_DEV else "/dashboard/VolumeExplorer/"
app = Dash(
    __name__,
    server=server,
    routes_pathname_prefix="/VolumeExplorer/",
    requests_pathname_prefix=_REQUEST_PREFIX,
)
app.config.suppress_callback_exceptions = True
app.title = "Volume Explorer"


def current_user_email():
    email = (request.headers.get("X-SC-User-Email") or "").strip()
    if "@" in email:
        return email
    token = request.cookies.get("auth_token") or request.cookies.get("dashboard_auth_token")
    secret = os.getenv("SECRET_KEY")
    if not token or not secret:
        return None
    try:
        import jwt
        decoded = jwt.decode(token, secret, algorithms=["HS256"])
    except Exception:
        return None
    found = decoded.get("user") or decoded.get("email")
    if isinstance(found, str) and "@" in found:
        return found
    return None


def _query(search):
    params = parse_qs(unquote(search or "").lstrip("?"))
    uuid = (params.get("uuid") or [None])[0]
    portal_uuid = (params.get("portal_uuid") or [None])[0]
    # Saved view settings live on the portal dataset. A public link can put the
    # remote IDX URL in uuid and the Mongo id in portal_uuid.
    return (
        uuid,
        (params.get("server") or ["false"])[0],
        (params.get("name") or [""])[0],
        portal_uuid or uuid,
    )


def _timesteps(db):
    try:
        steps = list(db.getTimesteps())
    except Exception:
        steps = []
    cleaned = []
    for step in steps:
        try:
            cleaned.append(int(step))
        except (TypeError, ValueError):
            continue
    return cleaned or [0]


def _time_marks(first, last):
    """End labels for the time slider. The current value is shown beside Frame delay."""
    first, last = int(first), int(last)
    if first == last:
        return {first: str(first)}
    return {first: str(first), last: str(last)}


def _next_timestep(current, speed, steps):
    """Move `speed` entries forward in the IDX timestep list, wrapping at the end."""
    usable = []
    for step in steps or []:
        try:
            usable.append(int(step))
        except (TypeError, ValueError):
            continue
    if len(usable) < 2:
        return None
    speed = max(int(speed or 1), 1)
    try:
        current = int(current if current is not None else usable[0])
    except (TypeError, ValueError):
        current = usable[0]
    index = 0
    for i, step in enumerate(usable):
        if step <= current:
            index = i
        else:
            break
    return usable[(index + speed) % len(usable)]


def _local_idx_path(path):
    """An idx file, or the only idx inside a directory."""
    path = os.path.abspath(os.path.expanduser(path))
    if os.path.isfile(path):
        return path
    if not os.path.isdir(path):
        raise RuntimeError(f"Local dataset not found: {path}")
    idx_files = sorted(
        os.path.join(path, name)
        for name in os.listdir(path)
        if name.endswith(".idx") and not name.startswith(".")
    )
    if len(idx_files) == 1:
        return idx_files[0]
    if not idx_files:
        raise RuntimeError(f"No .idx file in {path}")
    names = ", ".join(os.path.basename(item) for item in idx_files)
    raise RuntimeError(f"More than one .idx file in {path}: {names}")


def _open_dataset(search):
    uuid, server_flag, name, prefs_uuid = _query(search)
    local_path = ""
    if _LOCAL_DEV and _LOCAL_DATASET:
        local_path = _local_idx_path(_LOCAL_DATASET)
        if not uuid:
            uuid = "local"
        if not name:
            name = os.path.splitext(os.path.basename(local_path))[0]
    elif not uuid:
        if _USING_SCLIB:
            raise RuntimeError("Open a dataset from the ScientistCloud portal.")
        raise RuntimeError(
            "Pass ?uuid=https://host/data.idx or ?uuid=/path/to/data.idx, or set LOCAL_BASE_DIR."
        )
    target = resolve_openvisus_load_target(
        portal_uuid=uuid,
        server=server_flag or "false",
        name=name or "",
        collection=COLLECTION,
        deploy_server=DEPLOY_SERVER,
        local_dev_path=local_path or None,
        log=print,
    )
    if CACHE.url != target.load_url or CACHE.db is None:
        CACHE.url = target.load_url
        CACHE.db = ov.LoadDataset(target.load_url)
        CACHE.logic_shape = logic_shape_from_db(CACHE.db)
        CACHE.timesteps = _timesteps(CACHE.db)
        CACHE.fields = field_descriptors(CACHE.db)
        CACHE.velocity = find_velocity(CACHE.fields)
        CACHE.scalar_field = default_scalar_field(CACHE.fields, CACHE.velocity)
        CACHE.volumes = {}
        CACHE.vectors = {}
        CACHE.curtains = {}
        print(
            f"[VolumeExplorer] loaded shape={CACHE.logic_shape} "
            f"timesteps={CACHE.timesteps} velocity={CACHE.velocity}"
        )
    prefs = load_dataset_view_prefs(COLLECTION, prefs_uuid) or {}
    return uuid, name or "", prefs, prefs_uuid


def _volume_key(timestep, quality):
    return (int(timestep), int(quality), CACHE.scalar_field)


def _get_volume(timestep, quality):
    key = _volume_key(timestep, quality)
    if key not in CACHE.volumes:
        volume, step, raw_shape = read_coarse_volume(
            CACHE.db,
            CACHE.logic_shape,
            timestep,
            quality,
            field=CACHE.scalar_field,
        )
        vectors = None
        if CACHE.velocity:
            try:
                vectors = read_vector_volume(
                    CACHE.db,
                    CACHE.logic_shape,
                    CACHE.velocity,
                    timestep,
                    quality,
                    step,
                    volume.shape,
                )
            except Exception as ex:
                print(f"[VolumeExplorer] velocity read failed: {ex}")
                vectors = None
        CACHE.volumes[key] = volume
        CACHE.vectors[key] = vectors
    return CACHE.volumes[key], CACHE.vectors.get(key)


def _empty_figure(title, height=360):
    fig = go.Figure()
    fig.update_layout(title=title, margin=dict(l=40, r=20, t=40, b=30), height=height)
    return fig


def _heatmap(image, title, colorscale, vmin, vmax, height=460, x_title="column", y_title="row", zoom=False):
    fig = go.Figure(data=go.Heatmap(
        z=image,
        colorscale=colorscale,
        zmin=vmin,
        zmax=vmax,
        colorbar=dict(title="value", len=0.8),
        hovertemplate=f"{x_title} %{{x}}<br>{y_title} %{{y}}<br>%{{z}}<extra></extra>",
    ))
    fig.update_layout(
        title=title,
        margin=dict(l=40, r=20, t=40, b=30),
        height=height,
        xaxis_title=x_title,
        yaxis_title=y_title,
        dragmode="zoom",
    )
    if zoom:
        # One data step is one pixel on both axes. The browser then sets the
        # figure height so that square box uses the full column width.
        # A heatmap's default axis puts row 0 at the top. This dataset's +Y
        # points up, the same way the volume is built, so row 0 stays at the bottom.
        token = str(zoom)
        rows = int(getattr(image, "shape", (1, 1))[0])
        cols = int(image.shape[1]) if getattr(image, "ndim", 0) > 1 else 1
        fig.update_layout(uirevision=token)
        fig.update_xaxes(
            range=[-0.5, max(cols - 0.5, 0.5)],
            autorange=False,
            uirevision=token,
            constrain="domain",
        )
        fig.update_yaxes(
            range=[-0.5, max(rows - 0.5, 0.5)],
            autorange=False,
            uirevision=token,
            scaleanchor="x",
            scaleratio=1,
            constrain="domain",
        )
    return fig


def _restore_slice_zoom(fig, box, rows, cols):
    """Open the slice on the saved zoom. Fractions match the box the volume reads."""
    ranges = axis_ranges_from_slice_box(box, rows, cols)
    if not ranges:
        return
    fig.update_xaxes(range=ranges[0], autorange=False)
    fig.update_yaxes(range=ranges[1], autorange=False)


def _restore_depth_zoom(fig, box):
    if not isinstance(box, (list, tuple)) or len(box) < 2:
        return
    data = getattr(fig, "data", None)
    if not data or getattr(data[0], "type", "") != "heatmap":
        return
    try:
        fig.update_yaxes(range=[float(box[0]), float(box[1])], autorange=False)
    except (TypeError, ValueError):
        return


def _opened_view_boxes(slice_box, depth_box, meta):
    """Use the live zoom. On dataset open, the stores can still be empty, so use the saved one."""
    triggered = set()
    for item in (ctx.triggered or []):
        triggered.add(str(item.get("prop_id") or "").split(".")[0])
    if "meta" not in triggered:
        return slice_box, depth_box
    if slice_box is None:
        slice_box = (meta or {}).get("saved_slice_box")
    if depth_box is None:
        depth_box = (meta or {}).get("saved_depth_box")
    return slice_box, depth_box


def _histogram_figure(values, vmin, vmax):
    counts, edges = scalar_histogram(values)
    centers = ((edges[:-1] + edges[1:]) / 2.0).tolist()
    fig = go.Figure(data=go.Bar(x=centers, y=counts.tolist(), marker_color="#6c63b5"))
    fig.add_vrect(x0=vmin, x1=vmax, fillcolor="rgba(255, 196, 64, 0.25)", line_width=0)
    fig.update_layout(
        margin=dict(l=36, r=8, t=8, b=28),
        height=156,
        bargap=0,
        xaxis_title="value",
        yaxis_title="count",
        showlegend=False,
        dragmode="select",
        selectdirection="h",
    )
    return fig


def _volume_view(
    volume, vectors, vmin, vmax, seeds, show_lines, preset, depth_axis=2, caption=None, token_extra="",
    zero_at_top=True,
):
    if dash_vtk is None:
        return html.Div("vtk.js is not installed in this dashboard image.")
    data_min, data_max = finite_minmax(volume)
    inside = np.isfinite(volume) & (volume >= vmin) & (volume <= vmax)
    print(
        f"[VolumeExplorer] volume shape={tuple(volume.shape)} "
        f"data=[{data_min:.6g}, {data_max:.6g}] window=[{float(vmin):.6g}, {float(vmax):.6g}] "
        f"inside={int(np.count_nonzero(inside))}"
    )
    if not np.any(inside):
        return html.Div(
            f"No voxels inside the value range {float(vmin):.4g}–{float(vmax):.4g}. "
            f"This volume spans {data_min:.4g}–{data_max:.4g}.",
            style={"color": "#a33", "padding": "12px"},
        )
    windowed, _nodata = apply_opacity_window(volume, vmin, vmax)
    # A new id makes vtk.js rebuild the view. Without it the pane stays on the
    # first frame when the value range or the volume changes. Palette is not
    # part of the id: the camera stays, and the transfer-function editor keeps
    # the slice palette and the value window.
    token = (
        f"{volume.shape[0]}_{volume.shape[1]}_{volume.shape[2]}_"
        f"{int(round(float(vmin) * 1000))}_{int(round(float(vmax) * 1000))}_"
        f"{token_extra}"
    )
    # scalarOpacityUnitDistance is (component, distance). A bare float is ignored,
    # and the default distance of 1 paints the grid as a solid black box.
    # VolumeController is the opacity curve. Its startup path paints
    # erdc_rainbow_bright across the whole scalar range, including the hidden
    # values below the window. A browser hook puts the slice palette back and
    # maps it across vmin..vmax.
    unit = max(float(np.mean(volume.shape[:3])) / 40.0, 1.0)
    children = [
        dash_vtk.VolumeRepresentation(
            [
                dash_vtk.VolumeController(rescaleColorMap=False, size=[320, 110]),
                dash_vtk.Volume(id=f"volume-data-{token}", state=volume_mesh_state(windowed, depth_axis)),
            ],
            id=f"volume-rep-{token}",
            colorMapPreset=preset,
            colorDataRange=[float(vmin), float(vmax)],
            property={"scalarOpacityUnitDistance": [0, unit]},
        )
    ]
    note = ""
    if show_lines:
        if vectors is None:
            note = "This dataset has no velocity field, so streamlines stay off."
        else:
            try:
                polydata = compute_streamlines(vectors, seeds)
                if polydata is None:
                    note = "Streamlines did not leave the seed rake. Try another line or a lower quality."
                else:
                    children.append(dash_vtk.GeometryRepresentation(
                        [dash_vtk.Mesh(state=polydata_mesh_state(polydata))],
                        property={"color": [1, 1, 1], "lineWidth": 2},
                    ))
            except Exception as ex:
                print(f"[VolumeExplorer] streamlines failed: {ex}")
                traceback.print_exc()
                note = f"Streamlines failed: {ex}"
    # Default camera looks straight down the thin axis, so the volume reads as a slice.
    # An oblique position is reframed by vtk.js onto the dataset center.
    # Index 0 of the depth axis is the origin. Point that axis up or down to match
    # the depth plot's "Depth 0 at top" box: ocean layer 0 stays at the top.
    axis = int(depth_axis) if int(depth_axis) in (0, 1, 2) else 2
    up = [0.0, 0.0, 0.0]
    up[axis] = -1.0 if zero_at_top else 1.0
    view = dash_vtk.View(
        id=f"volume-view-{token}",
        children=children,
        background=[0.04, 0.04, 0.06],
        cameraPosition=[1.5, -1.7, 1.2],
        cameraViewUp=up,
    )
    return html.Div([
        html.Span(
            f"{axis}-{'top' if zero_at_top else 'bottom'}",
            id="volume-orient",
            style={"display": "none"},
        ),
        html.Div(view, style={"height": "460px", "width": "100%"}),
        html.Div(
            caption or (
                f"The vertical axis is {AXIS_NAMES[int(depth_axis) if int(depth_axis) in (0, 1, 2) else 2]} "
                "depth, the same axis Offset moves through. Color uses the palette and the value range."
            ),
            style={"color": "#666", "fontSize": "13px", "marginTop": "6px"},
        ),
        html.Div(note, style={"color": "#666", "fontSize": "13px"}),
    ])


def _crop_xyz(volume, logic_shape, box):
    """Crop an X,Y,Z volume with the same fractions as a logic box."""
    data = np.asarray(volume)
    slices = []
    for axis in range(3):
        length = int(data.shape[axis])
        logic = max(int(logic_shape[axis]), 1)
        i0 = int(np.clip(round(float(box[0][axis]) / float(logic) * length), 0, max(length - 1, 0)))
        i1 = int(np.clip(round(float(box[1][axis]) / float(logic) * length), i0 + 1, length))
        slices.append(slice(i0, i1))
    return data[tuple(slices)]


def _focused_volume_pane(
    timestep, direction, depth_axis, logic_shape, vmin, vmax, palette,
    show_lines, slice_box, depth_box, volume_quality, zero_at_top=True,
):
    """Volume of the slice view through the depth view, at the chosen detail."""
    requested = int(volume_quality if volume_quality is not None else -4)
    direction = int(direction) if int(direction or 0) in (0, 1, 2) else 2
    depth_axis = int(depth_axis) if int(depth_axis if depth_axis is not None else direction) in (0, 1, 2) else direction
    box = logic_window_from_view(logic_shape, direction, depth_axis, slice_box, depth_box)
    stride = 1
    try:
        volume, stride, used = read_box_volume(
            CACHE.db, box, int(timestep), requested, field=CACHE.scalar_field,
        )
        vectors = None
    except Exception as ex:
        print(f"[VolumeExplorer] view volume failed: {ex}")
        volume, vectors = _get_volume(int(timestep), min(requested, VOLUME_QUALITY))
        volume = _crop_xyz(volume, logic_shape, box)
        if vectors is not None:
            vectors = _crop_xyz(vectors, logic_shape, box)
            if tuple(vectors.shape[:3]) != tuple(volume.shape[:3]):
                vectors = None
        used = min(requested, VOLUME_QUALITY)
    depth_name = AXIS_NAMES[depth_axis]
    detail = f"detail {used}"
    if used != requested:
        detail += f" (the view is still large for {requested})"
    if int(stride) > 1:
        detail += f", thinned {int(stride)}×"
    top = "0 at the top" if zero_at_top else "0 at the bottom"
    caption = (
        f"Time {int(timestep)}. Vertical axis is {depth_name} depth "
        f"{box[0][depth_axis]}–{max(box[1][depth_axis] - 1, box[0][depth_axis])}, "
        f"{top}, the same way the depth plot is drawn. The other two axes are the top-left view. "
        f"Volume {detail}. Color uses the same palette as the slice, across the value range."
    )
    # Timestep, depth axis, and the slice window are part of the vtk id.
    # Same shape at a new time or a new footprint would otherwise leave the
    # previous frame on screen. A new id also rebuilds the camera and the
    # opacity editor; the browser hook puts the user's viewpoint and curve back.
    token = (
        f"t{int(timestep)}_d{depth_axis}_{used}_"
        f"{box[0][0]}_{box[1][0]}_{box[0][1]}_{box[1][1]}_{box[0][2]}_{box[1][2]}_"
        f"{'top' if zero_at_top else 'bottom'}"
    )
    seeds = []
    draw_lines = bool(show_lines and vectors is not None)
    if draw_lines:
        seeds = seeds_for_streamlines(volume.shape, depth_axis, max(volume.shape[depth_axis] // 2, 0))
    return _volume_view(
        volume, vectors, float(vmin), float(vmax), seeds, draw_lines,
        palette_record(palette)["vtk"], depth_axis, caption=caption, token_extra=token,
        zero_at_top=zero_at_top,
    )


def _banner(name):
    title = f"ScientistCloud | Volume Explorer: {name}" if name else "ScientistCloud | Volume Explorer"
    return html.Div(title, style={
        "background": "#4E477F",
        "color": "white",
        "padding": "10px 16px",
        "fontWeight": "600",
    })


_PURPLE = "#4E477F"
_DEFAULT_CONTROL = "offset"
_CONTROL_TABS = (
    ("window", "Value range"),
    ("offset", "Offset"),
    ("time", "Time"),
    ("quality", "Quality"),
    ("palette", "Palette"),
    ("direction", "Direction"),
    ("depth-axis", "Depth axis"),
    ("volume-quality", "Volume detail"),
    ("streamlines", "Streamlines"),
)
_LABEL = {"fontSize": "12px", "fontWeight": "600", "color": "#3d3766"}
_HINT = {"color": "#666", "fontSize": "12px", "marginTop": "2px"}


def _tab_style(active):
    return {
        "flex": "1 1 120px",
        "minWidth": "120px",
        "border": f"1px solid {_PURPLE}",
        "borderRadius": "4px",
        "padding": "8px 10px",
        "cursor": "pointer",
        "fontSize": "13px",
        "fontWeight": "600",
        "lineHeight": "1.2",
        "textAlign": "center",
        "whiteSpace": "nowrap",
        "background": _PURPLE if active else "white",
        "color": "white" if active else _PURPLE,
    }


def _panel_style(active, row=False):
    # display:none, not visibility:hidden. Slider tooltips force themselves
    # visible and would otherwise float over the control that is showing.
    return {
        "boxSizing": "border-box",
        "display": "flex" if active else "none",
        "flexDirection": "row" if row else "column",
        "alignItems": "center",
        "justifyContent": "center",
        "gap": "12px" if row else "4px",
        "width": "100%",
        "minHeight": "168px" if row else "112px",
        "padding": "8px 12px",
    }


def _save_style(visible):
    style = {
        "flex": "0 0 auto",
        "border": f"1px solid {_PURPLE}",
        "borderRadius": "4px",
        "padding": "8px 12px",
        "cursor": "pointer",
        "fontSize": "13px",
        "fontWeight": "600",
        "whiteSpace": "nowrap",
        "background": "white",
        "color": _PURPLE,
    }
    if not visible:
        style["display"] = "none"
    return style


def _control_styles(active):
    panels = [_panel_style(key == active, row=(key == "window")) for key, _label in _CONTROL_TABS]
    buttons = [_tab_style(key == active) for key, _label in _CONTROL_TABS]
    return panels + buttons


def _control_outputs():
    return (
        [Output(f"panel-{key}", "style") for key, _label in _CONTROL_TABS]
        + [Output({"type": "control-tab", "index": key}, "style") for key, _label in _CONTROL_TABS]
        + [Output("control-row", "style")]
    )


_STYLE_BY_TAB = {key: _control_styles(key) for key, _label in _CONTROL_TABS}
_STREAM_BUTTON = len(_CONTROL_TABS) + [key for key, _label in _CONTROL_TABS].index("streamlines")
_CONTROL_ROW_STYLE = {
    "position": "relative",
    "margin": "0 12px 10px",
    "background": "#f6f4fb",
    "border": "1px solid #d9d4ea",
    "borderTop": "3px solid #4E477F",
    "borderRadius": "6px",
}
_SWITCH_CONTROL = """
function(_clicks, velocityOk) {
    var styles = %s;
    var fallback = %s;
    var rowOpen = %s;
    var rowClosed = %s;
    var streamButton = %d;
    function copyStyle(style) {
        var copy = {};
        for (var key in style) {
            if (Object.prototype.hasOwnProperty.call(style, key)) {
                copy[key] = style[key];
            }
        }
        return copy;
    }
    if (!window._veControl) {
        window._veControl = {active: fallback, open: true, clicks: null};
    }
    var state = window._veControl;
    var clicks = _clicks || [];
    var previous = state.clicks;
    var clicked = false;
    if (previous) {
        for (var i = 0; i < clicks.length; i++) {
            if ((clicks[i] || 0) !== (previous[i] || 0)) clicked = true;
        }
    }
    state.clicks = clicks.slice();
    var trig = dash_clientside.callback_context.triggered_id;
    var index = null;
    if (trig && typeof trig === "object") {
        index = trig.index;
    } else if (typeof trig === "string") {
        try {
            index = JSON.parse(trig).index;
        } catch (e) {
            index = null;
        }
    }
    if (!velocityOk && index === "streamlines") index = null;
    if (clicked && index && Object.prototype.hasOwnProperty.call(styles, index)) {
        if (index === state.active) state.open = !state.open;
        else {
            state.active = index;
            state.open = true;
        }
    }
    if (!velocityOk && state.active === "streamlines") state.active = fallback;
    if (!Object.prototype.hasOwnProperty.call(styles, state.active)) state.active = fallback;
    var chosen = styles[state.active].map(copyStyle);
    if (!state.open) {
        var panelCount = chosen.length / 2;
        for (var p = 0; p < panelCount; p++) chosen[p].display = "none";
    }
    if (!velocityOk) chosen[streamButton].display = "none";
    setTimeout(function () {
        window.dispatchEvent(new Event("resize"));
        if (window.Plotly) {
            var plots = document.querySelectorAll(".js-plotly-plot");
            for (var n = 0; n < plots.length; n++) window.Plotly.Plots.resize(plots[n]);
        }
    }, 40);
    return chosen.concat([copyStyle(state.open ? rowOpen : rowClosed)]);
}
""" % (
    json.dumps(_STYLE_BY_TAB),
    json.dumps(_DEFAULT_CONTROL),
    json.dumps(_CONTROL_ROW_STYLE),
    json.dumps({**_CONTROL_ROW_STYLE, "display": "none"}),
    _STREAM_BUTTON,
)


app.layout = html.Div(style={"background": "white", "minHeight": "100vh", "color": "#222"}, children=[
    dcc.Location(id="url", refresh=False),
    dcc.Store(id="meta"),
    dcc.Store(id="transect-points"),
    dcc.Store(id="line-draw", data=0),
    dcc.Store(id="slice-revision", data=0),
    dcc.Store(id="slice-box"),
    dcc.Store(id="slice-view-event"),
    dcc.Store(id="depth-box"),
    dcc.Store(id="depth-view-event"),
    dcc.Store(id="has-velocity", data=False),
    dcc.Store(id="slice-hover-side"),
    dcc.Store(id="palette-paint"),
    dcc.Store(id="square-fit"),
    dcc.Store(id="volume-tf"),
    dcc.Store(id="volume-tf-edit"),
    dcc.Store(id="time-playing", data=False),
    dcc.Store(id="time-step-request"),
    html.Div(id="banner"),
    html.Div(id="status", style={"margin": "8px 16px", "color": "#444"}),
    html.Div(
        style={
            "display": "flex",
            "flexWrap": "wrap",
            "gap": "8px",
            "alignItems": "center",
            "margin": "8px 12px 6px",
        },
        children=[
            html.Div(
                style={"display": "flex", "flex": "1", "flexWrap": "wrap", "gap": "6px"},
                children=[
                    html.Button(
                        label,
                        id={"type": "control-tab", "index": key},
                        n_clicks=0,
                        type="button",
                        title="Show this control. Click the same button again to hide the row.",
                        style={
                            **_tab_style(key == _DEFAULT_CONTROL),
                            **({"display": "none"} if key == "streamlines" else {}),
                        },
                    )
                    for key, label in _CONTROL_TABS
                ],
            ),
            html.Button(
                "Save as default view",
                id="save-view",
                n_clicks=0,
                type="button",
                style=_save_style(False),
            ),
            html.Span(id="save-status", style={"marginLeft": "8px", "fontSize": "13px", "color": "#333"}),
        ],
    ),
    html.Div(
        id="control-row",
        style=_CONTROL_ROW_STYLE,
        children=[
            html.Div([
                html.Label("Slice direction", style=_LABEL),
                dcc.Dropdown(
                    id="direction",
                    options=[{"label": "X", "value": 0}, {"label": "Y", "value": 1}, {"label": "Z", "value": 2}],
                    value=2,
                    clearable=False,
                    style={"width": "220px"},
                ),
            ], id="panel-direction", style=_panel_style(False)),
            html.Div([
                html.Div([
                    html.Label("Offset", style=_LABEL),
                    html.Div(id="offset-caption", style={**_HINT, "marginTop": "0"}),
                ], style={"display": "flex", "justifyContent": "space-between", "gap": "12px", "alignItems": "baseline"}),
                dcc.Slider(
                    id="offset",
                    min=0,
                    max=1,
                    step=1,
                    value=0,
                    marks={0: "0", 1: "1"},
                    tooltip={"placement": "bottom", "always_visible": True},
                    updatemode="mouseup",
                ),
            ], id="panel-offset", style=_panel_style(_DEFAULT_CONTROL == "offset")),
            html.Div([
                html.Div(
                    style={"display": "flex", "flexWrap": "wrap", "gap": "12px", "alignItems": "flex-end", "width": "100%"},
                    children=[
                        html.Button("Play", id="time-play", n_clicks=0, disabled=True, style={"height": "36px"}),
                        html.Div([
                            html.Label("Speed", style=_LABEL),
                            dcc.Dropdown(
                                id="time-speed",
                                options=[{"label": str(2 ** i), "value": 2 ** i} for i in range(8)],
                                value=1,
                                clearable=False,
                                style={"width": "96px"},
                            ),
                        ]),
                        html.Div([
                            html.Label("Frame delay", style=_LABEL),
                            dcc.Dropdown(
                                id="time-delay",
                                options=[
                                    {"label": "0.0", "value": 0.0},
                                    {"label": "0.01", "value": 0.01},
                                    {"label": "0.1", "value": 0.1},
                                    {"label": "0.2", "value": 0.2},
                                    {"label": "0.5", "value": 0.5},
                                    {"label": "1", "value": 1},
                                    {"label": "2", "value": 2},
                                ],
                                value=0.01,
                                clearable=False,
                                style={"width": "110px"},
                            ),
                        ], title="Seconds to wait after each frame is drawn."),
                        html.Div([
                            html.Label("Time", style=_LABEL),
                            html.Div(id="time-readout", children="0", style={
                                "fontSize": "16px", "fontWeight": "600", "lineHeight": "36px", "minWidth": "64px",
                            }),
                        ]),
                    ],
                ),
                html.Label("Time", style={**_LABEL, "marginTop": "8px"}),
                dcc.Slider(
                    id="time",
                    min=0,
                    max=0,
                    step=1,
                    value=0,
                    marks={0: "0"},
                    tooltip={"placement": "bottom", "always_visible": False},
                    updatemode="mouseup",
                ),
            ], id="panel-time", style=_panel_style(False)),
            html.Div([
                html.Label("Slice quality", style=_LABEL),
                dcc.Slider(
                    id="quality",
                    min=-8,
                    max=0,
                    step=1,
                    value=-6,
                    marks={-8: "-8", -6: "-6", -3: "-3", 0: "0"},
                    tooltip={"placement": "top", "always_visible": True},
                ),
            ], id="panel-quality", style=_panel_style(False)),
            html.Div([
                html.Label("Palette", style=_LABEL),
                dcc.Dropdown(
                    id="palette",
                    options=[{"label": name, "value": name} for name in PALETTES],
                    value="Viridis",
                    clearable=False,
                    style={"width": "220px"},
                ),
            ], id="panel-palette", style=_panel_style(False)),
            html.Div([
                html.Div([
                    html.Label("Value range", style=_LABEL),
                    html.Div(
                        "Drag the handles, or brush a span on the plot.",
                        style=_HINT,
                    ),
                    dcc.RangeSlider(
                        id="window",
                        min=0,
                        max=1,
                        value=[0, 1],
                        step=0.01,
                        marks=None,
                        allowCross=False,
                        tooltip={"placement": "bottom", "always_visible": True},
                    ),
                ], style={"flex": "1 1 200px", "minWidth": "180px"}),
                dcc.Graph(
                    id="hist-graph",
                    figure=_empty_figure("Scalar range", height=156),
                    config={"displaylogo": False, "scrollZoom": False},
                    style={"flex": "1.2 1 280px", "minWidth": "240px", "height": "156px"},
                ),
            ], id="panel-window", style=_panel_style(False, row=True)),
            html.Div([
                html.Label("Depth axis", style=_LABEL),
                dcc.Dropdown(
                    id="depth-axis",
                    options=[{"label": "X", "value": 0}, {"label": "Y", "value": 1}, {"label": "Z", "value": 2}],
                    value=2,
                    clearable=False,
                    style={"width": "220px"},
                ),
            ], id="panel-depth-axis", style=_panel_style(False)),
            html.Div([
                html.Label("Volume detail", style=_LABEL),
                dcc.Slider(
                    id="volume-quality",
                    min=-8,
                    max=0,
                    step=1,
                    value=-4,
                    marks={-8: "coarse", -4: "-4", 0: "fine"},
                    tooltip={"placement": "top", "always_visible": True},
                    updatemode="mouseup",
                ),
            ], id="panel-volume-quality", style=_panel_style(False)),
            html.Div([
                html.Label("Streamlines", style=_LABEL),
                dcc.Checklist(
                    id="streamlines",
                    options=[{"label": " Draw from the line on the slice (or a center rake)", "value": "on"}],
                    value=[],
                    style={"marginTop": "4px"},
                ),
                html.Div(id="stream-note", style=_HINT),
            ], id="panel-streamlines", style=_panel_style(False)),
        ],
    ),
    html.Div(style={
        "display": "grid",
        "gridTemplateColumns": "1.15fr 1fr",
        "gap": "8px",
        "margin": "0 8px 12px",
        "alignItems": "start",
    }, children=[
        html.Div([
            dcc.Graph(
                id="slice-graph",
                figure=_empty_figure("Slice"),
                config={"displaylogo": False, "scrollZoom": True, "doubleClick": False},
            ),
            dcc.Graph(
                id="transect-graph",
                figure=_empty_figure("Depth transect"),
                config={"displaylogo": False, "scrollZoom": True, "doubleClick": False},
            ),
            html.Div(style={"display": "flex", "flexWrap": "wrap", "gap": "8px", "alignItems": "center", "margin": "0 8px 8px"}, children=[
                html.Button("Clear line", id="clear-line", n_clicks=0),
                html.Button("Reset zoom", id="reset-zoom", n_clicks=0),
                dcc.Checklist(
                    id="depth-zero-top",
                    options=[{"label": " Depth 0 at top", "value": "top"}],
                    value=["top"],
                    style={"margin": "0"},
                ),
            ]),
            html.Div(
                "Click the slice to add corners. Depth under the line is the plot directly below: start at the left, end at the right, offset 0 at the top when that box is checked.",
                style={"color": "#666", "fontSize": "12px", "margin": "0 8px 8px"},
            ),
        ]),
        html.Div([
            html.Div(id="volume-pane"),
        ]),
    ]),
])


# Local to the browser so a volume read cannot delay switching controls.
app.clientside_callback(
    _SWITCH_CONTROL,
    _control_outputs(),
    Input({"type": "control-tab", "index": ALL}, "n_clicks"),
    Input("has-velocity", "data"),
)


# Plotly flips the slice readout between the left and right of the cursor.
# Correct the label in the same turn Plotly writes it, so it never paints on the right.
app.clientside_callback(
    """
    function(_path) {
        if (window._veSliceHoverLeft) return window.dash_clientside.no_update;
        window._veSliceHoverLeft = true;
        var translate = /translate\\(\\s*(-?[\\d.eE+-]+)[ ,](-?[\\d.eE+-]+)\\s*\\)/;
        function place(node) {
            if (!node || node._vePlacing) return;
            var gd = node.closest ? node.closest(".js-plotly-plot") : null;
            if (!gd || !gd.closest || !gd.closest("#slice-graph")) return;
            if (!gd._hoverdata || !gd._hoverdata.length) return;
            var pt = gd._hoverdata[0];
            var xpx = null;
            try {
                var axis = pt.xaxis;
                if (axis && typeof axis.c2p === "function") {
                    xpx = axis.c2p(pt.x) + (axis._offset || 0);
                }
            } catch (err) {
                xpx = null;
            }
            if (xpx === null || !isFinite(xpx)) return;
            var box;
            try { box = node.getBBox(); } catch (err) { return; }
            if (!box.width) return;
            var tr = node.getAttribute("transform") || "";
            var match = translate.exec(tr);
            var y = match ? parseFloat(match[2]) : 0;
            var target = xpx - box.width - 14;
            if (match && Math.abs(parseFloat(match[1]) - target) < 0.5) return;
            node._vePlacing = true;
            node.setAttribute("transform", "translate(" + target + "," + y + ")");
            node._vePlacing = false;
        }
        var watcher = new MutationObserver(function(records) {
            for (var i = 0; i < records.length; i++) {
                var record = records[i];
                if (record.type === "attributes" && record.target && record.target.classList && record.target.classList.contains("hovertext")) {
                    place(record.target);
                } else if (record.addedNodes) {
                    for (var n = 0; n < record.addedNodes.length; n++) {
                        var added = record.addedNodes[n];
                        if (!added || !added.querySelectorAll) continue;
                        if (added.classList && added.classList.contains("hovertext")) place(added);
                        var nested = added.querySelectorAll(".hovertext");
                        for (var k = 0; k < nested.length; k++) place(nested[k]);
                    }
                }
            }
        });
        function watch(gd) {
            if (!gd) return;
            var layer = gd.querySelector(".hoverlayer");
            if (!layer || layer._veWatch) return;
            layer._veWatch = true;
            watcher.observe(layer, {
                subtree: true,
                childList: true,
                attributes: true,
                attributeFilter: ["transform"]
            });
        }
        function scan() {
            var root = document.getElementById("slice-graph");
            if (!root) return;
            watch(root.querySelector(".js-plotly-plot"));
        }
        scan();
        new MutationObserver(scan).observe(document.body, {childList: true, subtree: true});
        return window.dash_clientside.no_update;
    }
    """,
    Output("slice-hover-side", "data"),
    Input("url", "pathname"),
)


# Palette only recolors. Replacing the slice figure lets Plotly recompute the
# square-pixel axes, so the image slides under the line that was already drawn.
app.clientside_callback(
    """
    function(palette) {
        var scale = palette || "Viridis";
        function paint(id) {
            var root = document.getElementById(id);
            if (!root || !window.Plotly) return;
            var gd = root.querySelector(".js-plotly-plot");
            if (!gd || !gd.data) return;
            for (var i = 0; i < gd.data.length; i++) {
                if (gd.data[i] && gd.data[i].type === "heatmap") {
                    window.Plotly.restyle(gd, {colorscale: scale}, [i]);
                }
            }
        }
        paint("slice-graph");
        paint("transect-graph");
        return window.dash_clientside.no_update;
    }
    """,
    Output("palette-paint", "data"),
    Input("palette", "value"),
    prevent_initial_call=True,
)


# The opacity editor's startup path is a narrow bump, shadow, and edge lighting
# on the rainbow map. That draws a shell. The filled volume uses the slice
# palette across the value window, with shadow and edge lighting off.
app.clientside_callback(
    """
    function(palette, windowValue, meta) {
        var datasetId = meta && meta.uuid;
        if (datasetId && window._veTfForUuid !== datasetId) {
            window._veTfForUuid = datasetId;
            var savedTf = meta.saved_volume_tf;
            if (savedTf && savedTf.gaussians && savedTf.gaussians.length) {
                window._veTfState = savedTf;
                window._veTfCustom = true;
                window._veUserPreset = !!savedTf.user_preset;
            } else {
                window._veTfState = null;
                window._veTfCustom = false;
                window._veUserPreset = false;
            }
        }
        var presets = %s;
        window._veTfPreset = presets[palette] || presets.Viridis || "Viridis (matplotlib)";
        var pair = windowValue || [0, 1];
        window._veTfRange = [Number(pair[0]), Number(pair[1])];
        function widgetOn(state) {
            if (!state || typeof state !== "object") return null;
            if (typeof state.getActor === "function") return state;
            var keys = Object.keys(state);
            for (var i = 0; i < keys.length; i++) {
                var value = state[keys[i]];
                if (value && typeof value.getActor === "function") return value;
                if (value && value.current && typeof value.current.getActor === "function") return value.current;
            }
            return null;
        }
        function controllerFrom(node) {
            var el = node;
            while (el) {
                var names = Object.keys(el);
                for (var i = 0; i < names.length; i++) {
                    var name = names[i];
                    if (name.indexOf("__reactFiber") !== 0 && name.indexOf("__reactInternalInstance") !== 0) continue;
                    var fiber = el[name];
                    var guard = 0;
                    while (fiber && guard < 80) {
                        var found = widgetOn(fiber.stateNode);
                        if (found) return found;
                        var hook = fiber.memoizedState;
                        var hguard = 0;
                        while (hook && hguard < 30) {
                            found = widgetOn(hook.memoizedState);
                            if (found) return found;
                            hook = hook.next;
                            hguard += 1;
                        }
                        fiber = fiber.return;
                        guard += 1;
                    }
                }
                el = el.parentElement;
            }
            return null;
        }
        function render(widget) {
            var rw = widget.getRenderWindow && widget.getRenderWindow();
            if (rw && rw.render) rw.render();
        }
        function mapColors(widget) {
            var actor = widget.getActor && widget.getActor();
            if (!actor || !actor.getProperty) return;
            var lut = actor.getProperty().getRGBTransferFunction(0);
            if (!lut || !lut.setMappingRange) return;
            var range = window._veTfRange;
            lut.setMappingRange(range[0], range[1]);
            if (lut.updateRange) lut.updateRange();
            render(widget);
        }
        function fillVolume(widget) {
            var actor = widget.getActor && widget.getActor();
            if (!actor || !actor.getProperty) return;
            var property = actor.getProperty();
            if (property.setShade) property.setShade(false);
            if (property.setUseGradientOpacity) property.setUseGradientOpacity(0, false);
            var mapper = actor.getMapper && actor.getMapper();
            if (mapper) {
                if (mapper.setAutoAdjustSampleDistances) mapper.setAutoAdjustSampleDistances(true);
                if (mapper.setSampleDistance) mapper.setSampleDistance(1.0);
            }
            var curve = widget.getWidget && widget.getWidget();
            var saved = window._veTfCustom && window._veTfState && window._veTfState.gaussians;
            var gaussians = (saved && saved.length)
                ? saved
                : [{position: 0.62, height: 1.0, width: 1.8, xBias: 0.0, yBias: 0.0}];
            if (curve && curve.setGaussians) curve.setGaussians(gaussians);
            render(widget);
        }
        function paintRepresentation() {
            var root = document.getElementById("volume-pane");
            if (!root || !window.dash_clientside || !window.dash_clientside.set_props) return;
            var sel = root.querySelector(".js-color-preset");
            if (window._veUserPreset && sel) sel._veUserPreset = true;
            if (sel && sel._veUserPreset) return;
            var rep = root.querySelector("[id^='volume-rep-']");
            if (!rep) return;
            // The editor overwrites the colormap during mount. Setting the same
            // preset again is ignored, so step away and back, which is the
            // update a palette change already performs.
            window.dash_clientside.set_props(rep.id, {colorMapPreset: "Grayscale"});
            setTimeout(function() {
                var live = root.querySelector(".js-color-preset");
                if (live && live._veUserPreset) return;
                window.dash_clientside.set_props(rep.id, {
                    colorMapPreset: window._veTfPreset,
                    colorDataRange: [window._veTfRange[0], window._veTfRange[1]]
                });
                if (live && live.value !== window._veTfPreset) live.value = window._veTfPreset;
            }, 60);
        }
        function apply() {
            var root = document.getElementById("volume-pane");
            if (!root) return;
            var sel = root.querySelector(".js-color-preset");
            if (!sel) return;
            if (window._veUserPreset) sel._veUserPreset = true;
            if (!sel._veTfHook) {
                sel._veTfHook = true;
                sel.addEventListener("change", function() {
                    if (sel._veTfForcing) {
                        var current = controllerFrom(sel);
                        if (current) mapColors(current);
                        return;
                    }
                    sel._veUserPreset = true;
                    window._veUserPreset = true;
                    rememberTf();
                });
            }
            if (!sel._veUserPreset && sel.value !== window._veTfPreset) {
                var options = sel.options || [];
                var found = false;
                for (var i = 0; i < options.length; i++) {
                    if (options[i].value === window._veTfPreset || options[i].text === window._veTfPreset) {
                        found = true;
                        break;
                    }
                }
                if (!found) {
                    var opt = document.createElement("option");
                    opt.value = window._veTfPreset;
                    opt.text = window._veTfPreset;
                    sel.appendChild(opt);
                }
                sel._veTfForcing = true;
                sel.value = window._veTfPreset;
                try { sel.dispatchEvent(new Event("change")); } catch (err) {}
                sel._veTfForcing = false;
            }
            var widget = controllerFrom(sel);
            if (widget) mapColors(widget);
            restoreTf();
        }
        function copyGaussians(list) {
            if (!list || !list.length) return null;
            var out = [];
            for (var i = 0; i < list.length; i++) {
                var g = list[i] || {};
                out.push({
                    position: Number(g.position),
                    height: Number(g.height),
                    width: Number(g.width),
                    xBias: Number(g.xBias || 0),
                    yBias: Number(g.yBias || 0)
                });
            }
            return out;
        }
        function orientOf(scope) {
            var el = scope && scope.querySelector ? scope.querySelector("#volume-orient") : null;
            if (!el && scope && scope.id === "volume-orient") el = scope;
            if (!el) el = document.getElementById("volume-orient");
            return el ? (el.textContent || "") : "";
        }
        function viewNode(scope) {
            if (scope && scope.querySelector) {
                var found = scope.querySelector("[id^='volume-view-']");
                if (found) return found;
            }
            if (scope && scope.id && scope.id.indexOf("volume-view-") === 0) return scope;
            return document.querySelector("#volume-pane [id^='volume-view-']");
        }
        function renderWindowFrom(node) {
            function apiOn(state) {
                if (!state || typeof state !== "object") return null;
                if (state.genericRenderWindow && state.genericRenderWindow.getRenderer) return state.genericRenderWindow;
                if (state.getRenderer && state.getRenderWindow) return state;
                var keys;
                try { keys = Object.keys(state); } catch (err) { return null; }
                for (var i = 0; i < keys.length; i++) {
                    var value = state[keys[i]];
                    if (value && value.getRenderer && value.getRenderWindow) return value;
                    if (value && value.current && value.current.getRenderer && value.current.getRenderWindow) return value.current;
                }
                return null;
            }
            var el = node;
            while (el) {
                var names = Object.keys(el);
                for (var n = 0; n < names.length; n++) {
                    var name = names[n];
                    if (name.indexOf("__reactFiber") !== 0 && name.indexOf("__reactInternalInstance") !== 0) continue;
                    var fiber = el[name];
                    var guard = 0;
                    while (fiber && guard < 80) {
                        var found = apiOn(fiber.stateNode);
                        if (found) return found;
                        var hook = fiber.memoizedState;
                        var hguard = 0;
                        while (hook && hguard < 30) {
                            found = apiOn(hook.memoizedState);
                            if (found) return found;
                            if (hook.memoizedState && hook.memoizedState.current) {
                                found = apiOn(hook.memoizedState.current);
                                if (found) return found;
                            }
                            hook = hook.next;
                            hguard += 1;
                        }
                        fiber = fiber.return;
                        guard += 1;
                    }
                }
                el = el.parentElement;
            }
            return null;
        }
        function isDefaultPose(cam) {
            var p = cam.getPosition();
            return Math.abs(p[0] - 1.5) < 0.05 && Math.abs(p[1] + 1.7) < 0.05 && Math.abs(p[2] - 1.2) < 0.05;
        }
        function rememberCamera(scope) {
            var view = viewNode(scope);
            if (!view) return;
            var grw = renderWindowFrom(view);
            if (!grw || !grw.getRenderer) return;
            var cam = grw.getRenderer().getActiveCamera();
            if (!cam || isDefaultPose(cam)) return;
            var p = cam.getPosition();
            var f = cam.getFocalPoint();
            var u = cam.getViewUp();
            var dx = p[0] - f[0], dy = p[1] - f[1], dz = p[2] - f[2];
            var dist = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
            window._veCamera = {
                dir: [dx / dist, dy / dist, dz / dist],
                up: [u[0], u[1], u[2]],
                viewAngle: cam.getViewAngle(),
                orient: orientOf(scope)
            };
            window._veCameraSaved = true;
        }
        function restoreCamera(force) {
            if (window._veCameraHold || !window._veCameraSaved || !window._veCamera) return;
            var orient = orientOf(null);
            if (window._veCamera.orient && orient && window._veCamera.orient !== orient) {
                window._veCameraSaved = false;
                window._veCamera = null;
                return;
            }
            var view = viewNode(null);
            if (!view) return;
            var grw = renderWindowFrom(view);
            if (!grw || !grw.getRenderer) return;
            var renderer = grw.getRenderer();
            var cam = renderer.getActiveCamera();
            if (!cam) return;
            if (isDefaultPose(cam) && !force) return;
            var f = cam.getFocalPoint();
            var p = cam.getPosition();
            var fit = Math.sqrt(
                (p[0] - f[0]) * (p[0] - f[0]) +
                (p[1] - f[1]) * (p[1] - f[1]) +
                (p[2] - f[2]) * (p[2] - f[2])
            );
            if (!(fit > 0.5) && !force) return;
            if (!(fit > 0)) return;
            var d = window._veCamera.dir;
            cam.setPosition(f[0] + d[0] * fit, f[1] + d[1] * fit, f[2] + d[2] * fit);
            var up = window._veCamera.up;
            cam.setViewUp(up[0], up[1], up[2]);
            if (window._veCamera.viewAngle) cam.setViewAngle(window._veCamera.viewAngle);
            if (renderer.resetCameraClippingRange) renderer.resetCameraClippingRange();
            var rw = grw.getRenderWindow && grw.getRenderWindow();
            if (rw && rw.render) rw.render();
        }
        function rememberTf(scope) {
            var root = scope && scope.querySelector ? scope : document.getElementById("volume-pane");
            if (!root) return;
            var sel = root.querySelector(".js-color-preset");
            if (!sel) return;
            var widget = controllerFrom(sel);
            var curve = widget && widget.getWidget && widget.getWidget();
            var gaussians = curve && curve.getGaussians ? copyGaussians(curve.getGaussians()) : null;
            var previous = window._veTfState || {};
            var shadow = root.querySelector(".js-shadow");
            var edge = root.querySelector(".js-edge");
            window._veTfState = {
                gaussians: gaussians || previous.gaussians || null,
                shadow: shadow ? String(shadow.value) : (previous.shadow || "0"),
                edge: edge ? String(edge.value) : (previous.edge || "0"),
                preset: sel.value || previous.preset || "",
                user_preset: !!window._veUserPreset
            };
            if (window.dash_clientside && window.dash_clientside.set_props && window._veTfState.gaussians) {
                window.dash_clientside.set_props("volume-tf-edit", {data: window._veTfState});
            }
        }
        function isTfTarget(target) {
            if (!target || !target.closest) return false;
            if (target.closest(".js-color-preset, .js-shadow, .js-edge")) return true;
            var preset = document.querySelector("#volume-pane .js-color-preset");
            var host = preset && preset.parentElement;
            return !!(host && host.contains(target));
        }
        function volumeTarget(target) {
            var pane = document.getElementById("volume-pane");
            if (!pane || !target || !pane.contains(target)) return "";
            if (isTfTarget(target)) return "tf";
            if (target.closest && target.closest("[id^='volume-view-']")) return "camera";
            return "";
        }
        function restoreTf() {
            if (window._veTfHold) return;
            var root = document.getElementById("volume-pane");
            if (!root) return;
            var sel = root.querySelector(".js-color-preset");
            var rep = root.querySelector("[id^='volume-rep-']");
            if (!sel || !rep) return;
            if (window._veUserPreset) sel._veUserPreset = true;
            var widget = controllerFrom(sel);
            if (!widget) return;
            var stamp = rep.id + ":" + (window._veTfCustom ? "custom" : "default");
            if (sel._veTfStamp === stamp) return;
            sel._veTfStamp = stamp;
            var saved = window._veTfState;
            var useCurve = !!(window._veTfCustom && saved);
            if ((window._veUserPreset || useCurve) && saved && saved.preset && sel.value !== saved.preset) {
                var options = sel.options || [];
                var found = false;
                for (var i = 0; i < options.length; i++) {
                    if (options[i].value === saved.preset || options[i].text === saved.preset) {
                        found = true;
                        break;
                    }
                }
                if (!found) {
                    var opt = document.createElement("option");
                    opt.value = saved.preset;
                    opt.text = saved.preset;
                    sel.appendChild(opt);
                }
                sel._veTfForcing = true;
                sel.value = saved.preset;
                try { sel.dispatchEvent(new Event("change")); } catch (err) {}
                sel._veTfForcing = false;
            }
            var shadowValue = useCurve && saved.shadow != null ? String(saved.shadow) : "0";
            var edgeValue = useCurve && saved.edge != null ? String(saved.edge) : "0";
            window._veTfForcing = true;
            var shadow = root.querySelector(".js-shadow");
            if (shadow && shadow.value !== shadowValue) {
                shadow.value = shadowValue;
                try { shadow.dispatchEvent(new Event("change")); } catch (err) {}
            }
            var edge = root.querySelector(".js-edge");
            if (edge && String(edge.value) !== edgeValue) {
                edge.value = edgeValue;
                try { edge.dispatchEvent(new Event("input")); } catch (err) {}
            }
            window._veTfForcing = false;
            fillVolume(widget);
            mapColors(widget);
        }
        function scheduleRestore() {
            var view = viewNode(null);
            if (!view) return;
            if (window._veRestoreKey === view.id) return;
            window._veRestoreKey = view.id;
            [80, 250, 700, 1500].forEach(function(delay) {
                setTimeout(function() {
                    var live = document.querySelector("#volume-pane .js-color-preset");
                    if (live) delete live._veTfStamp;
                    if (!(live && (live._veUserPreset || window._veUserPreset))) {
                        if (!(live && live.value === window._veTfPreset && delay !== 80)) paintRepresentation();
                    }
                    apply();
                    restoreCamera(delay >= 700);
                }, delay);
            });
        }
        function kick() {
            apply();
            scheduleRestore();
        }
        kick();
        if (!window._veViewWatch) {
            window._veViewWatch = true;
            new MutationObserver(function(records) {
                for (var r = 0; r < records.length; r++) {
                    var nodes = records[r].removedNodes;
                    for (var i = 0; i < nodes.length; i++) {
                        var node = nodes[i];
                        if (!node || !node.querySelector) continue;
                        if (node.querySelector("[id^='volume-view-']") || (node.id && node.id.indexOf("volume-view-") === 0)) {
                            rememberCamera(node);
                            if (window._veTfCustom || window._veUserPreset) rememberTf(node);
                        }
                    }
                }
                apply();
                scheduleRestore();
            }).observe(document.body, {childList: true, subtree: true});
            document.addEventListener("pointerdown", function(ev) {
                var kind = volumeTarget(ev.target);
                if (kind === "tf") window._veTfHold = true;
                if (kind === "camera") window._veCameraHold = true;
            }, true);
            document.addEventListener("pointerup", function(ev) {
                var kind = volumeTarget(ev.target);
                window._veTfHold = false;
                window._veCameraHold = false;
                if (kind === "tf") {
                    window._veTfCustom = true;
                    rememberTf();
                }
                if (kind === "camera") rememberCamera();
            }, true);
            document.addEventListener("wheel", function(ev) {
                if (volumeTarget(ev.target) !== "camera") return;
                var view = viewNode(null);
                var viewId = view ? view.id : "";
                window._veCameraHold = true;
                clearTimeout(window._veWheelTimer);
                window._veWheelTimer = setTimeout(function() {
                    window._veCameraHold = false;
                    var live = viewNode(null);
                    if (!live || live.id !== viewId) return;
                    rememberCamera();
                }, 200);
            }, true);
            document.addEventListener("change", function(ev) {
                var target = ev.target;
                if (!target || !target.classList) return;
                var tracked = target.classList.contains("js-shadow") || target.classList.contains("js-edge");
                if (!tracked || window._veTfForcing) return;
                if (!document.getElementById("volume-pane") || !document.getElementById("volume-pane").contains(target)) return;
                window._veTfCustom = true;
                rememberTf();
            }, true);
        }
        return window.dash_clientside.no_update;
    }
    """ % json.dumps({name: spec["vtk"] for name, spec in PALETTES.items()}),
    Output("volume-tf", "data"),
    Input("palette", "value"),
    Input("window", "value"),
    Input("meta", "data"),
)


# Square pixels on the slice and the depth plot, both as wide as the column.
# The figure grows or shrinks in height so the axis box is not letterboxed.
app.clientside_callback(
    """
    function(_path) {
        if (window._veSquarePixels) return window.dash_clientside.no_update;
        window._veSquarePixels = true;
        function fit(id) {
            var root = document.getElementById(id);
            if (!root || !window.Plotly) return;
            var gd = root.querySelector(".js-plotly-plot");
            if (!gd || !gd._fullLayout || gd._veFitting) return;
            if (!gd.data || !gd.data.length || gd.data[0].type !== "heatmap") return;
            var full = gd._fullLayout;
            var x = full.xaxis;
            var y = full.yaxis;
            if (!x || !y || !x.range || !y.range) return;
            var xSpan = Math.abs(x.range[1] - x.range[0]);
            var ySpan = Math.abs(y.range[1] - y.range[0]);
            if (!(xSpan > 0) || !(ySpan > 0)) return;
            var margin = full.margin || {};
            var cbar = gd.querySelector(".colorbar");
            var cbarW = cbar ? cbar.getBoundingClientRect().width + 12 : 96;
            var avail = gd.offsetWidth - (margin.l || 0) - (margin.r || 0) - cbarW;
            if (avail < 80) return;
            var height = Math.round(avail * (ySpan / xSpan) + (margin.t || 0) + (margin.b || 0));
            height = Math.max(200, Math.min(900, height));
            if (Math.abs(height - (full.height || 0)) < 12) return;
            gd._veFitting = true;
            window.Plotly.relayout(gd, {height: height}).then(function() {
                gd._veFitting = false;
            }, function() {
                gd._veFitting = false;
            });
        }
        function publishView(id, gd, ev) {
            if (!ev || !window.dash_clientside || !window.dash_clientside.set_props) return;
            var target = id === "slice-graph" ? "slice-view-event" : "depth-view-event";
            if (ev["xaxis.autorange"] || ev["yaxis.autorange"]) {
                window.dash_clientside.set_props(target, {data: {x: "full", y: "full", t: Date.now()}});
                return;
            }
            var mentionsX = ev["xaxis.range"] || ev["xaxis.range[0]"] != null;
            var mentionsY = ev["yaxis.range"] || ev["yaxis.range[0]"] != null;
            if (!mentionsX && !mentionsY) return;
            var layout = gd._fullLayout || {};
            var x = layout.xaxis && layout.xaxis.range;
            var y = layout.yaxis && layout.yaxis.range;
            if (!x || x.length < 2 || !y || y.length < 2) return;
            window.dash_clientside.set_props(target, {data: {x: [x[0], x[1]], y: [y[0], y[1]], t: Date.now()}});
        }
        function attach(id) {
            var root = document.getElementById(id);
            if (!root) return;
            var gd = root.querySelector(".js-plotly-plot");
            if (!gd || gd._veSquare) return;
            gd._veSquare = true;
            if (typeof gd.on === "function") {
                gd.on("plotly_afterplot", function() { fit(id); });
                gd.on("plotly_relayout", function(ev) { publishView(id, gd, ev); });
            }
            fit(id);
        }
        function scan() {
            attach("slice-graph");
            attach("transect-graph");
        }
        scan();
        new MutationObserver(scan).observe(document.body, {childList: true, subtree: true});
        return window.dash_clientside.no_update;
    }
    """,
    Output("square-fit", "data"),
    Input("url", "pathname"),
)


# After a played frame is on screen, wait the frame delay, then ask for the next timestep.
app.clientside_callback(
    """
    function(playing, delay) {
        window._vePlaying = !!playing;
        var ms = Math.round(Number(delay) * 1000);
        window._veDelayMs = (isFinite(ms) && ms > 0) ? ms : 1;
        function schedule() {
            clearTimeout(window._vePlayTimer);
            if (!window._vePlaying) return;
            window._vePlayTimer = setTimeout(function() {
                if (!window._vePlaying || !window.dash_clientside || !window.dash_clientside.set_props) return;
                window.dash_clientside.set_props("time-step-request", {data: Date.now()});
            }, window._veDelayMs);
        }
        window._veScheduleFrame = schedule;
        if (!window._vePlayWatch) {
            window._vePlayWatch = true;
            function hook() {
                var root = document.getElementById("slice-graph");
                if (!root) return;
                var gd = root.querySelector(".js-plotly-plot");
                if (!gd || gd._vePlayWatch || typeof gd.on !== "function") return;
                gd._vePlayWatch = true;
                gd.on("plotly_afterplot", function() {
                    if (window._vePlaying && window._veScheduleFrame) window._veScheduleFrame();
                });
            }
            hook();
            new MutationObserver(hook).observe(document.body, {childList: true, subtree: true});
        }
        if (!window._vePlaying) {
            clearTimeout(window._vePlayTimer);
            window._vePlayKick = false;
            return window.dash_clientside.no_update;
        }
        if (!window._vePlayKick) {
            window._vePlayKick = true;
            schedule();
        }
        return window.dash_clientside.no_update;
    }
    """,
    Output("time-step-request", "data"),
    Input("time-playing", "data"),
    Input("time-delay", "value"),
)


@server.route("/health")
@server.route("/VolumeExplorer/health")
def health():
    return "ok"

@server.route("/")
def root():
    return "ok"


@server.route("/VolumeExplorer/check-auth")
def check_auth():
    return jsonify({"authorized": True})


@app.callback(
    Output("meta", "data"),
    Output("banner", "children"),
    Output("status", "children"),
    Output("direction", "value"),
    Output("time", "min"),
    Output("time", "max"),
    Output("time", "value"),
    Output("time", "marks"),
    Output("time", "disabled"),
    Output("palette", "value"),
    Output("window", "min"),
    Output("window", "max"),
    Output("window", "step"),
    Output("window", "value"),
    Output("save-view", "style"),
    Output("stream-note", "children"),
    Output("has-velocity", "data"),
    Output("depth-zero-top", "value"),
    Input("url", "search"),
)
def load_dataset(search):
    try:
        uuid, name, prefs, prefs_uuid = _open_dataset(search)
    except Exception as ex:
        print(f"[VolumeExplorer] load failed: {ex}")
        traceback.print_exc()
        banner = _banner("")
        return (
            None, banner, str(ex),
            2,
            0, 0, 0, {0: "0"}, True,
            "Viridis",
            0, 1, 0.01, [0, 1],
            _save_style(False),
            "",
            False,
            ["top"],
        )
    direction = int(prefs.get("direction", 2)) if int(prefs.get("direction", 2) or 2) in (0, 1, 2) else 2
    if len(CACHE.logic_shape) < 3:
        direction = 0
    full_len = layer_count(CACHE.logic_shape, direction)
    offset = clamp_layer(prefs.get("offset", (full_len - 1) / 2), full_len)
    timesteps = CACHE.timesteps
    timestep = int(prefs["timestep"]) if prefs.get("timestep") in timesteps else timesteps[0]
    family = palette_family(prefs.get("palette") or "Viridis")
    try:
        sample, _vectors = _get_volume(timestep, -6) if len(CACHE.logic_shape) >= 3 else (None, None)
        if sample is None:
            sample = np.squeeze(np.asarray(CACHE.db.read(time=timestep, quality=-6)))
        data_min, data_max = finite_minmax(sample)
    except Exception as ex:
        print(f"[VolumeExplorer] sample failed: {ex}")
        data_min, data_max = 0.0, 1.0
    vmin, vmax = initial_window(prefs, data_min, data_max)
    slider_min = min(data_min, vmin)
    slider_max = max(data_max, vmax)
    if slider_min == slider_max:
        slider_max = slider_min + 1.0
    step = max((slider_max - slider_min) / 200.0, 1e-6)
    can_save = False
    if COLLECTION is not None:
        try:
            document = find_dataset_document(
                COLLECTION, prefs_uuid, {"user": 1, "user_email": 1, "owner": 1, "user_id": 1},
            )
            can_save = user_owns_dataset(document, current_user_email())
        except Exception as ex:
            print(f"[VolumeExplorer] owner check failed: {ex}")
    has_velocity = bool(CACHE.velocity) and len(CACHE.logic_shape) >= 3
    velocity_note = ""
    if not has_velocity:
        velocity_note = "Streamlines need a velocity field (a vector field, or u, v, and w). This dataset is scalar only."
    meta = {
        "uuid": uuid,
        "prefs_uuid": prefs_uuid,
        "name": name,
        "logic_shape": list(CACHE.logic_shape),
        "saved_offset": offset,
        "saved_direction": direction,
        "saved_slice_box": prefs.get("slice_box"),
        "saved_depth_box": prefs.get("depth_box"),
        "saved_depth_axis": prefs.get("depth_axis", direction),
        "saved_polyline": prefs.get("polyline"),
        "saved_volume_tf": _saved_volume_tf(prefs.get("transfer_function")),
        "scalar_field": CACHE.scalar_field,
        "has_velocity": has_velocity,
        "can_save": can_save,
        "timesteps": [int(step) for step in timesteps],
    }
    return (
        meta,
        _banner(name),
        "Click to add corners of a line. The depth plot is the curtain under that path.",
        direction,
        timesteps[0],
        timesteps[-1],
        timestep,
        _time_marks(timesteps[0], timesteps[-1]),
        len(timesteps) < 2,
        family,
        slider_min,
        slider_max,
        step,
        [vmin, vmax],
        _save_style(can_save),
        velocity_note,
        has_velocity,
        ["top"] if prefs.get("depth_zero_top", True) else [],
    )
    if prefs.get("slice_box") or prefs.get("depth_box"):
        print(
            f"[VolumeExplorer] restored view box slice={prefs.get('slice_box')} "
            f"depth={prefs.get('depth_box')}"
        )


app.clientside_callback(
    """
    function(value) {
        var text = (value == null || value === "") ? "0" : String(value);
        if (!window._veTimeReadout) {
            window._veTimeReadout = true;
            function bind() {
                var slider = document.getElementById("time");
                if (!slider || slider._veTimeReadout) return;
                slider._veTimeReadout = true;
                new MutationObserver(function() {
                    var handle = slider.querySelector(".rc-slider-handle");
                    var shown = handle && handle.getAttribute("aria-valuenow");
                    var node = document.getElementById("time-readout");
                    if (node && shown != null) node.textContent = shown;
                }).observe(slider, {attributes: true, subtree: true, attributeFilter: ["aria-valuenow"]});
            }
            bind();
            new MutationObserver(bind).observe(document.body, {childList: true, subtree: true});
        }
        return text;
    }
    """,
    Output("time-readout", "children"),
    Input("time", "value"),
)


@app.callback(
    Output("time-play", "disabled"),
    Input("meta", "data"),
)
def enable_time_play(meta):
    steps = (meta or {}).get("timesteps") or []
    return len(steps) < 2


@app.callback(
    Output("time-playing", "data"),
    Output("time-play", "children"),
    Input("time-play", "n_clicks"),
    State("time-playing", "data"),
    State("time-play", "disabled"),
    prevent_initial_call=True,
)
def toggle_time_play(_clicks, playing, play_disabled):
    if play_disabled:
        return False, "Play"
    playing = not bool(playing)
    return playing, ("Pause" if playing else "Play")


@app.callback(
    Output("time", "value", allow_duplicate=True),
    Input("time-step-request", "data"),
    State("time", "value"),
    State("time-speed", "value"),
    State("meta", "data"),
    State("time-playing", "data"),
    prevent_initial_call=True,
)
def step_time(_request, current, speed, meta, playing):
    if not playing:
        return no_update
    nxt = _next_timestep(current, speed, (meta or {}).get("timesteps"))
    if nxt is None or nxt == current:
        return no_update
    return nxt


@app.callback(
    Output("offset", "min"),
    Output("offset", "max"),
    Output("offset", "value"),
    Output("offset", "marks"),
    Output("offset-caption", "children"),
    Input("meta", "data"),
    Input("direction", "value"),
    State("offset", "value"),
)
def sync_offset(meta, direction, current):
    """Offset is the layer index on the chosen axis: 0 .. slices-1."""
    direction = int(direction) if int(direction or 0) in (0, 1, 2) else 2
    shape = (meta or {}).get("logic_shape") or []
    length = layer_count(shape, direction)
    last = length - 1
    if ctx.triggered_id == "meta":
        raw = (meta or {}).get("saved_offset", last // 2)
    else:
        raw = last // 2 if current is None else current
    value = clamp_layer(raw, length)
    axis = AXIS_NAMES[direction]
    caption = f"{axis} layer {value} of 0–{last} · {PLANE_NAMES[direction]} plane"
    marks = {0: "0", last: str(last)} if last else {0: "0"}
    return 0, last, value, marks, caption


def _window_from_selection(selected, lower, upper):
    """Local copy so the dashboard starts if the shared library is one commit behind."""
    if not isinstance(selected, dict):
        return None
    span = (selected.get("range") or {}).get("x")
    if not span or len(span) < 2:
        xs = []
        for point in selected.get("points") or []:
            if isinstance(point, dict) and point.get("x") is not None:
                try:
                    xs.append(float(point["x"]))
                except (TypeError, ValueError):
                    continue
        if not xs:
            return None
        span = [min(xs), max(xs)]
    try:
        lo = float(min(float(span[0]), float(span[1])))
        hi = float(max(float(span[0]), float(span[1])))
    except (TypeError, ValueError):
        return None
    if lower is not None:
        lo = max(lo, float(lower))
    if upper is not None:
        hi = min(hi, float(upper))
    if hi <= lo:
        return None
    return [lo, hi]


@app.callback(
    Output("window", "value", allow_duplicate=True),
    Input("hist-graph", "selectedData"),
    State("window", "min"),
    State("window", "max"),
    prevent_initial_call=True,
)
def window_from_histogram(selected, lower, upper):
    span = _window_from_selection(selected, lower, upper)
    if span is None:
        return no_update
    return span


def _transfer_prefs(palette, vmin, vmax, volume_tf):
    """Slice palette and value window, plus the editor curve when the user changed it."""
    transfer = {"palette": palette, "window": [float(vmin), float(vmax)]}
    if not isinstance(volume_tf, dict) or not volume_tf.get("gaussians"):
        return transfer
    transfer["gaussians"] = list(volume_tf.get("gaussians"))
    transfer["shadow"] = str(volume_tf.get("shadow", "0"))
    transfer["edge"] = str(volume_tf.get("edge", "0"))
    if volume_tf.get("preset"):
        transfer["preset"] = str(volume_tf.get("preset"))[:80]
    transfer["user_preset"] = bool(volume_tf.get("user_preset"))
    return transfer


def _saved_volume_tf(transfer):
    """The editor curve, when a save captured one. The default fill has no gaussians."""
    if not isinstance(transfer, dict) or not transfer.get("gaussians"):
        return None
    return {
        "gaussians": transfer.get("gaussians"),
        "shadow": str(transfer.get("shadow", "0")),
        "edge": str(transfer.get("edge", "0")),
        "preset": transfer.get("preset") or "",
        "user_preset": bool(transfer.get("user_preset")),
    }


def _polyline_fractions(points):
    """Line corners as fractions of the slice on screen."""
    vertices = _line_vertices(points)
    display = (CACHE.plane or {}).get("display")
    if len(vertices) < 2 or display is None:
        return None
    row_span = max(int(display.shape[0]) - 1, 1)
    col_span = max(int(display.shape[1]) - 1, 1)
    saved = []
    for pt in vertices[:64]:
        saved.append({
            "row": min(max(float(pt["row"]) / row_span, 0.0), 1.0),
            "col": min(max(float(pt["col"]) / col_span, 0.0), 1.0),
        })
    return saved


def _polyline_pixels(fractions, display):
    row_span = max(int(display.shape[0]) - 1, 1)
    col_span = max(int(display.shape[1]) - 1, 1)
    return {"points": [
        {"row": float(pt["row"]) * row_span, "col": float(pt["col"]) * col_span}
        for pt in fractions
        if isinstance(pt, dict) and "row" in pt and "col" in pt
    ]}


def _line_vertices(points):
    if not isinstance(points, dict):
        return []
    vertices = list(points.get("points") or [])
    if len(vertices) < 2 and points.get("p0") and points.get("p1"):
        vertices = [points["p0"], points["p1"]]
    return [pt for pt in vertices if isinstance(pt, dict) and "row" in pt and "col" in pt]


@app.callback(
    Output("transect-points", "data", allow_duplicate=True),
    Input("slice-graph", "figure"),
    State("meta", "data"),
    State("transect-points", "data"),
    prevent_initial_call=True,
)
def restore_polyline(_figure, meta, current):
    """The first real slice places the saved line. A cleared line stays cleared."""
    if isinstance(current, dict) or not meta:
        return no_update
    saved = meta.get("saved_polyline")
    display = (CACHE.plane or {}).get("display")
    if not saved or display is None:
        return no_update
    points = _polyline_pixels(saved, display)
    if len(points["points"]) < 2:
        return no_update
    print(f"[VolumeExplorer] restored polyline corners={len(points['points'])}")
    return points


@app.callback(
    Output("transect-points", "data", allow_duplicate=True),
    Input("slice-graph", "clickData"),
    Input("clear-line", "n_clicks"),
    State("transect-points", "data"),
    prevent_initial_call=True,
)
def collect_transect(click, _clear_clicks, current):
    if ctx.triggered_id == "clear-line":
        return {"points": []}
    if not click or not click.get("points"):
        return current or {"points": []}
    point = click["points"][0]
    if "x" not in point or "y" not in point:
        return current or {"points": []}
    stored = {"row": float(point["y"]), "col": float(point["x"])}
    vertices = _line_vertices(current)
    if vertices:
        last = vertices[-1]
        if abs(last["row"] - stored["row"]) < 0.5 and abs(last["col"] - stored["col"]) < 0.5:
            return {"points": vertices}
    vertices.append(stored)
    return {"points": vertices}


@app.callback(
    Output("slice-graph", "figure", allow_duplicate=True),
    Output("transect-graph", "figure", allow_duplicate=True),
    Output("hist-graph", "figure", allow_duplicate=True),
    Output("volume-pane", "children", allow_duplicate=True),
    Input("meta", "data"),
    Input("direction", "value"),
    Input("offset", "value"),
    Input("time", "value"),
    Input("quality", "value"),
    State("palette", "value"),
    State("window", "value"),
    State("transect-points", "data"),
    Input("streamlines", "value"),
    Input("depth-axis", "value"),
    Input("depth-zero-top", "value"),
    Input("slice-revision", "data"),
    State("slice-box", "data"),
    State("depth-box", "data"),
    State("volume-quality", "value"),
    prevent_initial_call="initial_duplicate",
)
def render_views(
    meta, direction, offset, timestep, quality, palette, window, points, streamlines, depth_axis, zero_top, revision,
    slice_box, depth_box, volume_quality,
):
    if not meta or CACHE.db is None:
        return (
            _empty_figure("Slice"),
            _empty_figure("Depth transect"),
            _empty_figure("Scalar range", height=156),
            html.Div("Load a dataset to render the volume."),
        )
    direction = int(direction) if int(direction or 0) in (0, 1, 2) else 2
    depth_axis = int(depth_axis) if int(depth_axis if depth_axis is not None else direction) in (0, 1, 2) else direction
    slice_box, depth_box = _opened_view_boxes(slice_box, depth_box, meta)
    zero_at_top = "top" in (zero_top or [])
    timestep = int(timestep or 0)
    quality = int(quality if quality is not None else -6)
    axis_u, axis_v = orthogonal_axes(direction)
    # OpenVisus order: rows are axis_v, columns are axis_u. Plotly draws
    # columns across and rows up, so the horizontal title is axis_u.
    x_title, y_title = AXIS_NAMES[axis_u], AXIS_NAMES[axis_v]
    vmin, vmax = (window or [0, 1])[:2]
    record = palette_record(palette)
    colorscale = record["plotly"]
    show_lines = "on" in (streamlines or [])
    logic_shape = tuple(meta.get("logic_shape") or CACHE.logic_shape or ())
    try:
        if len(logic_shape) < 3:
            image = np.squeeze(np.asarray(CACHE.db.read(time=timestep, quality=quality)))
            if image.ndim != 2:
                raise RuntimeError(f"Expected a 2D dataset, got shape {image.shape}")
            data_min, data_max = finite_minmax(image)
            display, step = downsample_2d(np.asarray(image))
            shown = mask_to_window(display, vmin, vmax)
            CACHE.plane = {
                "direction": direction,
                "layer": 0,
                "timestep": timestep,
                "quality": quality,
                "step": int(step),
                "plane_shape": tuple(int(v) for v in np.asarray(image).shape),
                "logic_shape": tuple(logic_shape),
                "display": display,
                "values": np.asarray(image),
            }
            slice_fig = _heatmap(shown, "Slice", colorscale, vmin, vmax)
            _restore_slice_zoom(slice_fig, slice_box, display.shape[0], display.shape[1])
            _draw_line(slice_fig, points)
            hist = _histogram_figure(image, vmin, vmax)
            transect = _transect_from_points(image, points, step, colorscale, vmin, vmax, depth=False)
            volume = html.Div("This dataset is 2D, so there is no volume to raycast.")
            return slice_fig, transect, hist, volume

        layer = clamp_layer(offset, layer_count(logic_shape, direction))
        plane = None
        try:
            # One IDX plane at the quality slider. This is the interactive view.
            plane = read_plane(
                CACHE.db,
                logic_shape,
                direction,
                layer,
                timestep,
                field=CACHE.scalar_field,
                quality=quality,
            )
        except Exception as ex:
            print(f"[VolumeExplorer] plane query failed: {ex}")
            plane = None
        volume = vectors = None
        if plane is None:
            volume, vectors = _get_volume(timestep, VOLUME_QUALITY)
            coarse_offset = map_offset(float(layer), layer_count(logic_shape, direction), volume.shape[direction])
            plane = plane_from_volume(volume, direction, coarse_offset)
        display, step = downsample_2d(np.asarray(plane))
        shown = mask_to_window(display, vmin, vmax)
        CACHE.plane = {
            "direction": direction,
            "layer": int(layer),
            "timestep": timestep,
            "quality": quality,
            "step": int(step),
            "plane_shape": tuple(int(v) for v in np.asarray(plane).shape),
            "logic_shape": tuple(logic_shape),
            "display": display,
            "values": np.asarray(plane),
        }
        slice_fig = _heatmap(
            shown,
            f"{PLANE_NAMES[direction]} plane · {AXIS_NAMES[direction]} = {layer} · time {timestep}",
            colorscale,
            vmin,
            vmax,
            x_title=x_title,
            y_title=y_title,
            zoom=f"slice-{direction}-{int(revision or 0)}",
        )
        _restore_slice_zoom(slice_fig, slice_box, display.shape[0], display.shape[1])
        _draw_line(slice_fig, points)
        hist = _histogram_figure(np.asarray(plane), vmin, vmax)
        try:
            if volume is None:
                volume, vectors = _get_volume(timestep, VOLUME_QUALITY)
            coarse_offset = map_offset(float(layer), layer_count(logic_shape, direction), volume.shape[direction])
            transect = _transect_from_points(
                volume, points, step, colorscale, vmin, vmax,
                depth=True, direction=direction, plane_shape=plane.shape,
                depth_axis=depth_axis, logic_shape=logic_shape,
                zero_at_top=zero_at_top, slice_layer=layer,
                volume_layer=coarse_offset, timestep=timestep,
            )
            _restore_depth_zoom(transect, depth_box)
            volume_pane = _focused_volume_pane(
                timestep, direction, depth_axis, logic_shape, float(vmin), float(vmax), palette,
                show_lines, slice_box, depth_box, volume_quality, zero_at_top,
            )
        except Exception as ex:
            print(f"[VolumeExplorer] coarse volume failed: {ex}")
            traceback.print_exc()
            transect = _empty_figure("Depth transect")
            volume_pane = html.Div(str(ex), style={"color": "#a33", "padding": "12px"})
        return slice_fig, transect, hist, volume_pane
    except Exception as ex:
        print(f"[VolumeExplorer] render failed: {ex}")
        traceback.print_exc()
        return (
            _empty_figure("Slice"),
            _empty_figure("Depth transect"),
            _empty_figure("Scalar range", height=156),
            html.Div(str(ex), style={"color": "#a33", "padding": "12px"}),
        )


def _line_xy(points):
    vertices = _line_vertices(points)
    return [pt["col"] for pt in vertices], [pt["row"] for pt in vertices]


def _draw_line(fig, points):
    """Trace 1 is always the line, so a later click can update it in place."""
    xs, ys = _line_xy(points)
    fig.add_trace(go.Scatter(
        x=xs,
        y=ys,
        mode="lines+markers",
        line=dict(color="white", width=2),
        marker=dict(color="white", size=8),
        hoverinfo="skip",
        showlegend=False,
        uid="slice-line",
    ))


@app.callback(
    Output("slice-graph", "figure", allow_duplicate=True),
    Output("line-draw", "data"),
    Input("transect-points", "data"),
    State("line-draw", "data"),
    prevent_initial_call=True,
)
def draw_line_on_slice(points, seq):
    """Add the corner to the slice that is already on screen, zoom included."""
    xs, ys = _line_xy(points)
    patch = Patch()
    patch["data"][1]["x"] = xs
    patch["data"][1]["y"] = ys
    return patch, int(seq or 0) + 1


@app.callback(
    Output("slice-graph", "figure", allow_duplicate=True),
    Output("transect-graph", "figure", allow_duplicate=True),
    Output("hist-graph", "figure", allow_duplicate=True),
    Output("volume-pane", "children", allow_duplicate=True),
    Input("window", "value"),
    State("meta", "data"),
    State("direction", "value"),
    State("offset", "value"),
    State("time", "value"),
    State("quality", "value"),
    State("palette", "value"),
    State("transect-points", "data"),
    State("streamlines", "value"),
    State("depth-axis", "value"),
    State("depth-zero-top", "value"),
    State("slice-box", "data"),
    State("depth-box", "data"),
    State("volume-quality", "value"),
    prevent_initial_call=True,
)
def recolor_for_window(
    window, meta, direction, offset, timestep, quality, palette, points, streamlines, depth_axis, zero_top,
    slice_box, depth_box, volume_quality,
):
    """A range brush recolors the slice in place. The zoom box stays put."""
    remembered = CACHE.plane or {}
    display = remembered.get("display")
    values = remembered.get("values")
    if not meta or CACHE.db is None or display is None or values is None:
        return no_update, no_update, no_update, no_update
    direction = int(direction) if int(direction or 0) in (0, 1, 2) else 2
    timestep = int(timestep or 0)
    quality = int(quality if quality is not None else -6)
    logic_shape = tuple(meta.get("logic_shape") or CACHE.logic_shape or ())
    layer = clamp_layer(offset, layer_count(logic_shape, direction)) if len(logic_shape) >= 3 else 0
    same = (
        remembered.get("direction") == direction
        and remembered.get("layer") == int(layer)
        and remembered.get("timestep") == timestep
        and remembered.get("quality") == quality
        and tuple(remembered.get("logic_shape") or ()) == logic_shape
    )
    if not same:
        return no_update, no_update, no_update, no_update
    vmin, vmax = (window or [0, 1])[:2]
    shown = mask_to_window(display, vmin, vmax)
    patch = Patch()
    patch["data"][0]["z"] = shown
    patch["data"][0]["zmin"] = float(vmin)
    patch["data"][0]["zmax"] = float(vmax)
    hist = _histogram_figure(values, vmin, vmax)
    try:
        transect = _transect_for_line(
            points, direction, offset, timestep, quality, palette, window, depth_axis, zero_top, logic_shape,
        )
    except Exception as ex:
        print(f"[VolumeExplorer] depth recolor failed: {ex}")
        traceback.print_exc()
        transect = _empty_figure("Depth transect")
    if len(logic_shape) < 3:
        return patch, transect, hist, html.Div("This dataset is 2D, so there is no volume to raycast.")
    try:
        volume_pane = _focused_volume_pane(
            timestep, direction, depth_axis, logic_shape, float(vmin), float(vmax), palette,
            "on" in (streamlines or []), slice_box, depth_box, volume_quality,
            "top" in (zero_top or []),
        )
    except Exception as ex:
        print(f"[VolumeExplorer] volume recolor failed: {ex}")
        traceback.print_exc()
        volume_pane = html.Div(str(ex), style={"color": "#a33", "padding": "12px"})
    return patch, transect, hist, volume_pane


@app.callback(
    Output("transect-graph", "figure", allow_duplicate=True),
    Input("line-draw", "data"),
    State("transect-points", "data"),
    State("meta", "data"),
    State("direction", "value"),
    State("offset", "value"),
    State("time", "value"),
    State("quality", "value"),
    State("palette", "value"),
    State("window", "value"),
    State("depth-axis", "value"),
    State("depth-zero-top", "value"),
    prevent_initial_call=True,
)
def update_depth_after_line(
    _seq, points, meta, direction, offset, timestep, quality, palette, window, depth_axis, zero_top,
):
    """The depth plot follows the line. It runs after the line is on the slice."""
    if not meta or CACHE.db is None:
        return _empty_figure("Depth transect")
    try:
        return _transect_for_line(
            points, direction, offset, timestep, quality, palette, window, depth_axis, zero_top,
            tuple(meta.get("logic_shape") or CACHE.logic_shape or ()),
        )
    except Exception as ex:
        print(f"[VolumeExplorer] depth update failed: {ex}")
        traceback.print_exc()
        return _empty_figure("Depth transect")


def _transect_for_line(
    points, direction, offset, timestep, quality, palette, window, depth_axis, zero_top, logic_shape,
):
    direction = int(direction) if int(direction or 0) in (0, 1, 2) else 2
    depth_axis = int(depth_axis) if int(depth_axis if depth_axis is not None else direction) in (0, 1, 2) else direction
    zero_at_top = "top" in (zero_top or [])
    timestep = int(timestep or 0)
    quality = int(quality if quality is not None else -6)
    vmin, vmax = (window or [0, 1])[:2]
    colorscale = palette_record(palette)["plotly"]
    logic_shape = tuple(logic_shape or ())
    if len(logic_shape) < 3:
        image = np.squeeze(np.asarray(CACHE.db.read(time=timestep, quality=quality)))
        _shown, step = downsample_2d(mask_to_window(image, vmin, vmax))
        return _transect_from_points(image, points, step, colorscale, vmin, vmax, depth=False)

    layer = clamp_layer(offset, layer_count(logic_shape, direction))
    remembered = CACHE.plane or {}
    same = (
        remembered.get("direction") == direction
        and remembered.get("layer") == int(layer)
        and remembered.get("timestep") == timestep
        and remembered.get("quality") == quality
        and tuple(remembered.get("logic_shape") or ()) == logic_shape
    )
    if same:
        step = int(remembered["step"])
        plane_shape = remembered["plane_shape"]
    else:
        plane = read_plane(
            CACHE.db, logic_shape, direction, layer, timestep,
            field=CACHE.scalar_field, quality=quality,
        )
        if plane is None:
            volume, _vectors = _get_volume(timestep, VOLUME_QUALITY)
            coarse_offset = map_offset(float(layer), layer_count(logic_shape, direction), volume.shape[direction])
            plane = plane_from_volume(volume, direction, coarse_offset)
        _shown, step = downsample_2d(np.asarray(plane))
        plane_shape = tuple(int(v) for v in np.asarray(plane).shape)
    volume, _vectors = _get_volume(timestep, VOLUME_QUALITY)
    coarse_offset = map_offset(float(layer), layer_count(logic_shape, direction), volume.shape[direction])
    return _transect_from_points(
        volume, points, step, colorscale, vmin, vmax,
        depth=True, direction=direction, plane_shape=plane_shape,
        depth_axis=depth_axis, logic_shape=logic_shape,
        zero_at_top=zero_at_top, slice_layer=layer,
        volume_layer=coarse_offset, timestep=timestep,
    )


def _polyline_xyz(points, step, plane_shape, volume_shape, direction, layer):
    """Line vertices as volume indices. The slice offset is the fixed coordinate."""
    uv = _polyline_uv(points, step, plane_shape, volume_shape, direction)
    if len(uv) < 2:
        return []
    axis_u, axis_v = orthogonal_axes(int(direction))
    fixed = float(np.clip(layer, 0, volume_shape[int(direction)] - 1))
    samples = []
    for u, v in uv:
        point = [0.0, 0.0, 0.0]
        point[axis_u] = float(u)
        point[axis_v] = float(v)
        point[int(direction)] = fixed
        samples.append(tuple(point))
    return samples


def _polyline_uv(points, step, plane_shape, volume_shape, direction):
    vertices = _line_vertices(points)
    if len(vertices) < 2:
        return []
    step = max(int(step or 1), 1)
    uv = []
    for pt in vertices:
        along_u = min(max(float(pt["row"]) * step, 0), plane_shape[0] - 1)
        along_v = min(max(float(pt["col"]) * step, 0), plane_shape[1] - 1)
        uv.append(fraction_point((along_u, along_v), plane_shape, volume_shape, direction))
    return uv


def _logic_line(points, step, plane_shape, logic_shape, direction, slice_layer, count=72):
    """Polyline corners in logic coordinates, resampled along the drawn path."""
    vertices = _line_vertices(points)
    if len(vertices) < 2 or len(logic_shape) < 3:
        return []
    axis_u, axis_v = orthogonal_axes(int(direction))
    step = max(int(step or 1), 1)
    corners = []
    for pt in vertices:
        row = min(max(float(pt["row"]) * step, 0.0), max(plane_shape[0] - 1, 0))
        col = min(max(float(pt["col"]) * step, 0.0), max(plane_shape[1] - 1, 0))
        point = [0.0, 0.0, 0.0]
        point[axis_v] = row / max(plane_shape[0] - 1, 1) * max(logic_shape[axis_v] - 1, 0)
        point[axis_u] = col / max(plane_shape[1] - 1, 1) * max(logic_shape[axis_u] - 1, 0)
        point[int(direction)] = float(slice_layer)
        corners.append(point)
    lengths = [float(np.linalg.norm(np.subtract(b, a))) for a, b in zip(corners, corners[1:])]
    total = float(sum(lengths))
    if total < 1e-3:
        return [tuple(corners[0]), tuple(corners[-1])]
    budget = max(2, int(count))
    samples = []
    for (start, end), length in zip(zip(corners, corners[1:]), lengths):
        steps = max(2, int(round(budget * max(length, 1e-6) / total)))
        for index, t in enumerate(np.linspace(0.0, 1.0, steps)):
            if samples and index == 0:
                continue
            point = [float(start[axis]) + (float(end[axis]) - float(start[axis])) * float(t) for axis in range(3)]
            samples.append(tuple(point))
    return samples


def _full_depth_curtain(points, step, plane_shape, logic_shape, direction, slice_layer, depth_axis, timestep):
    """Curtain from full-depth IDX columns. None when that read is unavailable."""
    if CACHE.db is None or len(logic_shape) < 3:
        return None, None
    samples = _logic_line(points, step, plane_shape, logic_shape, direction, slice_layer, count=48)
    if len(samples) < 2:
        return None, None
    key = (
        int(timestep or 0),
        CACHE.scalar_field,
        int(depth_axis),
        tuple(tuple(round(float(value), 1) for value in point) for point in samples),
    )
    if key not in CACHE.curtains:
        try:
            curtain = read_depth_columns(
                CACHE.db,
                logic_shape,
                depth_axis,
                samples,
                int(timestep or 0),
                field=CACHE.scalar_field,
                quality=0,
            )
        except Exception as ex:
            print(f"[VolumeExplorer] depth columns failed: {ex}")
            curtain = None
        CACHE.curtains[key] = curtain
        if curtain is not None:
            print(
                f"[VolumeExplorer] depth columns shape={tuple(curtain.shape)} "
                f"logic depth={layer_count(logic_shape, depth_axis)}"
            )
    image = CACHE.curtains.get(key)
    if image is None:
        return None, None
    others = [axis for axis in range(3) if axis != int(depth_axis)]
    distance = [0.0]
    for start, end in zip(samples, samples[1:]):
        step_len = float(np.hypot(end[others[0]] - start[others[0]], end[others[1]] - start[others[1]]))
        distance.append(distance[-1] + step_len)
    if len(distance) != image.shape[1]:
        distance = np.linspace(0, distance[-1] if distance else 1, image.shape[1])
    return image, np.asarray(distance, dtype=np.float32)


def _transect_from_points(
    source, points, step, colorscale, vmin, vmax, depth,
    direction=2, plane_shape=None, depth_axis=2, logic_shape=(),
    zero_at_top=True, slice_layer=0, volume_layer=None, timestep=0,
):
    plane_shape = plane_shape or getattr(source, "shape", (1, 1))
    if not depth:
        vertices = _line_vertices(points)
        if len(vertices) < 2:
            return _empty_figure("Depth transect — click to add corners of a line")
        step = max(int(step or 1), 1)
        values = []
        for start, end in zip(vertices, vertices[1:]):
            p0 = (min(max(float(start["row"]) * step, 0), source.shape[0] - 1),
                  min(max(float(start["col"]) * step, 0), source.shape[1] - 1))
            p1 = (min(max(float(end["row"]) * step, 0), source.shape[0] - 1),
                  min(max(float(end["col"]) * step, 0), source.shape[1] - 1))
            count = max(2, int(round(np.hypot(p1[0] - p0[0], p1[1] - p0[1]))))
            for row, col in zip(np.linspace(p0[0], p1[0], count), np.linspace(p0[1], p1[1], count)):
                r = int(np.clip(round(row), 0, source.shape[0] - 1))
                c = int(np.clip(round(col), 0, source.shape[1] - 1))
                values.append(source[r, c])
        fig = go.Figure(data=go.Scatter(y=values, mode="lines", line=dict(color="#4E477F")))
        fig.update_layout(title="Line sample", margin=dict(l=40, r=20, t=40, b=30), height=280, yaxis_title="value")
        return fig
    depth_axis = int(depth_axis) if int(depth_axis or 0) in (0, 1, 2) else int(direction)
    fixed = slice_layer if volume_layer is None else volume_layer
    samples = _polyline_xyz(points, step, plane_shape, source.shape, direction, fixed)
    if len(samples) < 2:
        return _empty_figure("Depth transect — click to add corners of a line")
    image, distance = _full_depth_curtain(
        points, step, plane_shape, logic_shape, direction, slice_layer, depth_axis, timestep,
    )
    if image is None:
        curtain = sample_curtain(source, depth_axis, samples)
        if curtain is None:
            return _empty_figure("Depth transect")
        image, distance = curtain
    shown = mask_to_window(image, vmin, vmax)
    if not np.isfinite(shown).any():
        data_min, data_max = finite_minmax(image)
        return _empty_figure(
            f"Depth transect — no samples inside {float(vmin):.4g}–{float(vmax):.4g} "
            f"(line spans {data_min:.4g}–{data_max:.4g})"
        )
    length = layer_count(logic_shape, depth_axis) if logic_shape else image.shape[0]
    last = max(int(length) - 1, 0)
    offsets = np.linspace(0, last, image.shape[0])
    fig = go.Figure(data=go.Heatmap(
        z=shown,
        x=np.asarray(distance),
        y=offsets,
        colorscale=colorscale,
        zmin=vmin,
        zmax=vmax,
        colorbar=dict(title="value", len=0.8),
        hovertemplate=(
            "along line %{x:.0f}<br>"
            f"{AXIS_NAMES[depth_axis]} offset %{{y:.0f}}<br>"
            "%{z}<extra></extra>"
        ),
    ))
    y_range = [float(offsets[-1]), float(offsets[0])] if zero_at_top else [float(offsets[0]), float(offsets[-1])]
    fig.update_layout(
        title=f"Depth under the line · {AXIS_NAMES[depth_axis]} · time {int(timestep or 0)}",
        margin=dict(l=40, r=20, t=28, b=24),
        height=260,
        xaxis_title="along the line (start → end)",
        yaxis_title=f"{AXIS_NAMES[depth_axis]} offset",
        uirevision="depth-view",
    )
    fig.update_xaxes(uirevision="depth-view", constrain="domain")
    fig.update_yaxes(
        range=y_range,
        autorange=False,
        uirevision="depth-view",
        scaleanchor="x",
        scaleratio=1,
        constrain="domain",
    )
    if depth_axis == int(direction):
        fig.add_hline(y=float(slice_layer), line_width=1, line_dash="dot", line_color="white")
    return fig


def _seeds(volume_shape, direction, offset, points, step, plane_shape):
    uv = _polyline_uv(points, step, plane_shape, volume_shape, direction)
    if len(uv) < 2:
        return seeds_for_streamlines(volume_shape, direction, offset)
    seeds = []
    for start, end in zip(uv, uv[1:]):
        seeds.extend(seeds_for_streamlines(volume_shape, direction, offset, start, end, rake=3))
    return seeds


@app.callback(
    Output("depth-axis", "value"),
    Input("direction", "value"),
    Input("meta", "data"),
)
def follow_slice_axis(direction, meta):
    """The curtain starts on the slice axis. Opening a dataset restores its saved axis."""
    direction = int(direction) if int(direction or 0) in (0, 1, 2) else 2
    triggered = {str(item.get("prop_id") or "").split(".")[0] for item in (ctx.triggered or [])}
    saved_axis = (meta or {}).get("saved_depth_axis")
    if "meta" in triggered and saved_axis in (0, 1, 2):
        return int(saved_axis)
    return direction


@app.callback(
    Output("slice-revision", "data"),
    Input("reset-zoom", "n_clicks"),
    State("slice-revision", "data"),
    prevent_initial_call=True,
)
def refresh_slice_zoom(n_clicks, revision):
    """Reset zoom rebuilds the slice. A click that adds a line corner does not."""
    if not n_clicks:
        return no_update
    return int(revision or 0) + 1


def _fraction_pair(pair, length):
    if pair is None:
        return None
    span = max(float(length) - 1.0, 1.0)
    lo = float(np.clip(min(pair[0], pair[1]) / span, 0.0, 1.0))
    hi = float(np.clip(max(pair[0], pair[1]) / span, 0.0, 1.0))
    if hi <= lo:
        hi = min(1.0, lo + 1.0 / span)
    return [lo, hi]


def _event_range(event, axis):
    """Range from the browser view event. Height-only resizes never arrive here."""
    if not isinstance(event, dict):
        return None
    value = event.get(axis)
    if value == "full":
        return "full"
    if isinstance(value, (list, tuple)) and len(value) >= 2:
        try:
            return [float(value[0]), float(value[1])]
        except (TypeError, ValueError):
            return None
    return None


@app.callback(
    Output("slice-box", "data", allow_duplicate=True),
    Output("depth-box", "data", allow_duplicate=True),
    Input("meta", "data"),
    prevent_initial_call=True,
)
def restore_view_boxes(meta):
    """Put the saved zoom where the volume read already looks."""
    if not meta:
        return no_update, no_update
    return meta.get("saved_slice_box"), meta.get("saved_depth_box")


@app.callback(
    Output("slice-box", "data", allow_duplicate=True),
    Input("slice-view-event", "data"),
    Input("reset-zoom", "n_clicks"),
    State("slice-box", "data"),
    prevent_initial_call=True,
)
def track_slice_view(event, _reset, current):
    """Fractions of the top-left view. The volume uses this footprint."""
    if ctx.triggered_id == "reset-zoom":
        return None
    x_range = _event_range(event, "x")
    y_range = _event_range(event, "y")
    if x_range == "full" or y_range == "full":
        return None
    if x_range is None and y_range is None:
        return no_update
    display = (CACHE.plane or {}).get("display")
    if display is None:
        return no_update
    rows, cols = int(display.shape[0]), int(display.shape[1])
    box = dict(current or {})
    if x_range is not None:
        box["x"] = _fraction_pair(x_range, cols)
    if y_range is not None:
        box["y"] = _fraction_pair(y_range, rows)
    if "x" not in box or "y" not in box:
        return no_update
    print(f"[VolumeExplorer] slice view {box}")
    return box


@app.callback(
    Output("depth-box", "data", allow_duplicate=True),
    Input("depth-view-event", "data"),
    prevent_initial_call=True,
)
def track_depth_view(event):
    """Offset range visible on the depth plot. The volume stops at those layers."""
    y_range = _event_range(event, "y")
    if y_range == "full":
        return None
    if y_range is None:
        return no_update
    return y_range


@app.callback(
    Output("volume-pane", "children", allow_duplicate=True),
    Input("slice-box", "data"),
    Input("depth-box", "data"),
    Input("volume-quality", "value"),
    Input("palette", "value"),
    State("meta", "data"),
    State("direction", "value"),
    State("time", "value"),
    State("window", "value"),
    State("streamlines", "value"),
    State("depth-axis", "value"),
    State("depth-zero-top", "value"),
    prevent_initial_call=True,
)
def refresh_focused_volume(
    slice_box, depth_box, volume_quality, palette, meta, direction, timestep, window, streamlines, depth_axis,
    zero_top,
):
    if not meta or CACHE.db is None:
        return no_update
    logic_shape = tuple(meta.get("logic_shape") or CACHE.logic_shape or ())
    if len(logic_shape) < 3:
        return no_update
    vmin, vmax = (window or [0, 1])[:2]
    try:
        return _focused_volume_pane(
            int(timestep or 0), direction, depth_axis, logic_shape, float(vmin), float(vmax), palette,
            "on" in (streamlines or []), slice_box, depth_box, volume_quality,
            "top" in (zero_top or []),
        )
    except Exception as ex:
        print(f"[VolumeExplorer] focused volume failed: {ex}")
        traceback.print_exc()
        return html.Div(str(ex), style={"color": "#a33", "padding": "12px"})


@app.callback(
    Output("save-status", "children"),
    Input("save-view", "n_clicks"),
    State("meta", "data"),
    State("direction", "value"),
    State("offset", "value"),
    State("time", "value"),
    State("quality", "value"),
    State("palette", "value"),
    State("window", "value"),
    State("slice-box", "data"),
    State("depth-box", "data"),
    State("depth-axis", "value"),
    State("depth-zero-top", "value"),
    State("transect-points", "data"),
    State("volume-tf-edit", "data"),
    prevent_initial_call=True,
)
def save_default(
    n_clicks, meta, direction, offset, timestep, quality, palette, window,
    slice_box, depth_box, depth_axis, zero_top, transect, volume_tf,
):
    if not n_clicks or not meta:
        return no_update
    record = palette_record(palette)
    vmin, vmax = (window or [None, None])[:2]
    prefs = {
        "direction": int(direction if direction is not None else 2),
        "offset": float(offset or 0),
        "timestep": int(timestep or 0),
        "palette": record["openvisus"],
        "colormap": "linear",
        "range_mode": "user",
        "range_min": float(vmin),
        "range_max": float(vmax),
        "auto_res": True,
        "field": meta.get("scalar_field"),
        "depth_axis": int(depth_axis) if int(depth_axis or 0) in (0, 1, 2) else 2,
        "depth_zero_top": "top" in (zero_top or []),
        "transfer_function": _transfer_prefs(record["openvisus"], vmin, vmax, volume_tf),
    }
    polyline = _polyline_fractions(transect)
    if polyline:
        prefs["polyline"] = polyline
    if isinstance(slice_box, dict) and slice_box.get("x") and slice_box.get("y"):
        prefs["slice_box"] = {"x": list(slice_box["x"]), "y": list(slice_box["y"])}
    if isinstance(depth_box, (list, tuple)) and len(depth_box) >= 2:
        prefs["depth_box"] = [float(depth_box[0]), float(depth_box[1])]
    if prefs.get("slice_box") or prefs.get("depth_box") or prefs.get("polyline") or volume_tf:
        print(
            f"[VolumeExplorer] saving view box slice={prefs.get('slice_box')} "
            f"depth={prefs.get('depth_box')} line={len(prefs.get('polyline') or [])} "
            f"transfer={'edited' if volume_tf else 'default'}"
        )
    ok, message = save_dataset_view_prefs(
        COLLECTION, meta.get("prefs_uuid") or meta.get("uuid"), prefs, current_user_email(),
    )
    return message


if __name__ == "__main__":
    app.run(debug=False, port=PORT, host="0.0.0.0", use_reloader=False)
