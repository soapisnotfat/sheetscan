"""Sheet-music pages -> MusicXML. Runs unchanged natively (bench) and in Pyodide (browser).

Recognition is homr (staff detection + transformer); this module drives it page by
page and adds what homr lacks: octave clefs.
"""
import itertools
import copy
import json
import re
import sys
import types
import xml.etree.ElementTree as ET
from bisect import bisect_left, bisect_right
from fractions import Fraction

import cv2
import numpy as np
from score_numbers import read_meters, rest_number_box, read_forward_repeats, read_multirest_regions
from printed_tuplets import read_tuplet_marks, tuplet_candidates, apply_tuplet
from accidental_glyphs import read_accidentals
from beam_evidence import read_beam_groups
from source_beams import apply_source_beams
from source_curves import read_grace_slur, read_ordinary_curve
from staff_coverage import choose_staff_region
import source_rhythm

# homr imports these at module level but only uses them for downloads, PDF
# rendering and title OCR, none of which this pipeline calls.
for _name, _attrs in (("requests", {}), ("pypdfium2", {}), ("rapidocr", {"RapidOCR": None})):
    try:
        __import__(_name)
    except ImportError:
        _mod = types.ModuleType(_name)
        _mod.__dict__.update(_attrs)
        sys.modules[_name] = _mod

from homr import main as homr_main  # noqa: E402
from homr import music_xml_generator, staff_parsing  # noqa: E402
from homr.main import ProcessingConfig, detect_staffs_in_image  # noqa: E402
from homr.model import MultiStaff  # noqa: E402
from homr.music_xml_generator import XmlGeneratorArguments  # noqa: E402
from homr.system_repair import repair_systems  # noqa: E402
from homr.transformer import vocabulary  # noqa: E402
from homr.transformer.configs import Config  # noqa: E402
from homr.triplet_restoration import _as_triplet  # noqa: E402

_CONFIG = ProcessingConfig(
    enable_debug=False, enable_cache=False, write_staff_positions=False,
    read_staff_positions=False, selected_staff=-1, transformer_use_gpu=False,
    segnet_use_gpu=False, coreml_encoder=False, title_detection=False,
)
_TRANSFORMER = Config()
_TRANSFORMER.use_gpu_inference = False
_TRANSFORMER.use_coreml_encoder = False
_page_sources = []
_rest_records = []
_number_reader = None
_coordinate_audit = []
_raw_heads = []
_coverage_context = None
_coverage_audit = []
_source_rhythm_context = None
_source_rhythm_enabled = False


_predict_symbols_coverage_base = homr_main.predict_symbols
def _predict_symbols_with_raw_heads(debug, predictions):
    global _raw_heads
    result = _predict_symbols_coverage_base(debug, predictions)
    _raw_heads = [{'center': [float(v) for v in head.center],
                   'size': [float(v) for v in head.size]} for head in result.noteheads]
    return result


_calculate_region_coverage_base = staff_parsing._calculate_region
def _calculate_region_with_coverage(staff, regions):
    box = _calculate_region_coverage_base(staff, regions)
    if _coverage_context is None:
        return box
    image, staffs = _coverage_context
    grid = [{'x': float(point.x), 'y': [float(v) for v in point.y]} for point in staff.grid]
    neighbours = [{'top': min(float(point.y[0]) for point in other.grid),
                   'bottom': max(float(point.y[-1]) for point in other.grid)}
                  for other in staffs if other is not staff]
    decision = choose_staff_region(image, box, grid, _raw_heads, neighbours=neighbours)
    if decision['changed']:
        _coverage_audit.append({'originalBox': [int(v) for v in box], **decision})
    return np.asarray(decision['box'], dtype=box.dtype)


homr_main.predict_symbols = _predict_symbols_with_raw_heads
staff_parsing._calculate_region = _calculate_region_with_coverage


def _reassociate_note_coordinates(result, staff, transform=lambda point: point):
    """Replace unreliable attention points only with an unambiguous head match.

    Musical order and pitch stay untouched. A monotone complete sequence of
    decoded diatonic pitches must match segmented head positions with one fixed
    clef offset. Long sequences tolerate at most 5% pitch disagreement (capped
    at two) while preserving those decoded pitches. At most two surplus detector
    heads may be skipped. Chords, missing heads and duplicate matches abstain.
    """
    if staff.is_grandstaff or any(s.rhythm.startswith('chord') for s in result):
        return None
    decoded = [s for s in result if s.rhythm.startswith('note_')]
    heads = sorted(staff.get_notes(), key=lambda note: note.center[0])
    if not decoded or not 0 <= len(heads)-len(decoded) <= 2:
        return None
    pitches = []
    for symbol in decoded:
        match = re.fullmatch(r'([A-G])(-?\d+)', symbol.pitch)
        if match is None:
            return None
        pitches.append(int(match[2])*7+'CDEFGAB'.index(match[1]))
    surplus = len(heads)-len(decoded)
    offsets = {pitches[0]-head.position for head in heads[:surplus+1]}
    matches = []
    for offset in offsets:
        n, m, infinite = len(decoded), len(heads), len(decoded)+1
        before = np.full((n+1, m+1), infinite, np.int32)
        before[0, 0] = 0
        for i in range(n+1):
            for j in range(m):
                before[i, j+1] = min(before[i, j+1], before[i, j])
                if i < n:
                    error = pitches[i]-heads[j].position != offset
                    before[i+1, j+1] = min(before[i+1, j+1], before[i, j]+error)
        after = np.full((n+1, m+1), infinite, np.int32)
        after[n] = 0
        for i in range(n-1, -1, -1):
            for j in range(m-1, -1, -1):
                error = pitches[i]-heads[j].position != offset
                after[i, j] = min(after[i, j+1], error+after[i+1, j+1])
        matches.append((int(before[n, m]), offset, before, after))
    matches.sort(key=lambda item: item[0])
    if (not matches or matches[0][0] > min(2, len(decoded)//20)
            or len(matches) > 1 and matches[0][0] == matches[1][0]):
        return None
    disagreements, offset, before, after = matches[0]
    indices = {}
    for i in range(len(decoded)):
        choices = [j for j in range(len(heads)) if before[i, j]+after[i+1, j+1]
                   + (pitches[i]-heads[j].position != offset) == disagreements]
        if len(choices) == 1:
            indices[i] = choices[0]
    close = set()
    for (i, a), (k, b) in zip(list(indices.items()), list(indices.items())[1:]):
        if heads[b].center[0]-heads[a].center[0] < .3*staff.average_unit_size:
            close.update((i, k))
    indices = {i: j for i, j in indices.items() if i not in close}
    if len(indices)*5 < len(decoded)*4:
        return None
    changes = []
    for i, index in indices.items():
        symbol = decoded[i]
        old = symbol.image_coordinates
        new = transform(heads[index].center)
        symbol.image_coordinates = new
        changes.append({'pitch': symbol.pitch, 'rhythm': symbol.rhythm,
                        'attention': [round(float(v), 2) for v in old] if old is not None else None,
                        'head': [round(float(v), 2) for v in new]})
    return {'kind': 'unique-monotone-notehead-match', 'diatonicOffset': offset,
            'pitchDisagreements': disagreements,
            'stableAssociations': len(indices), 'ambiguousNotesUnchanged': len(decoded)-len(indices),
            'decodedNotes': len(decoded), 'detectedHeads': len(heads), 'notes': changes}


_parse_staff_image_geometry_base = staff_parsing.parse_staff_image
def _parse_staff_image_with_geometry(debug, index, staff, image, regions, config, page_to_input_image=lambda p: p):
    result = _parse_staff_image_geometry_base(debug, index, staff, image, regions, config, page_to_input_image)
    if _source_rhythm_context is not None:
        source_rhythm.mark_staff(result, staff, _source_rhythm_context)
    audit = _reassociate_note_coordinates(result, staff, page_to_input_image)
    if audit:
        _coordinate_audit.append({'staffIndex': index, **audit})
    return result


staff_parsing.parse_staff_image = _parse_staff_image_with_geometry


_clean_up_voice_source_base = staff_parsing._clean_up_voice
def _clean_up_voice_with_source_rhythm(symbols):
    if _source_rhythm_context is not None:
        symbols = source_rhythm.constrain(symbols, _source_rhythm_context)
    return _clean_up_voice_source_base(symbols)


staff_parsing._clean_up_voice = _clean_up_voice_with_source_rhythm


class NonMusicPage(ValueError):
    """A page with no usable music staff; distinct from recognition failures."""


def _has_printed_staff(image, rows):
    """Require a supported five-line pattern, not a small piece of a QR code.

    Compare ink along the detected lines with ink halfway between them. Work in
    the detector's coordinates and sample its grid so rotation/curvature is kept.
    A real page of rests is valid: this does not require any pitched notes.
    """
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY) if image.ndim == 3 else image
    height, width = gray.shape
    for row in rows:
        for staff in row.staffs:
            for k in range(0, len(staff.grid[0].y) - 4, 5):
                points = [p for p in staff.grid if len(p.y) >= k + 5]
                unit = float(np.median([(p.y[k + 4] - p.y[k]) / 4 for p in points]))
                if unit <= 0 or points[-1].x - points[0].x < 8 * unit:
                    continue
                line_hits, gap_hits = [], []
                tolerance = max(1, round(unit * 0.12))
                for point in points:
                    x = round(point.x)
                    if not 0 <= x < width:
                        continue
                    lines = point.y[k:k + 5]
                    for y in lines:
                        a, b = max(0, round(y) - tolerance), min(height, round(y) + tolerance + 1)
                        if b > a:
                            line_hits.append(gray[a:b, x].min() < 150)
                    for y in [(a + b) / 2 for a, b in zip(lines, lines[1:])]:
                        a, b = max(0, round(y) - tolerance), min(height, round(y) + tolerance + 1)
                        if b > a:
                            gap_hits.append(gray[a:b, x].min() < 150)
                if line_hits and gap_hits:
                    line_ink, gap_ink = float(np.mean(line_hits)), float(np.mean(gap_hits))
                    if line_ink >= 0.55 and line_ink - gap_ink >= 0.25:
                        return True
    return False


def _merge_pages(scores):
    """Join equivalent part lists without discarding a new part or its attributes.

    When part identity is ambiguous, fail visibly instead of dropping voices.
    Preserve each page's divisions/key/time/clef changes, including multiple
    attributes elements in one measure. They are legal MusicXML.
    """
    if not scores:
        raise ValueError("No music found on any page")
    merged = copy.deepcopy(scores[0])
    main = merged.findall("part")
    expected_ids = [p.get("id") for p in main]
    before_notes = sum(len(s.findall(".//note")) for s in scores)
    for score in scores[1:]:
        incoming = score.findall("part")
        if [p.get("id") for p in incoming] != expected_ids:
            raise ValueError("Part structure changes between pages; confirm the part mapping before merging")
        for target, source in zip(main, incoming):
            target.extend(copy.deepcopy(source.findall("measure")))
    for part in main:
        for number, measure in enumerate(part.findall("measure"), 1):
            measure.set("number", str(number))
    if len(merged.findall(".//note")) != before_notes:
        raise ValueError("Page merge lost notes or rests")
    return merged


def _first_time_is_inferred(voice):
    for symbol in voice:
        if symbol.rhythm.startswith("timeSignature"):
            return False
        if "barline" in symbol.rhythm or symbol.rhythm.startswith("repeat"):
            break
    return True


def _set_meter(measure, value):
    for attributes in measure.findall('attributes'):
        for time in attributes.findall('time'):
            attributes.remove(time)
    attributes = measure.find('attributes')
    if attributes is None:
        attributes = ET.Element('attributes')
        measure.insert(0, attributes)
    time = ET.SubElement(attributes, 'time')
    ET.SubElement(time, 'beats').text = str(value[0])
    ET.SubElement(time, 'beat-type').text = str(value[1])


def _repair_meters(score, sources):
    """Use printed numeric evidence, and carry meter over an unmarked page break.

    A missing/unsupported glyph does not override a model-read signature. Only
    headers known to have been manufactured by the XML generator are removed.
    """
    parts = score.findall('part')
    inferred = set()
    offsets = [0] * len(parts)
    pages = {source['page']: source for source in sources}
    for source in sources:
        for i, original in enumerate(source['score'].findall('part')):
            if source['inferredFirst'][i]:
                first = parts[i].findall('measure')[offsets[i]].find('attributes')
                if first is not None:
                    inferred.update(first.findall('time'))
            offsets[i] += len(original.findall('measure'))

    anchors = {}
    all_anchors = []
    for pi, part in enumerate(parts):
        for mi, measure in enumerate(part.findall('measure')):
            for note in measure.findall('note'):
                at = re.search(r'-p(\d+)-(\d+)-(\d+)$', note.get('id', ''))
                if not at or note.find('chord') is not None or note.find('grace') is not None:
                    continue
                page, x, y = map(int, at.groups())
                source = pages.get(page)
                if source is None or not source['layout']:
                    continue
                boxes = source['layout']
                distance = lambda box: max(box[1]-y, y-box[3], 0)
                staff = min(range(len(boxes)), key=lambda k: distance(boxes[k]))
                item = {'part': pi, 'measure': mi, 'page': page, 'staff': staff, 'x': x}
                anchors.setdefault((page, staff), []).append(item)
                all_anchors.append(item)

    targets, evidence, conflicts = {}, [], []
    for source in sources:
        for mark in source['meters']:
            row = anchors.get((source['page'], mark['staff']), [])
            if not row:
                continue
            after = [a for a in row if a['x'] > mark['x']]
            if after:
                anchor = min(after, key=lambda a: a['x'])
            else:
                last = max(row, key=lambda a: a['measure'])
                later = [a for a in all_anchors if a['part'] == last['part'] and a['measure'] > last['measure']]
                if not later:
                    continue  # a courtesy meter after the final sounding measure
                anchor = min(later, key=lambda a: (a['measure'], a['x']))
            key = (anchor['part'], anchor['measure'])
            value = (mark['numerator'], mark['denominator'])
            targets.setdefault(key, set()).add(value)
            evidence.append({'part': parts[key[0]].get('id'), 'measure': key[1]+1,
                             'page': source['page'], **mark})

    carried, changes = {}, []
    for pi, part in enumerate(parts):
        active, divisions = None, 1
        for mi, measure in enumerate(part.findall('measure')):
            values = targets.get((pi, mi), set())
            if len(values) > 1:
                conflicts.append({'part': part.get('id'), 'measure': mi+1, 'values': sorted(values)})
                values = set()
            if values:
                value = next(iter(values))
                _set_meter(measure, value)
                changes.append({'part': part.get('id'), 'measure': mi+1, 'kind': 'printed-meter', 'meter': value})
            for attributes in measure.findall('attributes'):
                if attributes.find('divisions') is not None:
                    divisions = int(attributes.findtext('divisions'))
                for time in list(attributes.findall('time')):
                    if time in inferred and active is not None:
                        attributes.remove(time)
                        changes.append({'part': part.get('id'), 'measure': mi+1,
                                        'kind': 'page-continuation', 'meter': active})
                    else:
                        numerator, denominator = time.findtext('beats'), time.findtext('beat-type')
                        if numerator and denominator:
                            active = (sum(int(v) for v in numerator.split('+')), int(denominator))
            notes = measure.findall('note')
            if active and notes and all(n.find('rest') is not None and n.find('rest').get('measure') == 'yes' for n in notes):
                duration = Fraction(active[0]*4*divisions, active[1])
                if duration.denominator == 1:
                    for node in measure.findall('note/duration') + measure.findall('backup/duration'):
                        node.text = str(duration.numerator)
        carried[part.get('id')] = active
    return {'printedMeters': evidence, 'changes': changes, 'conflicts': conflicts}


def _padding_rest(measure):
    notes = measure.findall('note')
    return bool(notes) and all(n.find('pitch') is None and n.find('unpitched') is None
                               and n.find('rest') is not None and n.find('rest').get('measure') == 'yes'
                               and not n.get('id') for n in notes) and all(n.tag in ('note', 'backup') for n in measure)


_MULTIREST_MARKERS = 'attributes/measure-style/multiple-rest'


def repair_rest_count(score, note_id, count):
    """Resize only a verified expanded multirest; never remove sounding measures."""
    if not 2 <= count <= 256:
        raise ValueError('Printed multirest count is out of range')
    for part in score.findall('part'):
        measures = part.findall('measure')
        for index, measure in enumerate(measures):
            if not any(n.get('id') == note_id for n in measure.findall('note')):
                continue
            markers = measure.findall(_MULTIREST_MARKERS)
            if len(markers) > 1:
                # The most recent marker controls generated padding. Earlier
                # markers may include adjacent written rests in their span.
                return None
            if not markers:
                raise ValueError('Multirest source marker is missing')
            multiple = markers[0]
            previous = int(multiple.text)
            padding = measures[index+1:index+previous]
            if len(padding) != previous-1 or not all(_padding_rest(m) for m in padding):
                raise ValueError('Multirest span contains non-rest content; correction needs review')
            if count > previous:
                template = padding[-1] if padding else ET.Element('measure')
                if not padding:
                    for original in measure.findall('note'):
                        note = copy.deepcopy(original)
                        note.attrib.pop('id', None)
                        template.append(note)
                for _ in range(count-previous):
                    part.insert(list(part).index(measure)+previous, copy.deepcopy(template))
            elif count < previous:
                for item in padding[count-1:]:
                    part.remove(item)
            multiple.text = str(count)
            for number, item in enumerate(part.findall('measure'), 1):
                item.set('number', str(number))
            return {'part': part.get('id'), 'sourceId': note_id, 'startMeasure': index+1,
                    'previous': previous, 'count': count}
    raise ValueError('Multirest source was not found')


def _promote_symbolic_rest(score, source):
    """Enable count expansion only for a source-verified symbolic whole rest.

    Shape establishes eligibility, never the count. The caller must already
    have obtained a count from the printed number reader.
    """
    if not source.get('symbolicStyle') or not source.get('sourceRegion'):
        raise ValueError('Symbolic multirest pixel evidence is missing')
    for measure in score.findall('part/measure'):
        notes = measure.findall('note')
        if len(notes) != 1 or notes[0].get('id') != source['sourceId']:
            continue
        note = notes[0]
        if (note.find('rest') is None or note.findtext('type') != 'whole'
                or any(child.tag not in ('attributes', 'print', 'note', 'barline') for child in measure)
                or measure.find('attributes/measure-style') is not None):
            raise ValueError('Symbolic multirest is not an isolated whole rest')
        attributes = measure.find('attributes')
        if attributes is None:
            attributes = ET.Element('attributes')
            measure.insert(0, attributes)
        ET.SubElement(ET.SubElement(attributes, 'measure-style'), 'multiple-rest').text = '1'
        note.find('rest').set('measure', 'yes')
        note.remove(note.find('type'))
        return
    raise ValueError('Symbolic multirest source was not found')


def _bind_symbolic_rest_sources(score, boxes, regions, existing, page):
    """Bind unique source geometry to a whole-rest decoder record, without GT.

    Decoder attention can point at the number above the staff. Horizontal
    alignment and nearest physical staff must therefore agree independently.
    """
    used = {source['sourceId'] for source in existing}
    proposed = []
    for region in regions:
        si = region['staff']
        box = boxes[si]
        unit = (box[3]-box[1])/4
        left, top, right, bottom = region['shapeBox']
        candidates = []
        for measure in score.findall('part/measure'):
            notes = measure.findall('note')
            if (len(notes) != 1 or notes[0].find('rest') is None
                    or notes[0].findtext('type') != 'whole'
                    or measure.find('attributes/measure-style') is not None):
                continue
            note = notes[0]
            at = re.search(r'-p(\d+)-(\d+)-(\d+)$', note.get('id', ''))
            if at is None or note.get('id') in used:
                continue
            _, x, y = map(int, at.groups())
            nearest = min(range(len(boxes)), key=lambda i: max(boxes[i][1]-y, y-boxes[i][3], 0))
            if (nearest == si and left-unit <= x <= right+unit
                    and box[1]-3*unit <= y <= box[3]+unit):
                candidates.append(note.get('id'))
        if len(candidates) == 1:
            proposed.append({'sourceId': candidates[0], 'page': page, 'count': 1,
                             'numberBox': region['numberBox'], 'symbolicStyle': region['style'],
                             'sourceRegion': region['shapeBox'], 'staff': si})
    # One decoder rest cannot be expanded twice when source regions overlap.
    return [source for source in proposed
            if sum(item['sourceId'] == source['sourceId'] for item in proposed) == 1]


def repair_rest_counts_xml(text, changes_json):
    score = ET.fromstring(text)
    audit_field = score.find('.//miscellaneous-field[@name="conversion-audit"]')
    audit = json.loads(audit_field.text) if audit_field is not None else {}
    sources_field = score.find('.//miscellaneous-field[@name="numeric-sources"]')
    sources = json.loads(sources_field.text) if sources_field is not None else []
    for change in json.loads(changes_json):
        source = next((s for s in sources if s['sourceId'] == change['sourceId']), None)
        if source and source.get('count') == 1 and source.get('symbolicStyle'):
            _promote_symbolic_rest(score, source)
        fixed = repair_rest_count(score, change['sourceId'], int(change['count']))
        if fixed is None:
            continue
        delta = fixed['count']-fixed['previous']
        for entry in (audit.get('printedMeters', []) + audit.get('changes', []) + audit.get('conflicts', [])
                      + audit.get('repeatLocationChanges', []) + audit.get('printedRepeatChanges', [])
                      + audit.get('naturalChanges', []) + audit.get('tupletCandidates', []) + audit.get('tupletsApplied', [])):
            if entry.get('part') == fixed['part'] and entry.get('measure', 0) >= fixed['startMeasure']+fixed['previous']:
                entry['measure'] += delta
                if 'number' in entry:
                    entry['number'] = str(entry['measure'])
        audit.setdefault('restChanges', []).append(fixed)
        for source in sources:
            if source['sourceId'] == change['sourceId']:
                source['count'] = int(change['count'])
                source['reading'] = change.get('reading')
    if audit_field is not None:
        audit_field.text = json.dumps(audit)
    if sources_field is not None:
        sources_field.text = json.dumps(sources)
    _order_children(score)
    return ET.tostring(score, encoding='unicode', xml_declaration=True)


def _ink(region):
    """Mask (0/255) of what is printed in a piece of the page. The cut is nearer to the
    paper than to the darkest ink, so that thin strokes a scanner turned grey still count."""
    if region.size == 0:
        return np.zeros((1, 1), np.uint8)
    paper, darkest = float(np.median(region)), float(region.min())
    if paper - darkest < 40:  # nothing printed here
        return np.zeros(region.shape, np.uint8)
    return (region < paper - 0.3 * (paper - darkest)).astype(np.uint8) * 255


def _eight_holes(region, unit, same_glyph=False):
    ink = _ink(region)
    contours, hierarchy = cv2.findContours(ink, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)
    if hierarchy is None:
        return False
    holes = []
    for contour, links in zip(contours, hierarchy[0]):
        x, y, w, h = cv2.boundingRect(contour)
        if links[3] != -1 and 0.15 * unit <= w <= 0.65 * unit and 0.15 * unit <= h <= 0.65 * unit:
            holes.append((x + w / 2, y + h / 2, links[3]))
    return any(
        abs(ax - bx) < 0.25 * unit and 0.2 * unit < by - ay < 1.1 * unit
        and (not same_glyph or a_parent == b_parent)
        for ax, ay, a_parent in holes
        for bx, by, b_parent in holes
    )


def _has_eight_below(image, x0, x1, lines, limit, bass):
    """Look for the two holes of a printed downward octave clef."""
    unit, bottom = (lines[4] - lines[0]) / 4, lines[4]
    y0, y1 = int(bottom - (1.2 if bass else 0.3) * unit), int(min(bottom + 5 * unit, limit))
    return _eight_holes(image[y0:y1, max(int(x0), 0) : int(x1)], unit)


def _has_eight_above(image, x0, x1, lines):
    """Read the digit above the treble clef's upper loop."""
    top = lines[0]
    unit = (lines[4] - top) / 4
    y0, y1 = max(0, int(top - 3.4 * unit)), int(top - 1.02 * unit)
    if y1 <= y0:
        return False
    return _eight_holes(image[y0:y1, max(int(x0), 0) : int(x1)], unit, same_glyph=True)


def _has_pitch(symbol):
    """A note the transformer gave a pitch like "C4" (now and then it gives none)."""
    return symbol.rhythm.startswith("note") and symbol.pitch[:1] in tuple("CDEFGAB") and symbol.pitch[1:].isdigit()


def _staff_name(symbol):
    return "lower" if symbol.position.startswith("lower") else "upper"


def _mark_octave_clefs(image, staff, symbols, carried):
    """Attach the source octave to each clef and shift the pitches it governs.
    The first clef of a staff sits at its start; a later one (a clef change) is looked
    for around where the transformer saw it. `carried` holds the shift and sign
    from the preceding staff."""
    state, started = dict(carried), set()
    for symbol in symbols:
        name = _staff_name(symbol)
        if symbol.rhythm.startswith(("note", "rest")):
            started.add(name)
            shift = state.get(name, (0,))[0]
            if shift and _has_pitch(symbol):
                symbol.pitch = symbol.pitch[0] + str(int(symbol.pitch[1:]) + shift)
        elif symbol.rhythm.startswith("clef"):
            sign = symbol.rhythm.split("_")[1][0]
            change = name in started and symbol.image_coordinates
            point = staff.get_at(symbol.image_coordinates[0]) if change else staff.grid[0]
            k = 5 if name == "lower" else 0
            if point is None or len(point.y) < k + 5:
                continue
            lines = point.y[k : k + 5]
            unit = (lines[4] - lines[0]) / 4
            x = symbol.image_coordinates[0] if change else point.x + 1.5 * unit
            limit = point.y[5] - unit if k == 0 and len(point.y) > 5 else image.shape[0]
            left, right = x - 2.5 * unit, x + 2.5 * unit
            down = _has_eight_below(image, left, right, lines, limit, sign == "F")
            # At a system start, bar numbers are printed left of the clef.
            upper_left = left if change else point.x + 1.15 * unit
            up = sign == "G" and _has_eight_above(image, upper_left, right, lines)
            shift = int(up) - int(down)
            if not up and not down and name not in started and carried.get(name) == (-1, sign):
                shift = -1
            state[name] = (shift, sign)
            if shift < 0:
                symbol.rhythm += "_8vb"
            elif shift > 0:
                symbol.rhythm += "_8va"
    return state


_parse_staff_image = staff_parsing.parse_staff_image
_build_clef = music_xml_generator.build_clef
_line_above = None  # (top of the staff, how its octave clefs ended) of the last staff read


def _parse_staff_image_with_octave_clefs(debug, index, staff, image, *args, **kwargs):
    # (Placing notes far from the staff by their notehead blob instead of the transformer's
    # count of ledger lines was tried here: no gain, chord heads run together.)
    global _line_above
    symbols = _parse_staff_image(debug, index, staff, image, *args, **kwargs)
    # homr reads a part line by line down the page, then starts the next part at the top.
    carried = _line_above[1] if _line_above and _line_above[0] < staff.min_y else {}
    _line_above = (staff.min_y, _mark_octave_clefs(image, staff, symbols, carried))
    return symbols


def _build_clef_with_octave(model_clef, attributes):
    _build_clef(model_clef, attributes)
    if model_clef.rhythm.endswith("_8vb"):
        ET.SubElement(attributes.findall("clef")[-1], "clef-octave-change").text = "-1"
    elif model_clef.rhythm.endswith("_8va"):
        ET.SubElement(attributes.findall("clef")[-1], "clef-octave-change").text = "1"


def _step(chord):
    """The notes and rests which decide how long a chord lasts (its shortest), and that length."""
    timed = [s for s in chord if s.rhythm.startswith(("note", "rest")) and s.get_duration().fraction > 0]
    if not timed:
        return [], 0
    shortest = min(s.get_duration().fraction for s in timed)
    return [s for s in timed if s.get_duration().fraction == shortest], shortest


def _fit_measure(measure, typical):
    """Bring a measure to the usual length by the fewest changes between plain and tuplet
    note values; if no such change fits exactly, it is left as read.
    Too long: a plain value next to tuplets is part of the tuplet (a quarter under a
    triplet bracket). Too short: tuplets which are none.
    (Also demanding that tuplet groups fill whole beats was tried and read worse.)"""
    total = vocabulary._get_duration_of_measure(measure)
    if not typical or total == typical:
        return measure
    steps = [shortest for shortest, length in map(_step, measure) if length]
    tuplets = [n for n, shortest in enumerate(steps) if any(s.is_tuplet() for s in shortest)]
    if total > typical:
        change = _as_triplet
        candidates = [
            n for n, shortest in enumerate(steps)
            if n not in tuplets and any(abs(n - t) <= 2 for t in tuplets)
            and all(change(s) is not s for s in shortest)
        ]
    else:
        change = lambda s: s.remove_tuplet()  # noqa: E731
        candidates = tuplets
    for size in range(1, min(len(candidates), 6) + 1):
        for chosen in itertools.combinations(candidates[:12], size):
            swap = {id(s): change(s) for n in chosen for s in steps[n]}
            trial = [[swap.get(id(s), s) for s in chord] for chord in measure]
            if vocabulary._get_duration_of_measure(trial) == typical:
                return trial
    return measure


def _repair_tuplets(chords):
    """Stands in for homr's _fix_over_eager_tuplets, which strips every tuplet from any
    measure shorter than the usual one - ruinous for music that is full of them."""
    measures = vocabulary._group_into_measures(chords)
    typical = vocabulary._get_typical_duration_of_measures(measures)
    return vocabulary._flatten_measures([_fit_measure(m, typical) for m in measures])


vocabulary._fix_over_eager_tuplets = _repair_tuplets

_page = 0  # index of the page being read, for note ids
_notes = 0


def _build_note_id(note, symbol):
    """Gives every note an id which says where it was seen: n<count>-p<page>-<x>-<y>,
    in pixels of the page image. The editor uses it to show a note's place on the scan."""
    global _notes
    _notes += 1
    at = symbol.image_coordinates
    where = f"-p{_page}-{max(round(at[0]), 0)}-{max(round(at[1]), 0)}" if at else ""
    note.set("id", f"n{_notes}{where}")


_build_multi_measure_rest = music_xml_generator.build_multi_measure_rest


def _capture_multi_measure_rest(symbol, attributes):
    count = _build_multi_measure_rest(symbol, attributes)
    if count and symbol.image_coordinates:
        _rest_records.append({'attributes': attributes, 'symbol': symbol, 'count': count})
    return count


# homr segments a page eight tiles at a time; two at a time need far less memory at once
# (which phones lack) and are as fast on a CPU.
_extract = homr_main.extract
homr_main.extract = lambda *args, **kwargs: _extract(*args, batch_size=2, **kwargs)

# homr has no hooks; its functions look these up as module globals on every call.
staff_parsing.parse_staff_image = _parse_staff_image_with_octave_clefs
music_xml_generator.build_clef = _build_clef_with_octave
music_xml_generator.build_image_position = _build_note_id
music_xml_generator.build_multi_measure_rest = _capture_multi_measure_rest


def _are_joined(image, upper, lower):
    """Do two staves belong to one system? Then a line joins them at their left end."""
    a, b = upper.grid[0], lower.grid[0]
    unit = (a.y[4] - a.y[0]) / 4
    x = int(max(a.x, b.x))
    gap = image[int(a.y[-1] + unit / 2) : int(b.y[0] - unit / 2), max(int(x - 1.5 * unit), 0) : int(x + 1.5 * unit)]
    return gap.size > 0 and _ink(gap).any(axis=1).mean() > 0.95


def _split_unjoined_systems(image, rows):
    """homr guesses which staves form a system from the layout of the page, and e.g.
    takes a piano system followed by a single-staff line for a system of two parts
    sounding together. Keep only what the system line confirms."""
    result = []
    for row in rows:
        group = [row.staffs[0]]
        for staff in row.staffs[1:]:
            if _are_joined(image, group[-1], staff):
                group.append(staff)
            else:
                result.append(MultiStaff(group, []))
                group = [staff]
        result.append(row if len(group) == len(row.staffs) else MultiStaff(group, []))
    return result


def _staff_boxes(rows, to_input):
    """Where the staves are, for placing text found on the page: one
    [left, top line, right, bottom line, system index] per staff, in page-image pixels."""
    boxes = []
    for system, row in enumerate(rows):
        for staff in row.staffs:
            first, last = staff.grid[0], staff.grid[-1]
            for k in range(0, len(first.y) - 4, 5):
                left, top = to_input((first.x, first.y[k]))
                right, bottom = to_input((last.x, first.y[k + 4]))
                boxes.append([round(left), round(top), round(right), round(bottom), system])
    return boxes


def _generate_xml_with_source_curves(voices, image, boxes, stable_heads, raw_heads):
    """Use source curves to resolve ties between adjacent single-note events."""
    head_lookup = {}
    for x, y in stable_heads:
        head_lookup.setdefault((round(x), round(y)), []).append((x, y))
    source_heads = sorted(tuple(head['center']) for head in raw_heads)
    original_tie_event = music_xml_generator.tie_event
    grace_slurs, ordinary_curves = [], []

    def point(note):
        match = re.search(r'-p(\d+)-(\d+)-(\d+)$', note.get('id', ''))
        if match:
            page, x, y = map(int, match.groups())
            if page == _page:
                return x, y
        return None

    def anchor(hint, unit, decoded_slur):
        matched = head_lookup.get(hint, [])
        if len(matched) == 1:
            return matched[0]
        if matched:
            return None
        x, y = hint
        # When the decoder already linked both notes, its attention can sit on
        # the stems. The segmented heads and the outer curve must still agree.
        horizontal, vertical = (.70, .88) if decoded_slur else (.40, .32)
        first = bisect_left(source_heads, x - horizontal * unit, key=lambda head: head[0])
        last = bisect_right(source_heads, x + horizontal * unit, key=lambda head: head[0])
        nearby = [head for head in source_heads[first:last] if abs(head[1] - y) <= vertical * unit]
        return nearby[0] if len(nearby) == 1 else None

    def curve_between(start, stop, reader, ordinary=False, decoded_slur=False):
        pitch = music_xml_generator.get_note_pitch(start)
        if pitch is None or pitch != music_xml_generator.get_note_pitch(stop):
            return None
        a, b = point(start), point(stop)
        if a is None or b is None:
            return None
        if not ordinary:
            start_heads, stop_heads = head_lookup.get(a, []), head_lookup.get(b, [])
            if len(start_heads) != 1 or len(stop_heads) != 1:
                return None
            a, b = start_heads[0], stop_heads[0]
        staffs = []
        for left, top, right, bottom, _ in boxes:
            unit = (bottom - top) / 4
            if (left <= a[0] < b[0] <= right
                    and top - 2 * unit <= min(a[1], b[1]) <= max(a[1], b[1]) <= bottom + 2 * unit):
                staffs.append(unit)
        if len(staffs) != 1:
            return None
        unit = staffs[0]
        start_head, stop_head = (anchor(a, unit, decoded_slur), anchor(b, unit, decoded_slur)) if ordinary else (a, b)
        if start_head is None or stop_head is None:
            return None
        evidence = reader(image, start_head, stop_head, unit)
        if evidence is not None and ordinary:
            evidence['heads'] = [[round(v, 2) for v in head] for head in (start_head, stop_head)]
        return evidence

    def add_tie(start, stop):
        for note, kind in ((start, 'start'), (stop, 'stop')):
            notation = note.find('notations')
            if notation is None:
                notation = ET.SubElement(note, 'notations')
            music_xml_generator.add_tie(note, kind, notation)

    def tie_event(before, after):
        if len(before) == len(after) == 1:
            start, stop = before[0], after[0]
            begins = music_xml_generator.get_slur(start, 'start')
            ends = music_xml_generator.get_slur(stop, 'stop')
            starts_grace = start.find('grace') is not None
            if stop.find('grace') is None:
                if starts_grace and begins and ends:
                    evidence = curve_between(start, stop, read_grace_slur)
                    if evidence is not None:
                        grace_slurs.append(dict(start=start.get('id'), stop=stop.get('id'), **evidence))
                        return
                if (not starts_grace and bool(begins) == bool(ends)
                        and start.get('print-object') != 'no' and stop.get('print-object') != 'no'):
                    evidence = curve_between(start, stop, read_ordinary_curve, ordinary=True, decoded_slur=bool(begins))
                    if evidence and evidence['curve'] == 'slur' and begins and ends:
                        ordinary_curves.append(dict(start=start.get('id'), stop=stop.get('id'), **evidence))
                        return
                    if (evidence and evidence['curve'] == 'tie' and not begins and not ends
                            and start.find("tie[@type='start']") is None and stop.find("tie[@type='stop']") is None):
                        add_tie(start, stop)
                        ordinary_curves.append(dict(start=start.get('id'), stop=stop.get('id'), **evidence))
                        return
        original_tie_event(before, after)

    music_xml_generator.tie_event = tie_event
    try:
        xml = music_xml_generator.generate_xml(XmlGeneratorArguments(False, None, None), voices, "")
    finally:
        music_xml_generator.tie_event = original_tie_event
    return xml, grace_slurs, ordinary_curves


def _read_page(path):
    """One page image -> (MusicXML <score-partwise> element, staff boxes)."""
    global _line_above, _rest_records, _coordinate_audit, _raw_heads, _coverage_context, _coverage_audit, _source_rhythm_context
    _line_above = None
    _rest_records = []
    _coordinate_audit = []
    _raw_heads = []
    _coverage_audit = []
    source_context = None
    try:
        rows, image, debug, _, _, to_input = detect_staffs_in_image(path, _CONFIG)
    except Exception as error:
        if str(error) in ("No staffs found", "No noteheads or clefs found"):
            raise NonMusicPage(str(error)) from error
        raise
    original = cv2.imread(path)
    try:
        rows = _split_unjoined_systems(image, repair_systems(debug, rows))
        if not _has_printed_staff(image, rows):
            raise NonMusicPage("No supported five-line music staff found")
        _coverage_context = (image, [staff for row in rows for staff in row.staffs])
        if _source_rhythm_enabled:
            source_context = source_rhythm.prepare_context(original, rows, _raw_heads, to_input, _page)
            _source_rhythm_context = source_context
        voices = staff_parsing.parse_staffs(debug, rows, image, config=_TRANSFORMER)
    finally:
        _coverage_context = None
        _source_rhythm_context = None
        debug.clean_debug_files_from_previous_runs()
    for symbol in (s for voice in voices for s in voice):
        if symbol.image_coordinates:  # so far in the resized page homr works on
            symbol.image_coordinates = to_input(symbol.image_coordinates)
    for record in _coordinate_audit:
        record['coordinateSpace'] = 'input-image-pixels'
        for note in record['notes']:
            for key in ('attention', 'head'):
                if note[key] is not None:
                    note[key] = [round(float(v), 2) for v in to_input(note[key])]
    boxes = _staff_boxes(rows, to_input)
    stable = [note['head'] for record in _coordinate_audit for note in record['notes']]
    gray = cv2.cvtColor(original, cv2.COLOR_BGR2GRAY)
    if source_context is None:
        beam_boxes, _, _, beam_grids, beam_heads = source_rhythm.source_geometry(rows, _raw_heads, to_input)
        beam_groups = read_beam_groups(gray, beam_grids, beam_heads)
    else:
        beam_boxes, beam_groups = source_context['boxes'], source_context['beams']
        beam_heads = source_context['rawHeads']
    xml, grace_slurs, ordinary_curves = _generate_xml_with_source_curves(voices, original, boxes, stable, beam_heads)
    layout_changes = _remove_repeat_layout_placeholders(xml)
    beam_changes = apply_source_beams(xml, _page, beam_groups, beam_boxes, gray < 160)
    note_points = []
    for note in xml.findall('.//note'):
        at = re.search(r'-p(\d+)-(\d+)-(\d+)$', note.get('id', ''))
        if at:
            _, x, y = map(int, at.groups())
            # Source IDs round to whole input pixels; truncation would discard
            # valid subpixel heads (e.g. y1227.61 is encoded as y1228).
            if any(abs(x-hx) <= .51 and abs(y-hy) <= .51 for hx, hy in stable):
                note_points.append((x, y, note.get('id')))
    heads = []
    for row in rows:
        for staff in row.staffs:
            for head in staff.get_notes():
                x, y = map(float, to_input(head.center))
                si = min(range(len(boxes)), key=lambda i: max(boxes[i][1]-y, y-boxes[i][3], 0))
                unit = (boxes[si][3]-boxes[si][1])/4
                ids = [name for px, py, name in note_points if abs(px-x) < .15*unit and abs(py-y) < .15*unit]
                heads.append({'staff': si, 'center': [x, y], 'position': head.position,
                              'id': ids[0] if len(ids) == 1 else None})
    accidentals = read_accidentals(original, boxes, heads)
    meters = read_meters(original, boxes)
    parents = {child: parent for parent in xml.iter() for child in parent}
    rests, rest_changes = [], []
    for record in _rest_records:
        measure = parents.get(record['attributes'])
        if measure is None or len(measure.findall(_MULTIREST_MARKERS)) != 1:
            continue
        note = next((n for n in measure.findall('note') if n.find('rest') is not None), None)
        if note is None:
            continue
        symbol = record['symbol']
        _build_note_id(note, symbol)
        x, y = symbol.image_coordinates
        nearest = min(boxes, key=lambda box: max(box[1]-y, y-box[3], 0))
        number_box = rest_number_box(original, nearest, (x,y))
        source = {'sourceId': note.get('id'), 'page': _page, 'count': record['count'],
                  'x': round(x), 'y': round(y), 'numberBox': number_box}
        rests.append(source)
        if _number_reader and number_box:
            a,b,c,d = number_box
            reading = _number_reader(original[b:d,a:c])
            source['reading'] = reading
            if reading and reading['value'] != record['count']:
                rest_changes.append(repair_rest_count(xml, note.get('id'), reading['value']))
                source['count'] = reading['value']
    symbolic = _bind_symbolic_rest_sources(xml, boxes, read_multirest_regions(original, boxes), rests, _page)
    rests.extend(symbolic)
    for source in symbolic:
        if _number_reader and source['numberBox']:
            a,b,c,d = source['numberBox']
            reading = _number_reader(original[b:d,a:c])
            source['reading'] = reading
            if reading and 2 <= reading['value'] <= 256:
                _promote_symbolic_rest(xml, source)
                rest_changes.append(repair_rest_count(xml, source['sourceId'], reading['value']))
                source['count'] = reading['value']
    _page_sources.append({'page': _page, 'score': xml, 'layout': boxes, 'meters': meters,
                          'sourceBeamChanges': beam_changes,
                          'tuplets': read_tuplet_marks(original, boxes),
                          'forwardRepeats': read_forward_repeats(original, boxes),
                          'noteheads': heads,
                          'accidentals': accidentals,
                          'layoutChanges': layout_changes,
                          'coordinateChanges': _coordinate_audit,
                          'graceSlurChanges': grace_slurs,
                          'ordinaryCurveChanges': ordinary_curves,
                          'staffCoverageChanges': _coverage_audit,
                          'sourceRhythmChanges': source_context['changes'] if source_context else [],
                          'sourceRhythmDiagnostics': source_context['diagnostics'] if source_context else [],
                          'sourceRhythmEvidence': {key: source_context[key] for key in ('beams','tuplets','meters','rawHeads','rawSymbols','boxes','descriptors')} if source_context else {},
                          'rests': rests, 'restChanges': rest_changes,
                          'inferredFirst': [_first_time_is_inferred(voice) for voice in voices]})
    return xml, boxes


# The MusicXML schema fixes the order of children; homr writes some out of it (voice
# after type, alter after octave, clef before key). Most programs don't mind, Finale
# refuses the file. bench/validate.py checks the result against the schema.
_CHILD_ORDER = {
    "note": "grace cue chord pitch unpitched rest duration tie instrument footnote level voice type dot "
            "accidental time-modification stem notehead notehead-text staff beam notations lyric play listen",
    "pitch": "step alter octave",
    "attributes": "footnote level divisions key time staves part-symbol instruments clef staff-details "
                  "transpose for-part directive measure-style",
}


def _order_children(score):
    for tag, order in _CHILD_ORDER.items():
        rank = {name: i for i, name in enumerate(order.split())}
        for element in score.iter(tag):
            element[:] = sorted(element, key=lambda child: rank.get(child.tag, len(rank)))  # stable


def _remove_repeat_layout_placeholders(score):
    """Fold layout-only records created before a page or system repeatStart.

    MusicXML print/attributes belong to the next musical measure. homr can flush
    them into a zero-event measure when repeatStart follows a line break. Carry
    the header forward; never remove a rest, direction, forward or sounding bar.
    """
    changes = []
    for part in score.findall('part'):
        part_changed = False
        measures = part.findall('measure')
        for index, (old, following) in enumerate(zip(measures, measures[1:])):
            if (not len(old)
                    or any(child.tag not in ('print', 'attributes') for child in old)
                    or old.find('.//measure-style') is not None
                    or following.find('barline/repeat[@direction="forward"]') is None):
                continue
            if old.find('print') is None:
                if (index != 0 or old.find('attributes/divisions') is None
                        or old.find('attributes/clef') is None or following.find('note') is None):
                    continue
                leading = itertools.takewhile(lambda child: child.tag not in ('note', 'forward', 'backup'), following)
                if not any(child.tag == 'barline'
                           and child.find('repeat[@direction="forward"]') is not None
                           and child.find('repeat[@direction="backward"]') is None for child in leading):
                    continue
            following[:0] = list(old)
            part.remove(old)
            part_changed = True
            changes.append({'part': part.get('id'), 'number': old.get('number'), 'kind': 'repeat-layout-placeholder'})
        if part_changed:
            for index, measure in enumerate(part.findall('measure'), 1):
                measure.set('number', str(index))
    return changes


def _repair_forward_repeat_locations(score):
    """homr emits repeatStart before the new bar's notes but labels it right.

    Correct that contradictory location only when no notes precede the mark.
    A right-side mark after notes is not moved by this repair.
    """
    changes = []
    for part in score.findall('part'):
        for index, measure in enumerate(part.findall('measure'), 1):
            children = list(measure)
            for position, barline in enumerate(children):
                if (barline.tag == 'barline' and barline.get('location') == 'right'
                        and barline.find('repeat[@direction="forward"]') is not None
                        and barline.find('repeat[@direction="backward"]') is None
                        and not any(child.tag == 'note' for child in children[:position])
                        and any(child.tag == 'note' for child in children[position+1:])):
                    barline.set('location', 'left')
                    changes.append({'part': part.get('id'), 'measure': index, 'kind': 'forward-repeat-location'})
    return changes


def _repair_printed_forward_repeats(score, sources):
    """Attach a verified source mark only to a unique following measure start."""
    changes = []
    for source in sources:
        boxes = source['layout']
        for mark in source.get('forwardRepeats', []):
            unit = (boxes[mark['staff']][3]-boxes[mark['staff']][1])/4
            possible = []
            for part in score.findall('part'):
                for index, measure in enumerate(part.findall('measure'), 1):
                    points = []
                    for note in measure.findall('note'):
                        at = re.search(r'-p(\d+)-(\d+)-(\d+)$', note.get('id', ''))
                        if at is None:
                            continue
                        page, x, y = map(int, at.groups())
                        if page != source['page']:
                            continue
                        staff = min(range(len(boxes)), key=lambda i: max(boxes[i][1]-y, y-boxes[i][3], 0))
                        if staff == mark['staff']:
                            points.append(x)
                    if points and mark['x'] < min(points) < mark['x']+6*unit:
                        possible.append((min(points)-mark['x'], part, measure, index))
            possible.sort(key=lambda item: item[0])
            if not possible or len(possible) > 1 and possible[1][0]-possible[0][0] < .5*unit:
                continue
            _, part, measure, index = possible[0]
            if measure.find('barline/repeat[@direction="forward"]') is not None:
                continue
            barline = ET.Element('barline', location='left')
            ET.SubElement(barline, 'repeat', direction='forward')
            at = next((i for i, item in enumerate(measure) if item.tag in ('note', 'backup', 'forward')), len(measure))
            measure.insert(at, barline)
            changes.append({'part': part.get('id'), 'measure': index, 'kind': 'printed-forward-repeat',
                            'page': source['page'], 'evidence': mark})
    return changes


def _repair_natural_cancellations(score, sources):
    """Use explicit natural ink and stable segmented-head provenance.

    Conservative first policy: only simple single-voice measures, no key-header
    first note, and only natural cancellations. Other recognized local signs
    stop a carried override; unknown nearby ink also stops it. Nothing infers a
    cancellation from harmony, scale, expected pitches or completed bar length.
    """
    marks, stable_heads = {}, set()
    require_stable = any('noteheads' in source for source in sources)
    for source in sources:
        stable_heads.update(head['id'] for head in source.get('noteheads', []) if head.get('id'))
        for mark in source.get('accidentals', []):
            if not mark.get('head_id'):
                continue
            mark = {**mark, 'page': source['page']}
            box = source['layout'][mark['staff']]
            mark['unit'] = (box[3]-box[1])/4
            marks.setdefault(mark['head_id'], []).append(mark)
    changes = []
    for part in score.findall('part'):
        for index, measure in enumerate(part.findall('measure'), 1):
            notes = [n for n in measure.findall('note') if n.find('pitch') is not None]
            if (measure.find('backup') is not None or measure.find('forward') is not None
                    or len({(n.findtext('voice', '1'), n.findtext('staff', '1')) for n in notes}) != 1):
                continue
            active = {}
            for ni, note in enumerate(notes):
                pitch = note.find('pitch')
                key = (note.findtext('staff', '1'), pitch.findtext('step'), pitch.findtext('octave'))
                evidence = marks.get(note.get('id'), [])
                accepted = [m for m in evidence if not m.get('unknown') and m.get('kind')]
                kinds = {m['kind'] for m in accepted}
                if evidence or note.find('accidental') is not None:
                    active.pop(key, None)
                if require_stable and note.get('id') not in stable_heads:
                    active.pop(key, None)
                    continue
                if kinds == {'natural'} and not (ni == 0 and measure.find('attributes/key') is not None):
                    at = re.search(r'-p(\d+)-(\d+)-(\d+)$', note.get('id', ''))
                    mark = max(accepted, key=lambda m: m['margin'])
                    # A barline/other ink to the left of an intact natural is
                    # harmless. Unknown ink closer to the head conflicts with
                    # that sign: clear carry without inventing an accidental.
                    obstructed = any(m.get('unknown') and m['box'][2] > mark['box'][2]+.1*mark['unit']
                                     for m in evidence)
                    if at and not obstructed and abs(float(at[3])-mark['center'][1]) <= .45*mark['unit']:
                        active[key] = mark
                        accidental = note.find('accidental')
                        if accidental is None:
                            accidental = ET.SubElement(note, 'accidental')
                        accidental.text = 'natural'
                if key in active:
                    old = Fraction(pitch.findtext('alter', '0'))
                    if old:
                        for alteration in list(pitch.findall('alter')):
                            pitch.remove(alteration)
                        changes.append({'part': part.get('id'), 'measure': index, 'note': note.get('id'),
                                        'kind': 'printed-natural-cancellation', 'fromAlter': str(old),
                                        'toAlter': '0', 'evidence': active[key]})
    return changes


def _give_every_staff_a_clef(score):
    """A staff that is silent at first (a piece opening on single-staff lines before the
    piano enters) gets its first clef only where it starts: put that clef at the beginning."""
    for part in score.findall("part"):
        opening = part.find("measure")
        first = opening.find("attributes") if opening is not None else None
        if first is None:
            continue
        # A decoder can split opening attributes into multiple elements without
        # advancing musical time. A clef already declared before the first note
        # does not need another copy in the first attributes element. Leave all
        # source clefs in place, including later courtesy clefs and changes.
        have = set()
        for item in opening:
            if item.tag in ("note", "backup", "forward"):
                break
            if item.tag == "attributes":
                have.update(clef.get("number", "1") for clef in item.findall("clef"))
        for clef in part.iter("clef"):
            number = clef.get("number", "1")
            if number not in have:
                have.add(number)
                copy = ET.fromstring(ET.tostring(clef))
                last = first.findall("clef")
                first.insert(list(first).index(last[-1]) + 1 if last else len(first), copy)


def scan(paths, progress=lambda done, total: None, number_reader=None, printed_tuplets=False):
    """Recognise each page image; pages without music are skipped. Returns MusicXML text.
    The staff boxes of every page ride along as the miscellaneous field "staff-layout"."""
    global _page, _page_sources, _number_reader, _source_rhythm_enabled
    _page_sources = []
    _number_reader = number_reader
    _source_rhythm_enabled = printed_tuplets
    scores, layout = [], [[] for _ in paths]
    for _page, path in enumerate(paths):
        progress(_page, len(paths))
        try:
            xml, boxes = _read_page(path)
        except NonMusicPage as error:
            print(f"page {_page + 1} skipped: {error}", file=sys.stderr)
            continue
        except BaseException:
            _number_reader = None
            raise
        layout[_page] = boxes
        scores.append(xml)
    progress(len(paths), len(paths))
    _number_reader = None
    merged = _merge_pages(scores)
    numeric_audit = _repair_meters(merged, _page_sources)
    numeric_audit['layoutChanges'] = [{'page': source['page'], **change} for source in _page_sources for change in source.get('layoutChanges', [])]
    numeric_audit['sourceRhythmChanges'] = [{'page': source['page'], **change} for source in _page_sources for change in source.get('sourceRhythmChanges', [])]
    numeric_audit['sourceRhythmDiagnostics'] = [{'page': source['page'], **change} for source in _page_sources for change in source.get('sourceRhythmDiagnostics', [])]
    numeric_audit['coordinateChanges'] = [{'page': source['page'], **change} for source in _page_sources for change in source.get('coordinateChanges', [])]
    numeric_audit['graceSlurChanges'] = [{'page': source['page'], **change} for source in _page_sources for change in source['graceSlurChanges']]
    numeric_audit['ordinaryCurveChanges'] = [{'page': source['page'], **change} for source in _page_sources for change in source['ordinaryCurveChanges']]
    numeric_audit['sourceBeamChanges'] = [{'page': source['page'], **change} for source in _page_sources for change in source['sourceBeamChanges']]
    numeric_audit['staffCoverageChanges'] = [{'page': source['page'], **change} for source in _page_sources for change in source.get('staffCoverageChanges', [])]
    numeric_audit['repeatLocationChanges'] = _repair_forward_repeat_locations(merged)
    numeric_audit['printedRepeatChanges'] = _repair_printed_forward_repeats(merged, _page_sources)
    numeric_audit['naturalChanges'] = _repair_natural_cancellations(merged, _page_sources)
    numeric_audit['accidentalCandidates'] = [{'page': source['page'], **mark} for source in _page_sources for mark in source.get('accidentals', [])]
    candidates = tuplet_candidates(merged, _page_sources)
    numeric_audit['tupletCandidates'] = candidates
    numeric_audit['tupletsApplied'] = [apply_tuplet(merged, candidate) for candidate in candidates] if printed_tuplets else []
    numeric_audit['restChanges'] = [change for source in _page_sources for change in source['restChanges']]
    _give_every_staff_a_clef(merged)
    _order_children(merged)
    identification = merged.find("identification")
    if identification is None:
        identification = ET.Element("identification")
        work = merged.find('work')
        merged.insert(list(merged).index(work)+1 if work is not None else 0, identification)
    miscellaneous = identification.find('miscellaneous')
    if miscellaneous is None:
        miscellaneous = ET.SubElement(identification, 'miscellaneous')
    field = ET.SubElement(miscellaneous, "miscellaneous-field")
    field.set("name", "staff-layout")
    field.text = json.dumps(layout)
    field = ET.SubElement(miscellaneous, 'miscellaneous-field', name='numeric-sources')
    field.text = json.dumps([rest for source in _page_sources for rest in source['rests']])
    field = ET.SubElement(miscellaneous, 'miscellaneous-field', name='conversion-audit')
    field.text = json.dumps(numeric_audit)
    return ET.tostring(merged, encoding="unicode", xml_declaration=True)


def scan_with_tuplets(paths, progress=lambda done, total: None):
    """Research policy shared by native and browser tests; opt-in, not a release claim."""
    return scan(paths, progress, printed_tuplets=True)
