"""Build the data the diorama page (web/diorama.html) loads: one terrain block for
the whole state and one per district, each with its water, rivers, canals and works.

    uv run python build_diorama.py

Inputs: data/raw/dem (Copernicus 90 m tiles, fetch_data.py) and web/data/*.geojson /
*.json (build_web_data.py), so run that first.
Outputs, all under web/data/diorama/ (generated, ignored by git):
- manifest.json        every region: slug, name, grid size, cell size, height range, stats
- <slug>.bin           Int16 heights in metres, row-major from the north-west corner;
                       NODATA (-32768) marks cells outside the region
- <slug>.png           water mask (tanks and reservoirs) as a greyscale image over the grid
- <slug>.json          lines and points in metres from the grid's north-west corner
                       (x east, y south), already densified so the page only drapes them;
                       also barrages (gated length and gate count), dam crest lines, pump-house
                       headings, tree and built-up points from ESA WorldCover
- hyderabad.buildings.bin  the one city drawn building by building: Overture Maps footprints
                       (fetch_data.fetch_overture_buildings) as oriented boxes, Int16 x 6 per building

The scene works in the DEM's own Lambert conformal conic metres (prepare_data.TARGET_CRS).
"""
from __future__ import annotations

import json
import math
import re
from pathlib import Path

import geopandas as gpd
import numpy as np
import rasterio
from PIL import Image
from rasterio.features import geometry_mask, rasterize
from rasterio.merge import merge
from rasterio.transform import from_origin
from rasterio.warp import Resampling, reproject
from scipy.ndimage import gaussian_filter
from pyproj import Transformer
from shapely import from_wkb, segmentize
from shapely.geometry import LineString, MultiLineString, Point, mapping
from shapely.ops import nearest_points, unary_union

from prepare_data import TARGET_CRS

ROOT = Path(__file__).parent
DEM_TILES = ROOT / "data" / "raw" / "dem"
WEB_DATA = ROOT / "web" / "data"
OUT = WEB_DATA / "diorama"
WGS84 = "EPSG:4326"
NODATA = -32768

STATE_CELL_M = 1000.0           # state block: about 470 x 485 cells
DISTRICT_MAX_CELLS = 400        # longest side of a district block
DEM_NATIVE_M = 90.0             # Copernicus GLO-90; a district never goes finer than this
PAD_CELLS = 2
SMOOTH_SIGMA_CELLS = 0.7        # tames surface-model noise (trees, buildings)
WATER_TEXTURE_MAX_PX = 2048
WORLDCOVER = ROOT / "data" / "raw" / "worldcover_320m.tif"
TREE_CLASS, BUILT_CLASS = 10, 50          # ESA WorldCover classes
WORLDCOVER_CELL_M = 300.0                  # about 320 m at Telangana's latitude; points are jittered within it
MAX_TREES = {"state": 20000, "district": 14000}
MAX_BUILT = {"state": 6000, "district": 5000}
BUILDINGS_PARQUET = ROOT / "data" / "raw" / "overture_buildings_hyderabad.parquet"
BUILDINGS_CITY = "hyderabad"
BUILDING_MIN_M2 = 150.0                    # smaller footprints (about 3/4 of the 915,000) are left out to keep the page light
FLOOR_M = 3.2

# Gate counts and lengths from each barrage's Wikipedia infobox (retrieved 14 Dec 2026). A barrage without a
# count gets one gate per BAY_PITCH_M of length, flagged as estimated. Parvati's infobox has "74 gates" in its
# length field and 41 in spillway_count; 74 is used.
BAY_PITCH_M = 18.0
BARRAGE_SPECS = {
    "Medigadda Barrage": {"gates": 85, "length": 1632},
    "Saraswati Barrage": {"gates": 66, "length": 1270},
    "Parvati Barrage": {"gates": 74},
    "Sammakka Sagar Barrage": {"gates": 48, "length": 1132},
    "Sitamma Sagar Barrage": {"gates": 65, "length": 1263},
    "Jurala Project": {"gates": 62, "length": 1322},
    "Sripada Yellampalli Project": {"gates": 62, "length": 1181},
    "Sadarmat Barrage": {"gates": 55},
    "Tummidihetti Barrage": {"length": 6477},
}
BARRAGE_DEFAULT_M = 800.0
RIVER_SEARCH_M = 3000.0

# Per scale: line simplification and densify step (metres), and which features to keep.
SCALES = {
    "state": {"simplify": 400.0, "step": 1000.0, "river_min_q": 30.0, "canal_min_km": 3.0, "water_min_ha": 20.0},
    "district": {"simplify": 25.0, "step": 150.0, "river_min_q": 2.0, "canal_min_km": 0.0, "water_min_ha": 0.0},
}


def slugify(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")


def read_layer(name: str) -> gpd.GeoDataFrame:
    gdf = gpd.read_file(WEB_DATA / name)
    return gdf.set_crs(WGS84, allow_override=True).to_crs(TARGET_CRS)


def read_points(name: str) -> gpd.GeoDataFrame:
    rows = json.loads((WEB_DATA / name).read_text(encoding="utf-8"))
    gdf = gpd.GeoDataFrame(rows, geometry=[Point(r["lon"], r["lat"]) for r in rows], crs=WGS84)
    return gdf.to_crs(TARGET_CRS)


def load_dem_mosaic() -> tuple[np.ndarray, object]:
    sources = [rasterio.open(p) for p in sorted(DEM_TILES.glob("*.tif"))]
    if not sources:
        raise SystemExit(f"No DEM tiles in {DEM_TILES}; run fetch_data.py first.")
    mosaic, transform = merge(sources, nodata=np.nan)
    for src in sources:
        src.close()
    return mosaic[0].astype(np.float32), transform


def build_grid(dem: np.ndarray, dem_transform, region, cell: float) -> dict:
    """Warp the DEM onto a north-up grid of `cell` metres covering the region, mask it to the region."""
    minx, miny, maxx, maxy = region.bounds
    left = math.floor(minx / cell - PAD_CELLS) * cell
    top = math.ceil(maxy / cell + PAD_CELLS) * cell
    nx = int(math.ceil((maxx - left) / cell)) + PAD_CELLS
    ny = int(math.ceil((top - miny) / cell)) + PAD_CELLS
    transform = from_origin(left, top, cell, cell)
    heights = np.full((ny, nx), np.nan, dtype=np.float32)
    reproject(dem, heights, src_transform=dem_transform, src_crs=WGS84, src_nodata=np.nan,
              dst_transform=transform, dst_crs=TARGET_CRS, dst_nodata=np.nan, resampling=Resampling.average)
    valid = np.isfinite(heights)
    filled = np.where(valid, heights, np.nanmean(heights))
    heights = np.where(valid, gaussian_filter(filled, SMOOTH_SIGMA_CELLS), np.nan)
    inside = ~geometry_mask([mapping(region)], (ny, nx), transform, all_touched=False)
    mask = inside & valid
    grid = np.where(mask, np.round(heights), NODATA).astype(np.int16)
    return {"heights": grid, "mask": mask, "transform": transform, "left": left, "top": top,
            "nx": nx, "ny": ny, "cell": cell}


def write_water_texture(water, grid: dict, path: Path) -> None:
    width_m = grid["nx"] * grid["cell"]
    height_m = grid["ny"] * grid["cell"]
    scale = WATER_TEXTURE_MAX_PX / max(width_m, height_m)
    w, h = max(1, round(width_m * scale)), max(1, round(height_m * scale))
    transform = from_origin(grid["left"], grid["top"], width_m / w, height_m / h)
    shapes = [(mapping(g), 255) for g in water if not g.is_empty]
    image = rasterize(shapes, out_shape=(h, w), transform=transform, fill=0, dtype=np.uint8, all_touched=True) \
        if shapes else np.zeros((h, w), np.uint8)
    Image.fromarray(image, mode="L").save(path, optimize=True)


def local_coords(geom, grid: dict) -> list[int]:
    """Flatten a LineString to [x0, y0, x1, y1, ...] in whole metres from the grid's north-west corner."""
    out: list[int] = []
    for x, y in geom.coords:
        out += [round(x - grid["left"]), round(grid["top"] - y)]
    return out


def line_parts(geom) -> list[LineString]:
    if geom.is_empty:
        return []
    if isinstance(geom, LineString):
        return [geom]
    if isinstance(geom, MultiLineString):
        return list(geom.geoms)
    return [g for g in getattr(geom, "geoms", []) if isinstance(g, LineString)]


def clip_lines(gdf: gpd.GeoDataFrame, region, grid: dict, scale: dict, props) -> list[dict]:
    if gdf.empty:
        return []
    near = gdf[gdf.intersects(region)]
    lines = []
    for _, row in near.iterrows():
        clipped = row.geometry.intersection(region).simplify(scale["simplify"])
        for part in line_parts(clipped):
            if part.length < scale["step"] * 0.5:
                continue
            item = props(row)
            item["p"] = local_coords(segmentize(part, scale["step"]), grid)
            lines.append(item)
    return lines


def clip_points(gdf: gpd.GeoDataFrame, region, grid: dict, props) -> list[dict]:
    near = gdf[gdf.within(region.buffer(grid["cell"]))]
    items = []
    for _, row in near.iterrows():
        item = props(row)
        item["x"], item["y"] = round(row.geometry.x - grid["left"]), round(grid["top"] - row.geometry.y)
        items.append(item)
    return items


def text(value) -> str:
    return "" if value is None or (isinstance(value, float) and math.isnan(value)) or value == "None" else str(value)


def build_region(slug: str, name: str, kind: str, region, dem, dem_transform, layers: dict, cell: float) -> dict:
    scale = SCALES[kind]
    grid = build_grid(dem, dem_transform, region, cell)
    heights = grid["heights"]
    valid = heights[grid["mask"]]
    (OUT / f"{slug}.bin").write_bytes(heights.tobytes())

    water = [g for g, ha in zip(layers["water"].geometry, layers["water"]["area_ha"]) if ha >= scale["water_min_ha"]]
    water = [g.intersection(region) for g in water if g.intersects(region)]
    write_water_texture(water, grid, OUT / f"{slug}.png")

    rivers = layers["flow"][layers["flow"]["q"] >= scale["river_min_q"]]
    canals = layers["canals"][layers["canals"]["km"] >= scale["canal_min_km"]]
    vectors = {
        "rivers": clip_lines(rivers, region, grid, scale,
                             lambda r: {"q": round(float(r["q"]), 1), "n": text(r["name"])}),
        "canals": clip_lines(canals, region, grid, scale,
                             lambda r: {"k": r["kind"], "n": text(r["name"]), "s": text(r["scheme"]),
                                        "c": text(r["construction"]) == "True"}),
        "conduits": clip_lines(layers["conduits"], region, grid, scale,
                               lambda r: {"k": r["kind"], "s": text(r["scheme"]), "c": text(r["construction"]) == "True"}),
        "links": clip_lines(layers["links"], region, grid, scale,
                            lambda r: {"n": f"{text(r['scheme'])} {text(r['link'])}".strip(), "st": text(r["status"]),
                                       "k": text(r["kind"]), "from": text(r["from"]), "to": text(r["to"])}),
        "dams": clip_points(layers["dams"][layers["dams"]["kind"] != "barrage"], region, grid,
                            lambda r: {"n": r["name"], "k": text(r["kind"]), "st": text(r["status"]),
                                       "h": r["height"] if isinstance(r["height"], (int, float)) and not math.isnan(r["height"]) else None}),
        "pumps": clip_points(layers["pumps"], region, grid,
                             lambda r: {"n": r["name"], "st": text(r["status"]), "s": text(r["scheme"]), "pw": text(r["power"]),
                                        "a": r["heading"]}),
        "barrages": [dict(b, p=local_coords(b["segment"], grid), segment=None) for b in layers["barrages"]
                     if region.buffer(grid["cell"]).contains(b["segment"].centroid)],
        "crests": clip_lines(layers["crests"], region, grid, {**scale, "step": max(scale["step"], 50.0)},
                             lambda r: {"n": text(r["name"]), "h": float(r["height"]) if r["height"] else None,
                                        "st": text(r["status"])}),
        "trees": sample_cover(layers["trees"], grid, MAX_TREES[kind], seed=1),
        "built": [] if slug == BUILDINGS_CITY else sample_cover(layers["built"], grid, MAX_BUILT[kind], seed=2),
        "cities": clip_points(layers["cities"], region, grid,
                              lambda r: {"n": r["name"], "e": r["elev"], "pop": int(r["population"]) if r["population"] else None}),
    }
    if kind == "state":
        vectors["districts"] = [
            {"n": d_name, "slug": slugify(d_name),
             "rings": [local_coords(ring, grid) for ring in [poly.exterior for poly in getattr(geom, "geoms", [geom])]],
             "label": local_coords(geom.representative_point(), grid)}
            for d_name, geom in zip(layers["districts"]["shapeName"],
                                    layers["districts"].geometry.simplify(scale["simplify"]))
        ]
    for b in vectors["barrages"]:
        del b["segment"]
    (OUT / f"{slug}.json").write_text(json.dumps(vectors, separators=(",", ":")), encoding="utf-8")
    buildings = write_buildings(region, grid, OUT / f"{slug}.buildings.bin") if slug == BUILDINGS_CITY else 0

    return {"slug": slug, "name": name, "kind": kind, "nx": grid["nx"], "ny": grid["ny"], "cell": cell,
            "min": int(valid.min()), "max": int(valid.max()),
            "area_km2": round(region.area / 1e6),
            "water_count": int(layers["tank_points"].within(region).sum()),   # same OSM tanks the map counts, unmerged
            "canal_km": round(sum(g.length for g in canals.geometry.intersection(region)) / 1000),
            "buildings": buildings}


def line_heading(line: LineString, near: Point) -> float:
    """Direction of the line at the point nearest `near`, in radians in the page's frame (x east, y south)."""
    d = line.project(near)
    a, b = line.interpolate(max(0.0, d - 50)), line.interpolate(min(line.length, d + 50))
    return round(math.atan2(-(b.y - a.y), b.x - a.x), 3)


def pump_heading(point: Point, links: gpd.GeoDataFrame) -> float:
    """A pump house faces along the lift link it sits on: intake behind, delivery ahead."""
    distances = links.distance(point)
    return line_heading(links.geometry[distances.idxmin()], point) if len(links) else 0.0


def build_barrages(dams: gpd.GeoDataFrame, crests: gpd.GeoDataFrame, flow: gpd.GeoDataFrame) -> list[dict]:
    """Each barrage as its gated length centred where it crosses the river, from the OSM crest line when there is one."""
    barrages = []
    big = flow[flow["q"] >= 20]
    for _, dam in dams[dams["kind"] == "barrage"].iterrows():
        spec = BARRAGE_SPECS.get(dam["name"], {})
        lines = crests[crests["name"] == dam["name"]]
        river = big[big.distance(dam.geometry) < RIVER_SEARCH_M]
        river_line = river.geometry[river["q"].idxmax()] if len(river) else None
        if len(lines):
            crest = max(lines.geometry, key=lambda g: g.length)
            crest = max(line_parts(crest), key=lambda g: g.length)
            hit = crest.intersection(river_line) if river_line is not None else None
            centre = hit.centroid if hit is not None and not hit.is_empty else crest.interpolate(0.5, normalized=True)
            (x0, y0), (x1, y1) = crest.coords[0], crest.coords[-1]
            angle = math.atan2(y1 - y0, x1 - x0)
            # an OSM crest often runs on along the flank bunds, so a known gate count beats its length
            length = spec.get("length") or (spec["gates"] * BAY_PITCH_M if "gates" in spec else crest.length)
        else:
            centre = dam.geometry
            if river_line is not None:
                along = nearest_points(river_line, centre)[0]
                d = river_line.project(along)
                a, b = river_line.interpolate(max(0.0, d - 100)), river_line.interpolate(min(river_line.length, d + 100))
                angle = math.atan2(b.y - a.y, b.x - a.x) + math.pi / 2
                centre = along
            else:
                angle = 0.0
            length = spec.get("length") or (spec["gates"] * BAY_PITCH_M if "gates" in spec else BARRAGE_DEFAULT_M)
        gates = spec.get("gates") or round(length / BAY_PITCH_M)
        if "gates" not in spec and dam["status"] == "proposed":
            gates = 0   # a proposal without a published design is drawn as a plain outline, not invented bays
        dx, dy = math.cos(angle) * length / 2, math.sin(angle) * length / 2
        barrages.append({"n": dam["name"], "st": text(dam["status"]), "s": text(dam["scheme"]), "gates": int(gates),
                         "est": "gates" not in spec, "len": round(length), "osm": bool(len(lines)),
                         "segment": LineString([(centre.x - dx, centre.y - dy), (centre.x + dx, centre.y + dy)])})
    return barrages


def load_cover() -> tuple[np.ndarray, np.ndarray]:
    """Projected centres of WorldCover tree and built-up cells."""
    with rasterio.open(WORLDCOVER) as src:
        classes = src.read(1)
        transform = src.transform
    to_lcc = Transformer.from_crs(WGS84, TARGET_CRS, always_xy=True)
    out = []
    for value in (TREE_CLASS, BUILT_CLASS):
        rows, cols = np.nonzero(classes == value)
        lon, lat = rasterio.transform.xy(transform, rows, cols)
        x, y = to_lcc.transform(np.asarray(lon), np.asarray(lat))
        out.append(np.column_stack([x, y]))
    return out[0], out[1]


def sample_cover(points: np.ndarray, grid: dict, limit: int, seed: int) -> list[int]:
    """Up to `limit` jittered points on cells of one land-cover class inside the region, flattened [x0, y0, ...]."""
    col = ((points[:, 0] - grid["left"]) / grid["cell"]).astype(int)
    row = ((grid["top"] - points[:, 1]) / grid["cell"]).astype(int)
    keep = (col >= 0) & (row >= 0) & (col < grid["nx"]) & (row < grid["ny"])
    keep[keep] = grid["mask"][row[keep], col[keep]]
    chosen = points[keep]
    rng = np.random.default_rng(seed)
    if len(chosen) > limit:
        chosen = chosen[rng.choice(len(chosen), limit, replace=False)]
    chosen = chosen + rng.uniform(-WORLDCOVER_CELL_M / 2, WORLDCOVER_CELL_M / 2, chosen.shape)
    local = np.column_stack([chosen[:, 0] - grid["left"], grid["top"] - chosen[:, 1]])
    return np.round(local).astype(int).ravel().tolist()


def write_buildings(region, grid: dict, path: Path) -> int:
    """Overture footprints as oriented boxes: centre x, y, length, width (m), angle (milliradians), height (dm)."""
    if not BUILDINGS_PARQUET.exists():
        print(f"  no {BUILDINGS_PARQUET.name}; run fetch_data.py for the city's buildings")
        return 0
    import duckdb
    rows = duckdb.connect().execute(f"SELECT height, num_floors, wkb FROM '{BUILDINGS_PARQUET.as_posix()}'").fetchall()
    heights = np.array([r[0] if r[0] is not None else np.nan for r in rows], dtype=float)
    floors = np.array([r[1] if r[1] is not None else np.nan for r in rows], dtype=float)
    shapes = gpd.GeoSeries(from_wkb([bytes(r[2]) for r in rows]), crs=WGS84).to_crs(TARGET_CRS)
    keep = (shapes.area >= BUILDING_MIN_M2) & shapes.representative_point().within(region)
    shapes, heights, floors = shapes[keep], heights[keep.values], floors[keep.values]
    boxes = shapes.minimum_rotated_rectangle()
    out = np.zeros((len(boxes), 6), dtype=np.int16)
    for i, (box, footprint) in enumerate(zip(boxes, shapes.area)):
        (x0, y0), (x1, y1), (x2, y2) = box.exterior.coords[:3]
        length, width = math.hypot(x1 - x0, y1 - y0), math.hypot(x2 - x1, y2 - y1)
        centre = box.centroid
        if np.isfinite(heights[i]):
            h = heights[i]
        elif np.isfinite(floors[i]):
            h = floors[i] * FLOOR_M
        else:   # no recorded height (almost all): an estimate from the footprint, bigger blocks taller
            h = FLOOR_M * (2 if footprint < 300 else 4 if footprint < 1500 else 6)
        out[i] = [round(centre.x - grid["left"]), round(grid["top"] - centre.y), round(length), round(width),
                  round(math.atan2(-(y1 - y0), x1 - x0) * 1000), round(min(h, 300) * 10)]
    path.write_bytes(out.tobytes())
    print(f"  {len(out):,} buildings of {BUILDING_MIN_M2:.0f} m² or more")
    return len(out)


def load_layers(districts: gpd.GeoDataFrame) -> dict:
    tanks = read_layer("tanks.geojson")
    reservoirs = read_layer("reservoirs.geojson")
    merged = unary_union(list(tanks.geometry) + list(reservoirs.geometry))
    parts = list(getattr(merged, "geoms", [merged]))
    water = gpd.GeoDataFrame({"area_ha": [p.area / 1e4 for p in parts]}, geometry=parts, crs=TARGET_CRS)

    flow = read_layer("flow.geojson")
    flow["q"] = flow["q"].astype(float)
    canals = read_layer("canals.geojson")
    canals["km"] = canals["km"].astype(float)
    tank_points = gpd.GeoSeries(tanks.geometry.representative_point(), crs=TARGET_CRS)
    dams = read_points("dams.json")
    links = read_layer("links.geojson")
    pumps = read_points("pumphouses.json")
    pumps["heading"] = [pump_heading(p, links) for p in pumps.geometry]
    crests = read_layer("dam_lines.geojson")
    trees, built = load_cover()
    return {"water": water, "tank_points": tank_points, "flow": flow, "barrages": build_barrages(dams, crests, flow),
            "crests": crests[~crests["name"].isin(dams.loc[dams["kind"] == "barrage", "name"])],
            "trees": trees, "built": built, "canals": canals, "conduits": read_layer("conduits.geojson"),
            "links": links, "dams": dams,
            "pumps": pumps, "cities": read_points("cities.json"), "districts": districts}


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    state = read_layer("state.geojson").geometry.union_all()
    districts = read_layer("districts.geojson").sort_values("shapeName").reset_index(drop=True)
    # geoBoundaries' Bhadradri still holds the mandals moved to Andhra Pradesh in 2014 (about 2,850 km²); trim all to the state.
    districts["geometry"] = districts.geometry.intersection(state).buffer(0)
    layers = load_layers(districts)
    dem, dem_transform = load_dem_mosaic()

    regions = [build_region("telangana", "Telangana", "state", state, dem, dem_transform, layers, STATE_CELL_M)]
    print(f"telangana: {regions[0]['nx']} x {regions[0]['ny']} cells")
    for d_name, geom in zip(districts["shapeName"], districts.geometry):
        minx, miny, maxx, maxy = geom.bounds
        cell = max(DEM_NATIVE_M, math.ceil(max(maxx - minx, maxy - miny) / DISTRICT_MAX_CELLS / 10) * 10)
        region = build_region(slugify(d_name), d_name, "district", geom, dem, dem_transform, layers, cell)
        regions.append(region)
        print(f"{region['slug']}: {region['nx']} x {region['ny']} cells at {cell:.0f} m, {region['min']}-{region['max']} m")

    manifest = {"crs": TARGET_CRS, "nodata": NODATA, "regions": regions}
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=1), encoding="utf-8")
    print(f"wrote {len(regions)} regions to {OUT}")


if __name__ == "__main__":
    main()
