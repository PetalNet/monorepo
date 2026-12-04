"""Build an environment, report coverage, preflight survey inputs, or write an OSM road inventory."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from .site import SiteError


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="envgen", description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    build_parser = commands.add_parser("build", help="run every stage for a site and write build.json")
    build_parser.add_argument("site", type=Path, help="path to site.json")
    build_parser.add_argument("--out", type=Path, required=True, help="directory for build artifacts")
    build_parser.add_argument("--cache", type=Path, help="directory for fetched sources (default: OUT/cache)")
    build_parser.add_argument(
        "--lot-dressing", choices=("none", "evidence", "rule", "invented"), default="invented",
        help="parking lot props to add: evidence only, plus rule-based fill, plus invented clutter (default)")
    build_parser.add_argument("--internal-build", action="store_true", help="allow restricted sources; never package this level for distribution")
    coverage = commands.add_parser("coverage", help="write a per-cell JSON inventory to stdout")
    coverage.add_argument("catalog", type=Path, help="local source records grouped by role")
    coverage.add_argument("grid", type=Path, help="JSON with crs, side_m and tiles (projected [west, south] pairs)")
    coverage.add_argument("--internal-build", action="store_true", help="include approved sources restricted to private work")
    intake_parser = commands.add_parser(
        "survey-intake", help="check local survey inputs before building",
        description="Check local, north-up survey rasters in the site's projected metre CRS without running the build. "
        "In sources.survey, declare date (YYYY-MM-DD), license, attribution, height_unit ('m') and vertical_datum.",
    )
    intake_parser.add_argument("site", type=Path, help="path to site.json")
    intake_parser.add_argument(
        "--check-points", type=Path,
        help="JSON object with source, method, used_for_fit (false), crs, vertical_datum, height_unit ('m') "
        "and points (at least two objects with id, easting, northing and elevation_m)",
    )
    roads_parser = commands.add_parser("roads", help="write a streetscape inventory of OpenStreetMap roads for a site")
    roads_parser.add_argument("site", type=Path, help="path to site.json")
    roads_parser.add_argument("--out", type=Path, required=True, help="inventory to write, for sources.streetscape")
    roads_parser.add_argument("--osm", type=Path, help="Overpass JSON to read; fetched and saved here when missing")
    args = parser.parse_args(argv)

    if args.command == "roads":
        from . import roads
        from .site import load_site

        try:
            site = load_site(args.site)
            if args.osm and args.osm.is_file():
                osm = json.loads(args.osm.read_text())
            else:
                osm = roads.fetch(site.tile, site.crs)
                if args.osm:
                    args.osm.write_text(json.dumps(osm))
            found, summary = roads.inventory(osm, site.tile, site.crs)
        except (SiteError, OSError, ValueError) as error:
            print(f"envgen: {error}", file=sys.stderr)
            return 1
        args.out.write_text(json.dumps(found, separators=(",", ":")) + "\n")
        print(f"wrote {args.out}: {len(found['features'])} road surfaces; {json.dumps(summary)}")
        return 0

    if args.command == "coverage":
        from .catalog import coverage_report

        try:
            report = coverage_report(args.catalog, json.loads(args.grid.read_text()), internal_build=args.internal_build)
        except (KeyError, ValueError, TypeError, OSError, RuntimeError) as error:
            print(f"envgen: invalid coverage input: {error}", file=sys.stderr)
            return 1
        print(json.dumps(report, indent=2))
        return 0
    try:
        if args.command == "survey-intake":
            from .survey_intake import validate_survey

            print(json.dumps(validate_survey(args.site, args.check_points), indent=2, allow_nan=False))
            return 0
        from .build import build

        manifest = build(args.site, args.out, args.cache, internal_build=args.internal_build,
                         lot_dressing=args.lot_dressing)
    except (SiteError, FileNotFoundError, RuntimeError) as error:
        print(f"envgen: {error}", file=sys.stderr)
        return 1
    landscape = manifest["landscape"]
    fetched = sum(source["bytes_fetched"] for source in manifest["sources"].values())
    print(f"wrote {args.out / 'build.json'}")
    print(
        f"landscape {landscape['vertices']}x{landscape['vertices']} vertices, relief {landscape['max_m'] - landscape['min_m']:.1f} m"
    )
    print(f"fetched {fetched / 1e6:.1f} MB; stages reused: {', '.join(manifest['stages_reused']) or 'none'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
