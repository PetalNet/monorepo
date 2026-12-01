"""Build an environment or preflight its local survey inputs."""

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
    build_parser.add_argument("--internal-build", action="store_true", help="allow restricted sources; never package this level for distribution")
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
    args = parser.parse_args(argv)

    try:
        if args.command == "survey-intake":
            from .survey_intake import validate_survey

            print(json.dumps(validate_survey(args.site, args.check_points), indent=2, allow_nan=False))
            return 0
        from .build import build

        manifest = build(args.site, args.out, args.cache, internal_build=args.internal_build)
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
