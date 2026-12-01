"""Meter reader controls authored for development, outside the held-out corpus."""
from pathlib import Path
import sys
import unittest

import cv2

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'web/src/py'))
from score_numbers import read_meters


class PrintedMeterTests(unittest.TestCase):
    def read(self, name):
        path = ROOT / 'bench/fixtures' / f'{name}.png'
        image = cv2.imread(str(path), cv2.IMREAD_GRAYSCALE)
        self.assertIsNotNone(image, path)
        height, width = image.shape
        return sorted(read_meters(image, [(0, 0, width, height - 1)]), key=lambda mark: mark['x'])

    def test_recovers_low_margin_six_eight_and_preserves_later_three_eight(self):
        marks = self.read('meter-six-eight-to-three-eight')
        self.assertEqual([(mark['numerator'], mark['denominator']) for mark in marks], [(6, 8), (3, 8)])
        self.assertLess(marks[0]['margin'], .04)
        self.assertGreaterEqual(marks[0]['centeredMargin'], .04)
        self.assertNotIn('centeredScore', marks[1])

    def test_confirms_genuine_three_eight_under_blur(self):
        marks = self.read('meter-three-eight-blurred')
        self.assertEqual([(mark['numerator'], mark['denominator']) for mark in marks], [(3, 8)])

    def test_notes_and_staff_lines_are_not_a_meter(self):
        self.assertEqual(self.read('meter-no-print'), [])


if __name__ == '__main__':
    unittest.main()
