"""Compare fragment extraction on a disclosed synthetic 3/7 development grid."""
import argparse
from collections import Counter
from hashlib import sha256
import importlib.util
from itertools import product
import json
from pathlib import Path

import cv2
import numpy as np

from test_printed_tuplets import crossed_digits
from printed_tuplets import read_tuplet_marks


def extractor(path):
    spec = importlib.util.spec_from_file_location('fragment_baseline', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.read_tuplet_marks


def status(number, marks):
    if not marks:
        return 'abstained'
    return 'correct' if [mark['number'] for mark in marks] == [number] else 'wrong'


def run(baseline, out):
    cv2.setNumThreads(1)
    readers = {'before': extractor(baseline), 'after': read_tuplet_marks}
    sources = Path(__file__).resolve().parents[1]/'web/src/py'
    paths = {'before': baseline, 'after': sources/'printed_tuplets.py',
             'classifier': sources/'tuplet_classifier.json', 'templates': sources/'tuplet_templates.json'}
    cases = []
    for number, style, dpi, skew, thickness, fraction in product(
        (3, 7), (0, -1), (150, 200, 250), (0, -.3, .3, -.6, .6, -1, 1), (3, 4), (.35, .45, .55)
    ):
        raster, boxes = crossed_digits((number,), style, dpi, skew, thickness, fraction)
        readings = {key: read(raster, boxes) for key, read in readers.items()}
        cases.append({
            'number': number, 'font': 'Bravura' if style == 0 else 'Leipzig',
            'dpi': dpi, 'skewDegrees': skew, 'ruleWidth': thickness, 'lineAtGlyphFraction': fraction,
            'rasterSha256': sha256(raster.tobytes()).hexdigest(), 'staffBoxes': boxes, 'readings': readings,
        })
    summary = {
        number: {
            label: dict(Counter(status(number, case['readings'][label]) for case in cases if case['number'] == number))
            for label in readers
        } for number in (3, 7)
    }
    result = {
        'scope': 'synthetic developer glyph extraction, not whole-score or independent evaluation',
        'numpyVersion': np.__version__, 'openCVVersion': cv2.__version__,
        'sourceSha256': {key: sha256(path.read_bytes()).hexdigest() for key, path in paths.items()},
        'summary': summary, 'cases': cases,
    }
    out.write_text(json.dumps(result, indent=2)+'\n')
    print(json.dumps(summary, indent=2))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--baseline', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    run(args.baseline, args.out)
