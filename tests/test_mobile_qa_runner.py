import importlib.util
import json
import os
import struct
import tempfile
import unittest
import zlib
from pathlib import Path

RUNNER_PATH = Path(__file__).resolve().parent.parent / "skills" / "lean-qa" / "scripts" / "mobile_qa_runner.py"
SPEC = importlib.util.spec_from_file_location("mobile_qa_runner", RUNNER_PATH)
mobile = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mobile)


def _png_chunk(chunk_type, data):
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def _paeth(a, b, c):
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def make_png(width, height, pixels_rgb, filter_type=0, rgba=False):
    bpp = 4 if rgba else 3
    row_len = width * bpp
    raw = bytearray()
    prev = bytearray(row_len)
    for y in range(height):
        curr = bytearray(row_len)
        for x in range(width):
            r, g, b = pixels_rgb(x, y)
            px = x * bpp
            curr[px] = r
            curr[px + 1] = g
            curr[px + 2] = b
            if rgba:
                curr[px + 3] = 255
        raw.append(filter_type)
        for i in range(row_len):
            a = curr[i - bpp] if i >= bpp else 0
            b = prev[i]
            c = prev[i - bpp] if i >= bpp else 0
            if filter_type == 0:
                filt = curr[i]
            elif filter_type == 1:
                filt = (curr[i] - a) & 0xFF
            elif filter_type == 2:
                filt = (curr[i] - b) & 0xFF
            elif filter_type == 3:
                filt = (curr[i] - ((a + b) >> 1)) & 0xFF
            elif filter_type == 4:
                filt = (curr[i] - _paeth(a, b, c)) & 0xFF
            else:
                raise ValueError(f"Unsupported filter type {filter_type}")
            raw.append(filt)
        prev = curr

    color_type = 6 if rgba else 2
    ihdr = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    idat = zlib.compress(bytes(raw))
    return b"\x89PNG\r\n\x1a\n" + _png_chunk(b"IHDR", ihdr) + _png_chunk(b"IDAT", idat) + _png_chunk(b"IEND", b"")


class MobileQaRunnerTests(unittest.TestCase):
    def test_black_frame_filters_0_through_4(self):
        for ftype in range(5):
            black_png = make_png(12, 12, lambda x, y: (0, 0, 0), filter_type=ftype, rgba=(ftype % 2 == 0))
            self.assertTrue(mobile.is_png_black_frame(black_png, sample_stride=1), f"filter {ftype} black failed")

            non_black_png = make_png(
                12,
                12,
                lambda x, y: (10, 200, 120) if (x == 9 and y == 7) else (0, 0, 0),
                filter_type=ftype,
                rgba=(ftype % 2 == 1),
            )
            self.assertFalse(
                mobile.is_png_black_frame(non_black_png, sample_stride=1),
                f"filter {ftype} non-black failed",
            )

    def test_black_frame_large_stride_sampling(self):
        png = make_png(300, 300, lambda x, y: (0, 0, 0) if y < 100 else (255, 255, 255), filter_type=0)
        self.assertFalse(mobile.is_png_black_frame(png))

    def test_escape_adb_input_text_ascii_and_guards(self):
        quoted = mobile.escape_adb_input_text("hello world&1;$(id)")
        self.assertTrue(quoted.startswith("'") and quoted.endswith("'"))
        self.assertIn("%s", quoted)
        for bad in ("line1\nline2", "line1\rline2", "100%", "cafe\u00e9"):
            with self.assertRaises(ValueError, msg=f"should reject {bad!r}"):
                mobile.escape_adb_input_text(bad)

    def test_png_extra_color_types_and_interlaced_or_truncated(self):
        # Grayscale (color_type=0) black and non-black
        g_ihdr = struct.pack(">IIBBBBB", 2, 2, 8, 0, 0, 0, 0)
        g_black = b"\x89PNG\r\n\x1a\n" + _png_chunk(b"IHDR", g_ihdr) + _png_chunk(b"IDAT", zlib.compress(b"\x00\x00\x00\x00\x00\x00")) + _png_chunk(b"IEND", b"")
        g_white = b"\x89PNG\r\n\x1a\n" + _png_chunk(b"IHDR", g_ihdr) + _png_chunk(b"IDAT", zlib.compress(b"\x00\x00\x01\x00\x00\x00")) + _png_chunk(b"IEND", b"")
        self.assertTrue(mobile.is_png_black_frame(g_black))
        self.assertFalse(mobile.is_png_black_frame(g_white))

        # Grayscale + Alpha (color_type=4)
        ga_ihdr = struct.pack(">IIBBBBB", 2, 1, 8, 4, 0, 0, 0)
        ga_black = b"\x89PNG\r\n\x1a\n" + _png_chunk(b"IHDR", ga_ihdr) + _png_chunk(b"IDAT", zlib.compress(b"\x00\x00\xff\x00\xff")) + _png_chunk(b"IEND", b"")
        ga_nonblack = b"\x89PNG\r\n\x1a\n" + _png_chunk(b"IHDR", ga_ihdr) + _png_chunk(b"IDAT", zlib.compress(b"\x00\x00\xff\x05\xff")) + _png_chunk(b"IEND", b"")
        self.assertTrue(mobile.is_png_black_frame(ga_black))
        self.assertFalse(mobile.is_png_black_frame(ga_nonblack))

        # Palette (color_type=3)
        p_ihdr = struct.pack(">IIBBBBB", 2, 1, 8, 3, 0, 0, 0)
        plte = bytes([0, 0, 0, 255, 0, 0])
        p_black = b"\x89PNG\r\n\x1a\n" + _png_chunk(b"IHDR", p_ihdr) + _png_chunk(b"PLTE", plte) + _png_chunk(b"IDAT", zlib.compress(b"\x00\x00\x00")) + _png_chunk(b"IEND", b"")
        p_red = b"\x89PNG\r\n\x1a\n" + _png_chunk(b"IHDR", p_ihdr) + _png_chunk(b"PLTE", plte) + _png_chunk(b"IDAT", zlib.compress(b"\x00\x00\x01")) + _png_chunk(b"IEND", b"")
        self.assertTrue(mobile.is_png_black_frame(p_black))
        self.assertFalse(mobile.is_png_black_frame(p_red))

        # Interlaced PNG rejected safely (returns False)
        inter_ihdr = struct.pack(">IIBBBBB", 2, 2, 8, 2, 0, 0, 1)
        inter_png = b"\x89PNG\r\n\x1a\n" + _png_chunk(b"IHDR", inter_ihdr) + _png_chunk(b"IDAT", zlib.compress(b"\x00" * 16)) + _png_chunk(b"IEND", b"")
        self.assertFalse(mobile.is_png_black_frame(inter_png))

        # Truncated chunk length returns False
        self.assertFalse(mobile.is_png_black_frame(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x50IHDRabcd"))

    def test_png_oversized_ihdr_rejected_without_allocation(self):
        self.assertEqual(mobile.MAX_PNG_PIXELS, 64_000_000)
        # 20000 x 20000 = 400 MP > 64 MP cap
        oversized_ihdr = struct.pack(">IIBBBBB", 20000, 20000, 8, 2, 0, 0, 0)
        oversized_png = (
            b"\x89PNG\r\n\x1a\n"
            + _png_chunk(b"IHDR", oversized_ihdr)
            + _png_chunk(b"IDAT", zlib.compress(b"\x00" * 16))
            + _png_chunk(b"IEND", b"")
        )
        self.assertFalse(mobile.is_png_black_frame(oversized_png))

    def test_parse_ui_nodes_extracts_text_desc_and_resource_id(self):
        xml = (
            '<hierarchy rotation="0">'
            '<node text="Login" content-desc="" resource-id="btn_login" clickable="true" bounds="[100,200][300,300]" />'
            '<node text="" content-desc="Settings tab" resource-id="" clickable="true" bounds="[0,0][100,100]" />'
            "</hierarchy>"
        )
        nodes = mobile.parse_ui_nodes(xml)
        self.assertEqual(len(nodes), 2)
        self.assertEqual(nodes[0]["cx"], 200)
        self.assertEqual(nodes[0]["cy"], 250)
        self.assertEqual(nodes[0]["resource_id"], "btn_login")
        self.assertEqual(nodes[1]["desc"], "Settings tab")

    def test_mobile_presets_match_expected_logcat_lines(self):
        flutter_preset = mobile.load_mobile_preset("flutter")
        flutter_log = "\n".join(
            [
                "I/flutter: RenderFlex overflowed by 42 pixels on the right.",
                "E/flutter: EXCEPTION CAUGHT BY WIDGETS LIBRARY",
                "E/flutter: DioException statusCode 500",
                "E/AndroidRuntime: FATAL EXCEPTION: main",
            ]
        )
        res = mobile.analyze_logcat_lines(flutter_log, flutter_preset)
        self.assertEqual(len(res["layout_overflows"]), 1)
        self.assertEqual(len(res["framework_errors"]), 1)
        self.assertEqual(len(res["http_errors"]), 1)
        self.assertEqual(len(res["crash_lines"]), 1)

        rn_preset = mobile.load_mobile_preset("react-native")
        rn_log = "\n".join(
            [
                "W/ReactNativeJS: VirtualizedLists should never be nested",
                "E/ReactNativeJS: Unhandled JS Exception: undefined is not an object",
                "E/ReactNativeJS: AxiosError status 404",
            ]
        )
        rn_res = mobile.analyze_logcat_lines(rn_log, rn_preset)
        self.assertEqual(len(rn_res["layout_overflows"]), 1)
        self.assertEqual(len(rn_res["framework_errors"]), 1)
        self.assertEqual(len(rn_res["http_errors"]), 1)

    def test_write_bundle_and_byte_budget(self):
        with tempfile.TemporaryDirectory() as tmp:
            payload = {
                "ok": False,
                "preset": "generic",
                "steps": [{"index": i, "action": "assert_text", "ok": True, "ms": 12} for i in range(120)],
                "failures": [
                    {
                        "index": 119,
                        "action": "assert_text",
                        "error": "x" * 300,
                        "visible_texts": [f"item {i}" for i in range(30)],
                    }
                ],
                "logcat": {
                    "layout_overflows": [f"overflow {i}" for i in range(10)],
                    "framework_errors": [],
                    "http_errors": [f"http {i}" for i in range(15)],
                    "crash_lines": [],
                },
            }
            bundle_path = mobile.write_bundle(tmp, payload)
            self.assertTrue(os.path.exists(bundle_path))
            disk = json.loads(Path(bundle_path).read_text(encoding="utf-8"))
            self.assertEqual(len(disk["steps"]), 120)
            self.assertEqual(disk["bundle_path"], bundle_path)

            fitted = mobile.fit_json_under_limit(payload, 4000)
            self.assertLessEqual(len(fitted.encode("utf-8")), 4000)
            parsed = json.loads(fitted)
            self.assertEqual(parsed["bundle_path"], bundle_path)

            tight = mobile.fit_json_under_limit(payload, 120)
            self.assertLessEqual(len(tight.encode("utf-8")), 120)
            self.assertTrue(json.loads(tight)["truncated"])


if __name__ == "__main__":
    unittest.main()
