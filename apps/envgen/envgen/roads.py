"""OpenStreetMap highways as a streetscape inventory of paved surfaces, for sites without surveyed road outlines.

Centrelines are mapped; widths mostly are not. A way's width is its `width` tag when it has one, otherwise lanes at
3.5 m each, otherwise its class's default. Only the tag is a mapped value: the rest say "inferred" in their evidence and
carry a low confidence.

Parking aisles are left out and other service roads are cut out of `amenity=parking` areas. A lot's pavement is in
the photo already, and its aisles drawn as roads read as a street grid.

A crossing node mapped as marked gets white crosswalk paint across the carriageway it lies on; an unmarked or
untagged crossing gets none. The mapped style picks bars or transverse lines; their dimensions are priors.
"""

from __future__ import annotations

import json
import math
import re
import urllib.parse
import urllib.request
from collections import defaultdict

from pyproj import Transformer
from shapely import union_all
from shapely.geometry import LineString, Polygon, box
from shapely.ops import polygonize, split

from .site import Tile

OVERPASS = "https://overpass-api.de/api/interpreter"
LANE_M = 3.5
# highway class: (width m, finish). Defaults for a two-lane road of each class, not measurements.
CLASSES = {
    "motorway": (11.0, "asphalt"),
    "trunk": (11.0, "asphalt"),
    "primary": (10.0, "asphalt"),
    "secondary": (9.0, "asphalt"),
    "tertiary": (8.0, "asphalt"),
    "residential": (7.0, "asphalt"),
    "unclassified": (6.5, "asphalt"),
    "living_street": (6.0, "asphalt"),
    "service": (4.5, "asphalt"),
    "motorway_link": (5.0, "asphalt"),
    "trunk_link": (5.0, "asphalt"),
    "primary_link": (5.0, "asphalt"),
    "secondary_link": (5.0, "asphalt"),
    "tertiary_link": (5.0, "asphalt"),
    "pedestrian": (4.0, "concrete"),
    "track": (3.0, "gravel"),
    "cycleway": (2.0, "concrete"),
    "footway": (1.8, "concrete"),
    "steps": (1.8, "concrete"),
    "path": (1.5, "concrete"),
}
SERVICE_WIDTHS = {"driveway": 3.0, "alley": 3.5, "drive-through": 3.5}
SURFACES = {
    "asphalt": "asphalt",
    "paved": "asphalt",
    "concrete": "concrete",
    "paving_stones": "concrete",
    "gravel": "gravel",
    "fine_gravel": "gravel",
    "compacted": "gravel",
    "unpaved": "gravel",
    "dirt": "gravel",
    "ground": "gravel",
}
UNITS_M = {"": 1.0, "m": 1.0, "meter": 1.0, "meters": 1.0, "metre": 1.0, "metres": 1.0, "ft": 0.3048, "feet": 0.3048,
           "foot": 0.3048, "'": 0.3048}
MIN_AREA_M2 = 1.0
TAG_CONFIDENCE = 0.8
INFERRED_CONFIDENCE = 0.4
# Marked crosswalk paint where a crossing node only says it is marked: MUTCD's minimum, two 12 in transverse lines
# 6 ft apart. A mapped zebra or ladder gets 24 in continental bars on 48 in centres, 10 ft long. Priors, not
# measurements.
CROSSWALK_LINE_M = 0.3
CROSSWALK_GAP_M = 1.8
CROSSWALK_BAR_M = 0.6
CROSSWALK_BAR_PITCH_M = 1.2
CROSSWALK_BAR_LENGTH_M = 3.0
LAMP_HEIGHT_M = 9.0
BAR_MARKINGS = {"zebra", "ladder", "ladder:skewed", "ladder:paired"}


def overpass_query(tile: Tile, crs: str) -> str:
    """Highways and parking areas over the tile, as Overpass QL."""
    to_ll = Transformer.from_crs(crs, 4326, always_xy=True).transform
    corners = [to_ll(x, y) for x in (tile.west, tile.east) for y in (tile.south, tile.north)]
    south, north = min(c[1] for c in corners), max(c[1] for c in corners)
    west, east = min(c[0] for c in corners), max(c[0] for c in corners)
    bbox = f"{south:.6f},{west:.6f},{north:.6f},{east:.6f}"
    return (f'[out:json][timeout:90];(way["highway"]({bbox});way["amenity"="parking"]({bbox});'
            f'relation["amenity"="parking"]({bbox});node["highway"="street_lamp"]({bbox}););(._;>;);out body;')


def fetch(tile: Tile, crs: str) -> dict:
    data = urllib.parse.urlencode({"data": overpass_query(tile, crs)}).encode()
    request = urllib.request.Request(OVERPASS, data, {"User-Agent": "envgen (simulation environment generator)"})
    with urllib.request.urlopen(request, timeout=180) as response:
        osm = json.load(response)
    # Overpass reports a timeout or overload as HTTP 200 with partial or no elements and a remark.
    if "runtime error" in osm.get("remark", ""):
        raise ValueError(f"Overpass: {osm['remark']}")
    return osm


def _metres(text: str) -> float | None:
    """An OSM length such as '7', '7.5 m' or '12 ft' in metres; None when it is not a positive length in known units."""
    match = re.fullmatch(r"\s*([0-9]+(?:\.[0-9]+)?)\s*([a-z']*)\s*", text.lower())
    if not match or match[2] not in UNITS_M:
        return None
    value = float(match[1]) * UNITS_M[match[2]]
    return value if math.isfinite(value) and value > 0 else None


def _width(tags: dict) -> tuple[float, str]:
    """A way's width and where it came from: 'tag', 'lanes', 'service' or 'class'."""
    width = _metres(str(tags.get("width", "")))
    if width is not None:
        return width, "tag"
    try:
        lanes = float(tags["lanes"])
        if lanes > 0 and math.isfinite(lanes):
            return lanes * LANE_M, "lanes"
    except (KeyError, ValueError):
        pass
    if tags["highway"] == "service" and tags.get("service") in SERVICE_WIDTHS:
        return SERVICE_WIDTHS[tags["service"]], "service"
    return CLASSES[tags["highway"]][0], "class"


def _simple(polygon: Polygon) -> list[Polygon]:
    """Polygons without holes covering the same ground: an inventory surface is a single ring."""
    if not polygon.interiors:
        return [polygon]
    x = polygon.interiors[0].centroid.x
    _, south, _, north = polygon.bounds
    pieces = split(polygon, LineString([(x, south - 1), (x, north + 1)]))
    return [part for piece in pieces.geoms for part in _simple(piece)]


def inventory(osm: dict, tile: Tile, crs: str) -> tuple[dict, dict]:
    """The streetscape inventory (tile-centred east/north metres) for an Overpass JSON response, and counts."""
    to_site = Transformer.from_crs(4326, crs, always_xy=True).transform
    cx, cy = tile.centre
    half = tile.size_m / 2
    nodes = {e["id"]: to_site(e["lon"], e["lat"]) for e in osm["elements"] if e["type"] == "node"}
    ways = [e for e in osm["elements"] if e["type"] == "way"]

    def local(way):
        return [(nodes[n][0] - cx, nodes[n][1] - cy) for n in way["nodes"] if n in nodes]

    by_id = {way["id"]: way for way in ways}

    def lines(relation, role):
        return [LineString(points) for m in relation["members"]
                if m["type"] == "way" and (m.get("role") or "outer") == role and m["ref"] in by_id
                and len(points := local(by_id[m["ref"]])) >= 2]

    def surface_lot(element):
        # An underground lot is not open ground: the service roads over it stay.
        tags = element.get("tags", {})
        return (tags.get("amenity") == "parking" and tags.get("parking") != "underground"
                and tags.get("location") != "underground")

    areas = [
        Polygon(points).buffer(0)
        for way in ways
        if surface_lot(way) and len(points := local(way)) >= 4
        and way["nodes"][0] == way["nodes"][-1]
    ]
    # Multipolygon lots: outer rings, which may be split over several ways, less their inner rings.
    for relation in (e for e in osm["elements"] if e["type"] == "relation"):
        if not surface_lot(relation):
            continue
        outer = union_all(list(polygonize(lines(relation, "outer"))))
        inner = union_all(list(polygonize(lines(relation, "inner"))))
        areas.append(outer.difference(inner))
    lots = union_all(areas)
    roads = [
        w
        for w in ways
        if w.get("tags", {}).get("highway") in CLASSES
        and w["tags"].get("area") != "yes"
        and w["tags"].get("tunnel") != "yes"
        and w["tags"].get("service") != "parking_aisle"
    ]
    order = list(CLASSES)
    # Major ways first; each later surface gives up what earlier ones cover, so a junction is one material.
    roads.sort(key=lambda w: (order.index(w["tags"]["highway"]), w["id"]))
    ends = defaultdict(list)
    through = set()
    for road in roads:
        ids = road["nodes"]
        through.update(ids[1:-1])
        if len(ids) >= 2:
            for end, near in ((ids[0], ids[1]), (ids[-1], ids[-2])):
                ends[end].append((road, near))
    taken = Polygon()
    tile_box = box(-half, -half, half, half)
    features, widths = [], {"tag": 0, "lanes": 0, "service": 0, "class": 0}
    parking_aisles = sum(w.get("tags", {}).get("service") == "parking_aisle" for w in ways)
    clipped = 0
    for way in roads:
        tags = way["tags"]
        points = local(way)
        if len(points) < 2:
            continue
        width, basis = _width(tags)
        finish = SURFACES.get(tags.get("surface"), CLASSES[tags["highway"]][1])
        shape = LineString(points).buffer(width / 2, cap_style="flat", join_style="mitre", mitre_limit=2.0)
        tapered = False
        for end in (way["nodes"][0], way["nodes"][-1]):
            if basis == "tag" or end in through or len(ends[end]) != 2 or end not in nodes:
                continue
            (a, near), (b, far) = ends[end]
            if a is not way:
                b, near, far = a, far, near
            other_width, _ = _width(b["tags"])
            if b is way or b["tags"]["highway"] != tags["highway"] or other_width <= width or near not in nodes or far not in nodes:
                continue
            # Only a nearly straight continuation, not a turn or an intersection. Use the wider way's end
            # section and taper into the inferred narrow width within the first segment.
            x, y = nodes[end][0] - cx, nodes[end][1] - cy
            dx, dy = nodes[near][0] - nodes[end][0], nodes[near][1] - nodes[end][1]
            fx, fy = nodes[end][0] - nodes[far][0], nodes[end][1] - nodes[far][1]
            length, other_length = math.hypot(dx, dy), math.hypot(fx, fy)
            if min(length, other_length) == 0 or dx*fx + dy*fy < .95*length*other_length:
                continue
            dx, dy, fx, fy = dx/length, dy/length, fx/other_length, fy/other_length
            run = min(length/2, 4*(other_width-width))
            ex, ey = x+dx*run, y+dy*run
            shape = shape.union(Polygon([(x-fy*other_width/2, y+fx*other_width/2),
                                         (x+fy*other_width/2, y-fx*other_width/2),
                                         (ex+dy*width/2, ey-dx*width/2), (ex-dy*width/2, ey+dx*width/2)]))
            tapered = True
        shape = shape.intersection(tile_box)
        if tags["highway"] == "service" and not lots.is_empty and shape.intersects(lots):
            shape = shape.difference(lots)
            clipped += 1
        shape, taken = shape.difference(taken), taken.union(shape)
        parts = [shape] if shape.geom_type == "Polygon" else [g for g in getattr(shape, "geoms", []) if g.geom_type == "Polygon"]
        pieces = [p for part in parts for p in _simple(part) if p.area >= MIN_AREA_M2]
        if not pieces:
            continue
        widths[basis] += 1
        source = f"width {width:g} m " + {
            "tag": "from its OSM width tag",
            "lanes": f"inferred from lanes={tags.get('lanes')} at {LANE_M:g} m a lane",
            "service": f"inferred from the service={tags.get('service')} default",
            "class": f"inferred from the highway={tags['highway']} class default",
        }[basis]
        if tapered:
            source += "; transition to a wider continuation inferred, length up to four times the width change"
        for index, piece in enumerate(pieces):
            ring = [[round(min(max(x, -half), half), 3), round(min(max(y, -half), half), 3)]
                    for x, y in list(piece.simplify(0.05).exterior.coords)[:-1]]
            features.append(
                {
                    "id": f"osm-way-{way['id']}-{index}",
                    "type": "surface",
                    "material": finish,
                    "ring": ring,
                    "confidence": TAG_CONFIDENCE if basis == "tag" else INFERRED_CONFIDENCE,
                    "evidence": f"OpenStreetMap way {way['id']} centreline, highway={tags['highway']}; {source}",
                }
            )
    crosswalks = 0
    node_tags = {e["id"]: e.get("tags", {}) for e in osm["elements"] if e["type"] == "node"}
    for ident, node_tag in node_tags.items():
        markings = node_tag.get("crossing:markings") or ("zebra" if node_tag.get("crossing") == "zebra" else
                                                         "yes" if node_tag.get("crossing") == "marked" else "no")
        if node_tag.get("highway") != "crossing" or markings == "no" or ident not in nodes:
            continue
        # The crossing paints across the most major carriageway through the node, at that way's width.
        road = next((w for w in roads if CLASSES[w["tags"]["highway"]][1] == "asphalt" and ident in w["nodes"]), None)
        if road is None:
            continue
        ids = road["nodes"]
        i = ids.index(ident)
        a, b = nodes.get(ids[max(i - 1, 0)]), nodes.get(ids[min(i + 1, len(ids) - 1)])
        if a is None or b is None or a == b:
            continue
        length = math.hypot(b[0] - a[0], b[1] - a[1])
        ux, uy = (b[0] - a[0]) / length, (b[1] - a[1]) / length
        x, y = nodes[ident][0] - cx, nodes[ident][1] - cy
        width, _ = _width(road["tags"])
        half_road = width / 2
        if markings in BAR_MARKINGS:
            count = max(1, int(width // CROSSWALK_BAR_PITCH_M))
            offsets = [(k - (count - 1) / 2) * CROSSWALK_BAR_PITCH_M for k in range(count)]
            # Bars run along the road, spread across it.
            stripes = [((x - uy*o - ux*CROSSWALK_BAR_LENGTH_M/2, y + ux*o - uy*CROSSWALK_BAR_LENGTH_M/2),
                        (x - uy*o + ux*CROSSWALK_BAR_LENGTH_M/2, y + ux*o + uy*CROSSWALK_BAR_LENGTH_M/2)) for o in offsets]
            stripe_width, style = CROSSWALK_BAR_M, f"crossing:markings={markings}: continental bars"
        else:
            offsets = [-(CROSSWALK_GAP_M + CROSSWALK_LINE_M) / 2, (CROSSWALK_GAP_M + CROSSWALK_LINE_M) / 2]
            stripes = [((x + ux*o + uy*half_road, y + uy*o - ux*half_road),
                        (x + ux*o - uy*half_road, y + uy*o + ux*half_road)) for o in offsets]
            stripe_width = CROSSWALK_LINE_M
            style = (f"crossing:markings={markings}; style not mapped, two transverse lines inferred"
                     if markings == "yes" else f"crossing:markings={markings}: two transverse lines")
        if not all(abs(c) <= half for stripe in stripes for point in stripe for c in point):
            continue
        for k, (p, q) in enumerate(stripes):
            features.append({"id": f"osm-crossing-{ident}-{k}", "type": "line", "material": "paint_white",
                             "width_m": stripe_width, "points": [[round(c, 3) for c in p], [round(c, 3) for c in q]],
                             "confidence": INFERRED_CONFIDENCE,
                             "evidence": f"OpenStreetMap crossing node {ident} on way {road['id']}, {style}; "
                             f"across the inferred {width:g} m carriageway, dimensions are MUTCD priors"})
        crosswalks += 1
    for ident, node_tag in node_tags.items():
        if node_tag.get("highway") != "street_lamp" or ident not in nodes:
            continue
        x, y = nodes[ident][0] - cx, nodes[ident][1] - cy
        if max(abs(x), abs(y)) > half:
            continue
        height = _metres(str(node_tag.get("height", "")))
        features.append({"id": f"osm-lamp-{ident}", "type": "light_pole", "point": [round(x, 3), round(y, 3)],
                         "height_m": height or LAMP_HEIGHT_M, "heading_deg": 0, "arms": 2,
                         "confidence": TAG_CONFIDENCE if height else INFERRED_CONFIDENCE,
                         "evidence": f"OpenStreetMap street lamp node {ident}; height "
                         + ("from its height tag" if height else f"{LAMP_HEIGHT_M:g} m prior")})
    # The mapped boundary limits where to interpret photo features as lot paint or planted islands. It is not
    # itself a paved polygon: never paint over an island, lot entrance or a road crossing the lot.
    parking = lots.intersection(tile_box).difference(taken)
    polygons = [parking] if parking.geom_type == "Polygon" else getattr(parking, "geoms", [])
    for part in polygons:
        if part.geom_type != "Polygon" or part.area < MIN_AREA_M2:
            continue
        for piece in _simple(part):
            if piece.area >= MIN_AREA_M2:
                features.append({"id": f"osm-parking-area-{len(features)}", "type": "parking_area",
                                 "ring": list(map(list, piece.exterior.coords[:-1])), "confidence": TAG_CONFIDENCE,
                                 "evidence": "OpenStreetMap surface parking outline, holes and crossing roads excluded"})
    stamp = osm.get("osm3s", {}).get("timestamp_osm_base", "unknown")
    summary = {"widths": widths, "parking_aisles_dropped": parking_aisles, "service_roads_cut_by_lots": clipped,
               "marked_crossings": crosswalks}
    return {
        "schema_version": 1,
        "coordinate_frame": "tile_centred_east_north_m",
        "source": {
            "name": "OpenStreetMap highways. Centrelines are mapped; widths are OSM width tags where present, otherwise "
            "inferred from lanes, service type or class defaults, not measured. Parking aisles left out; service "
            "roads cut out of parking areas.",
            "license": "ODbL 1.0, attribution OpenStreetMap contributors",
            "date": f"database {stamp}",
        },
        "features": features,
    }, summary
