"""OpenStreetMap roads to a streetscape inventory: widths, provenance, parking aisles and parking areas."""

import pytest
from pyproj import Transformer
from shapely.geometry import Polygon

from envgen import roads
from envgen.site import Tile
from envgen.streetscape import load_inventory

CRS = "EPSG:32615"
# Arbitrary origin; the inventory must come out tile-centred.
TILE = Tile(500000, 4200000, 1, 504)
TO_LL = Transformer.from_crs(CRS, 4326, always_xy=True).transform


class Osm:
    def __init__(self):
        self.elements, self.next = [], 1

    def node(self, east, north):
        cx, cy = TILE.centre
        lon, lat = TO_LL(cx + east, cy + north)
        self.elements.append({"type": "node", "id": self.next, "lon": lon, "lat": lat})
        self.next += 1
        return self.next - 1

    def way(self, points, closed=False, **tags):
        ids = [self.node(*p) for p in points]
        ident = 1000 + self.next
        self.next += 1
        self.elements.append({"type": "way", "id": ident, "nodes": ids + ids[:1] if closed else ids, "tags": tags})
        return ident

    def relation(self, members, **tags):
        ident = 9000 + self.next
        self.next += 1
        self.elements.append({"type": "relation", "id": ident, "tags": tags,
                              "members": [{"type": "way", "ref": ref, "role": role} for ref, role in members]})

    def json(self):
        return {"osm3s": {"timestamp_osm_base": "2026-12-01T00:00:00Z"}, "elements": self.elements}


def surfaces(osm, way):
    found, _ = roads.inventory(osm.json(), TILE, CRS)
    return [f for f in found["features"] if f["id"].startswith(f"osm-way-{way}-")]


def area(features):
    return sum(Polygon(f["ring"]).area for f in features)


@pytest.mark.parametrize(
    ("tags", "width", "basis"),
    [
        ({"highway": "residential", "width": "12 m"}, 12.0, "OSM width tag"),
        ({"highway": "residential", "width": "12 ft"}, 3.6576, "OSM width tag"),
        ({"highway": "residential", "width": "wide"}, 7.0, "inferred from the highway=residential class default"),
        ({"highway": "residential", "width": "0"}, 7.0, "inferred from the highway=residential class default"),
        ({"highway": "residential", "lanes": "3"}, 10.5, "inferred from lanes=3"),
        ({"highway": "residential"}, 7.0, "inferred from the highway=residential class default"),
        ({"highway": "service", "service": "driveway"}, 3.0, "inferred from the service=driveway default"),
        ({"highway": "service", "service": "alley"}, 3.5, "inferred from the service=alley default"),
        ({"highway": "service"}, 4.5, "inferred from the highway=service class default"),
    ],
)
def test_width_comes_from_tag_then_lanes_then_service_then_class(tags, width, basis):
    osm = Osm()
    way = osm.way([(-100, 10), (100, 10)], **tags)
    [road] = surfaces(osm, way)
    # 200 m long; projection distortion near the zone's middle is well under a percent.
    assert area([road]) == pytest.approx(200 * width, rel=0.01)
    assert basis in road["evidence"]
    assert road["confidence"] == (roads.INFERRED_CONFIDENCE if "inferred" in basis else roads.TAG_CONFIDENCE)


def test_parking_aisles_are_dropped_and_counted():
    osm = Osm()
    aisle = osm.way([(-50, 0), (50, 0)], highway="service", service="parking_aisle")
    street = osm.way([(-50, 40), (50, 40)], highway="residential")
    found, summary = roads.inventory(osm.json(), TILE, CRS)
    ids = {f["id"].rsplit("-", 1)[0] for f in found["features"]}
    assert ids == {f"osm-way-{street}"}
    assert summary["parking_aisles_dropped"] == 1
    assert aisle


def test_inferred_lane_drop_tapers_without_changing_the_rest_of_the_road():
    osm = Osm()
    osm.way([(-80, 0), (0, 0)], highway="tertiary", lanes="2")
    join = osm.elements[-1]["nodes"][-1]
    # The ways run in opposite directions and meet at their last node.
    narrow = osm.way([(90, 0), (0, 0)], highway="tertiary", lanes="1")
    osm.elements[-1]["nodes"][-1] = join
    [road] = surfaces(osm, narrow)
    from shapely.geometry import LineString

    shape = Polygon(road["ring"])
    assert shape.intersection(LineString([(7, -5), (7, 5)])).length == pytest.approx(5.25, abs=.01)
    assert shape.intersection(LineString([(20, -5), (20, 5)])).length == pytest.approx(3.5, abs=.01)
    assert "transition" in road["evidence"]


def test_service_roads_are_cut_out_of_parking_areas_but_streets_are_not():
    osm = Osm()
    osm.way([(0, -30), (60, -30), (60, 30), (0, 30)], closed=True, amenity="parking")
    service = osm.way([(-60, 0), (60, 0)], highway="service")
    street = osm.way([(-60, 10), (60, 10)], highway="residential")
    kept = surfaces(osm, service)
    # Only the 60 m west of the lot remains of a 120 m, 4.5 m wide service road.
    assert area(kept) == pytest.approx(60 * 4.5, rel=0.02)
    assert all(max(x for x, _ in f["ring"]) <= 0.1 for f in kept)
    # A public street through a lot keeps its full length.
    assert area(surfaces(osm, street)) == pytest.approx(120 * 7.0, rel=0.02)


def test_a_lot_inside_a_road_leaves_rings_without_holes():
    osm = Osm()
    osm.way([(-2, -2), (2, -2), (2, 2), (-2, 2)], closed=True, amenity="parking")
    way = osm.way([(-40, 0), (40, 0)], highway="service", width="20")
    pieces = surfaces(osm, way)
    assert len(pieces) >= 2
    assert area(pieces) == pytest.approx(80 * 20 - 16, rel=0.02)


def test_output_is_a_valid_tile_clipped_inventory(tmp_path):
    osm = Osm()
    osm.way([(-400, 0), (503.5, 0), (600, 0)], highway="primary")
    # A marked crossing whose paint would reach past the tile edge is left out rather than failing the build.
    edge = osm.elements[-1]["nodes"][1]
    next(e for e in osm.elements if e["id"] == edge)["tags"] = {"highway": "crossing", "crossing:markings": "yes"}
    osm.way([(0, -20), (0, 20)], highway="footway", surface="gravel")
    found, summary = roads.inventory(osm.json(), TILE, CRS)
    assert summary["marked_crossings"] == 0
    path = tmp_path / "roads.json"
    import json

    path.write_text(json.dumps(found))
    loaded = load_inventory(path, TILE)
    half = TILE.size_m / 2
    assert all(abs(c) <= half for f in loaded.features for p in f["ring"] for c in p)
    assert {f["material"] for f in loaded.features} == {"asphalt", "gravel"}
    assert "inferred" in found["source"]["name"]


def test_a_junction_is_one_material_and_the_street_keeps_its_area():
    osm = Osm()
    street = osm.way([(-100, 0), (100, 0)], highway="residential")
    walk = osm.way([(0, -50), (0, 50)], highway="footway")
    found, _ = roads.inventory(osm.json(), TILE, CRS)
    polygons = [Polygon(f["ring"]) for f in found["features"]]
    overlap = sum(a.intersection(b).area for i, a in enumerate(polygons) for b in polygons[i + 1:])
    assert overlap < 0.01
    assert area(surfaces(osm, street)) == pytest.approx(200 * 7.0, rel=0.01)
    # The footway loses the 7 m it would have shared with the street.
    assert area(surfaces(osm, walk)) == pytest.approx((100 - 7.0) * 1.8, rel=0.02)


def test_multipolygon_lots_cut_service_roads_except_inside_their_holes():
    osm = Osm()
    # The outer ring is split over two ways; the hole is an island of grass the road crosses.
    north = osm.way([(0, -30), (0, 30), (60, 30), (60, -30)])
    south = osm.way([(60, -30), (0, -30)])
    hole = osm.way([(20, -5), (40, -5), (40, 5), (20, 5)], closed=True)
    # Overpass gives a member without a role as "", which counts as outer.
    osm.relation([(north, "outer"), (south, ""), (hole, "inner")], type="multipolygon", amenity="parking")
    service = osm.way([(-60, 0), (60, 0)], highway="service")
    assert area(surfaces(osm, service)) == pytest.approx((60 + 20) * 4.5, rel=0.03)


@pytest.mark.parametrize("tags", [{"parking": "underground"}, {"location": "underground"}])
def test_an_underground_lot_leaves_the_service_road_over_it(tags):
    osm = Osm()
    osm.way([(0, -30), (60, -30), (60, 30), (0, 30)], closed=True, amenity="parking", **tags)
    service = osm.way([(-60, 0), (60, 0)], highway="service")
    assert area(surfaces(osm, service)) == pytest.approx(120 * 4.5, rel=0.02)


def test_an_overpass_runtime_error_fails_instead_of_returning_an_empty_inventory(monkeypatch):
    body = b'{"elements": [], "remark": "runtime error: Query timed out in \\"query\\" at line 1 after 90 seconds."}'
    monkeypatch.setattr(roads.urllib.request, "urlopen", lambda *a, **k: __import__("io").BytesIO(body))
    with pytest.raises(ValueError, match="runtime error"):
        roads.fetch(TILE, CRS)


@pytest.mark.parametrize(
    ("tags", "bars"),
    [
        ({"crossing:markings": "yes"}, False),
        ({"crossing": "marked"}, False),
        ({"crossing:markings": "zebra"}, True),
        ({"crossing:markings": "no", "crossing": "marked"}, None),
        ({"crossing": "uncontrolled"}, None),
        ({}, None),
    ],
)
def test_only_crossings_mapped_as_marked_are_painted_across_the_carriageway(tags, bars):
    osm = Osm()
    # A north-south street crossed by an east-west footway at a shared node 10 m north of the centre.
    osm.way([(0, -50), (0, 10), (0, 50)], highway="residential")
    node = osm.elements[-1]["nodes"][1]
    osm.way([(-20, 10), (0, 10), (20, 10)], highway="footway", footway="crossing")
    osm.elements[-1]["nodes"][1] = node
    next(e for e in osm.elements if e["id"] == node)["tags"] = {"highway": "crossing", **tags}
    found, summary = roads.inventory(osm.json(), TILE, CRS)
    lines = [f for f in found["features"] if f["type"] == "line"]
    assert summary["marked_crossings"] == (0 if bars is None else 1)
    if bars is None:
        assert not lines
        return
    assert {f["material"] for f in lines} == {"paint_white"}
    xs = sorted(x for f in lines for x, _ in f["points"])
    ys = sorted(y for f in lines for _, y in f["points"])
    if bars:
        # Five 3 m bars along the 7 m street on 1.2 m centres, spread across it.
        assert {f["width_m"] for f in lines} == {roads.CROSSWALK_BAR_M}
        assert xs == pytest.approx([-2.4, -2.4, -1.2, -1.2, 0, 0, 1.2, 1.2, 2.4, 2.4], abs=.05)
        assert ys[:5] == pytest.approx([8.5] * 5, abs=.05) and ys[5:] == pytest.approx([11.5] * 5, abs=.05)
    else:
        # Two transverse lines spanning the street's 7 m, 2.1 m apart around the node.
        assert {f["width_m"] for f in lines} == {roads.CROSSWALK_LINE_M}
        assert xs == pytest.approx([-3.5, -3.5, 3.5, 3.5], abs=.05)
        assert ys == pytest.approx([8.95, 8.95, 11.05, 11.05], abs=.05)
