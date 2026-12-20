#!/usr/bin/env python3

import argparse
import base64
import hashlib
import json
import os
import re
import shlex
import shutil
import socket
import ssl
import struct
import subprocess
import sys
import time
import urllib.parse
import xml.etree.ElementTree as ET
import zlib
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
PRESETS_PATH = SCRIPT_DIR.parent / "presets" / "mobile-presets.json"
DEFAULT_PRESET = "generic"
UI_DUMP_TMP_PATH = "/data/local/tmp/lean_qa_uidump.xml"
MAX_INSPECT_BYTES = 2000
MAX_REPORT_BYTES = 4000
MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024
MAX_PNG_PIXELS = 64_000_000
BOUNDS_RE = re.compile(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]")
WS_101_RE = re.compile(rb"^HTTP/1\.[01]\s+101\b")


def default_artifact_dir():
    return os.path.join(".", "qa-artifacts", time.strftime("%Y%m%d-%H%M%SZ", time.gmtime()) + "-mobile")


def truncate_text(value, max_len=80):
    clean = " ".join(str(value or "").split())
    if len(clean) <= max_len:
        return clean
    if max_len <= 3:
        return clean[: max(0, max_len)]
    return clean[: max_len - 3] + "..."


def load_mobile_preset(preset_name):
    if not PRESETS_PATH.exists():
        raise RuntimeError(f"Mobile preset file missing: {PRESETS_PATH}")
    with open(PRESETS_PATH, "r", encoding="utf-8") as f:
        presets = json.load(f)
    name = preset_name or DEFAULT_PRESET
    if name not in presets:
        valid = ", ".join(sorted(presets.keys()))
        raise RuntimeError(f'Unknown mobile preset "{name}". Valid presets: {valid}')
    entry = presets[name]
    return {
        "name": name,
        "layout_overflow_patterns": [re.compile(p, re.IGNORECASE) for p in entry.get("layout_overflow_patterns", [])],
        "framework_error_patterns": [re.compile(p, re.IGNORECASE) for p in entry.get("framework_error_patterns", [])],
        "http_error_patterns": [re.compile(p, re.IGNORECASE) for p in entry.get("http_error_patterns", [])],
        "crash_patterns": [re.compile(p, re.IGNORECASE) for p in entry.get("crash_patterns", [])],
    }


def write_bundle(artifact_dir, payload):
    os.makedirs(artifact_dir, exist_ok=True)
    bundle_path = os.path.abspath(os.path.join(artifact_dir, "bundle.json"))
    payload["bundle_path"] = bundle_path
    with open(bundle_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2, ensure_ascii=False)
        f.write("\n")
    return bundle_path


def _encode_compact(obj):
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def fit_json_under_limit(payload, max_bytes):
    data = json.loads(json.dumps(payload))
    encoded = _encode_compact(data)
    if len(encoded) <= max_bytes:
        return encoded.decode("utf-8")

    if "nodes" in data and isinstance(data["nodes"], list):
        while len(encoded) > max_bytes and data["nodes"]:
            data["nodes"].pop()
            data["truncated"] = True
            encoded = _encode_compact(data)
        if len(encoded) <= max_bytes:
            return encoded.decode("utf-8")
        return _encode_compact({"ok": bool(data.get("ok")), "truncated": True}).decode("utf-8")

    if isinstance(data.get("steps"), list):
        data["steps"] = [
            {"i": s.get("index", s.get("i")), "a": s.get("action", s.get("a")), "ok": s.get("ok")}
            for s in data["steps"]
        ]
        encoded = _encode_compact(data)
        while len(encoded) > max_bytes and data["steps"]:
            data["steps"].pop()
            data["steps_truncated"] = True
            encoded = _encode_compact(data)

    if isinstance(data.get("failures"), list) and len(encoded) > max_bytes:
        for fail in data["failures"]:
            if isinstance(fail.get("visible_texts"), list):
                fail["visible_texts"] = [truncate_text(t, 40) for t in fail["visible_texts"][:6]]
            if fail.get("error"):
                fail["error"] = truncate_text(fail["error"], 120)
            if fail.get("screenshot"):
                fail["screenshot"] = truncate_text(fail["screenshot"], 80)
        encoded = _encode_compact(data)
        while len(encoded) > max_bytes and data["failures"]:
            data["failures"].pop()
            data["failures_truncated"] = True
            encoded = _encode_compact(data)

    if isinstance(data.get("warnings"), list) and len(encoded) > max_bytes:
        while len(encoded) > max_bytes and data["warnings"]:
            data["warnings"].pop()
            data["warnings_truncated"] = True
            encoded = _encode_compact(data)

    if isinstance(data.get("logcat"), dict) and len(encoded) > max_bytes:
        for key in ("http_errors", "layout_overflows", "framework_errors", "crash_lines"):
            if isinstance(data["logcat"].get(key), list):
                data["logcat"][key] = [truncate_text(line, 80) for line in data["logcat"][key]]
                encoded = _encode_compact(data)
                while len(encoded) > max_bytes and data["logcat"][key]:
                    data["logcat"][key].pop()
                    data["logcat_truncated"] = True
                    encoded = _encode_compact(data)

    if len(encoded) > max_bytes:
        data.pop("name", None)
        encoded = _encode_compact(data)

    if len(encoded) <= max_bytes:
        return encoded.decode("utf-8")

    fallback = _encode_compact(
        {"ok": bool(data.get("ok")), "bundle_path": data.get("bundle_path"), "truncated": True}
    )
    if len(fallback) <= max_bytes:
        return fallback.decode("utf-8")
    return _encode_compact({"ok": bool(data.get("ok")), "truncated": True}).decode("utf-8")


def run_adb(serial, args, timeout=20, binary=False):
    cmd = ["adb"]
    if serial:
        cmd.extend(["-s", serial])
    cmd.extend(args)
    proc = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout,
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"adb {' '.join(args)} failed (rc={proc.returncode}): {err}")
    if binary:
        return proc.stdout
    return proc.stdout.decode("utf-8", errors="replace")


def resolve_device_serial(requested_serial):
    if requested_serial:
        return requested_serial
    out = run_adb(None, ["devices"], timeout=10)
    online = []
    for line in out.splitlines():
        line = line.strip()
        if not line or line.startswith("List of devices"):
            continue
        parts = line.split()
        if len(parts) >= 2 and parts[1] == "device":
            online.append(parts[0])
    if len(online) == 1:
        return online[0]
    if len(online) == 0:
        raise RuntimeError("No online Android device found via adb devices")
    raise RuntimeError(f"Multiple Android devices online ({', '.join(online)}); pass --device <serial>")


def dump_ui_xml(serial):
    raw = ""
    try:
        raw = run_adb(serial, ["exec-out", "uiautomator", "dump", "/dev/tty"], timeout=15)
    except Exception:
        raw = ""
    start = raw.find("<hierarchy")
    end = raw.rfind("</hierarchy>")
    if start != -1 and end != -1:
        return raw[start : end + len("</hierarchy>")]

    quoted_tmp = shlex.quote(UI_DUMP_TMP_PATH)
    try:
        run_adb(serial, ["shell", "uiautomator", "dump", quoted_tmp], timeout=15)
        xml_text = run_adb(serial, ["exec-out", "cat", UI_DUMP_TMP_PATH], timeout=10)
    finally:
        try:
            run_adb(serial, ["shell", "rm", "-f", quoted_tmp], timeout=8)
        except Exception:
            pass

    start = xml_text.find("<hierarchy")
    end = xml_text.rfind("</hierarchy>")
    if start == -1 or end == -1:
        raise RuntimeError("Failed to capture valid UI hierarchy XML")
    return xml_text[start : end + len("</hierarchy>")]


def parse_ui_nodes(xml_text):
    root = ET.fromstring(xml_text)
    nodes = []
    for elem in root.iter("node"):
        attrib = elem.attrib
        text = (attrib.get("text") or "").strip()
        desc = (attrib.get("content-desc") or "").strip()
        res_id = (attrib.get("resource-id") or "").strip()
        bounds = attrib.get("bounds") or ""
        m = BOUNDS_RE.search(bounds)
        if not m:
            continue
        x1, y1, x2, y2 = map(int, m.groups())
        cx = (x1 + x2) // 2
        cy = (y1 + y2) // 2
        if text or desc or res_id:
            nodes.append(
                {
                    "text": text,
                    "desc": desc,
                    "cx": cx,
                    "cy": cy,
                    "clickable": attrib.get("clickable") == "true",
                    "resource_id": res_id,
                }
            )
    return nodes


def collect_visible_texts(nodes, limit=35):
    seen = set()
    labels = []
    for n in nodes:
        label = n["text"] or n["desc"]
        clean = truncate_text(label, 64)
        if clean and clean not in seen:
            seen.add(clean)
            labels.append(clean)
            if len(labels) >= limit:
                break
    return labels


def match_node(nodes, target, field="text", exact=False):
    needle = str(target)
    for n in nodes:
        val = n.get(field) or ""
        if not val:
            continue
        if exact and val == needle:
            return n
        if not exact and needle.lower() in val.lower():
            return n
    return None


def match_any_text_or_desc(nodes, target, exact=False):
    hit = match_node(nodes, target, field="text", exact=exact)
    if hit:
        return hit
    return match_node(nodes, target, field="desc", exact=exact)


def get_screen_size(serial, cache):
    if "size" in cache:
        return cache["size"]
    try:
        out = run_adb(serial, ["shell", "wm", "size"], timeout=8)
        m = re.search(r"(\d+)x(\d+)", out)
        if m:
            cache["size"] = (int(m.group(1)), int(m.group(2)))
            return cache["size"]
    except Exception:
        pass
    cache["size"] = (1080, 2400)
    return cache["size"]


def escape_adb_input_text(text):
    value = str(text)
    for ch in value:
        code = ord(ch)
        if ch in ("\n", "\r") or code < 32 or code == 127:
            raise ValueError(
                'ADB "input text" does not allow control characters or newlines. Use keyevent steps instead.'
            )
        if code > 127:
            raise ValueError(
                f'ADB "input text" does not support non-ASCII characters ({ch!r}). Use ASCII input or a custom IME such as ADBKeyBoard.'
            )
    if "%" in value:
        raise ValueError(
            'ADB "input text" reserves "%" as an escape prefix (e.g. %s = space) and has no portable literal "%" escape across Android versions.'
        )
    # Replace space with %s for Android input text, then quote the entire token for /system/bin/sh -c.
    adb_encoded = value.replace(" ", "%s")
    return shlex.quote(adb_encoded)


def hide_keyboard_if_shown(serial):
    try:
        out = run_adb(serial, ["shell", "dumpsys", "input_method"], timeout=8)
        if "mInputShown=true" in out:
            run_adb(serial, ["shell", "input", "keyevent", "4"], timeout=8)
            time.sleep(0.25)
    except Exception:
        pass


def _paeth_predictor(a, b, c):
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def is_png_black_frame(png_bytes, sample_stride=None):
    if not png_bytes or not png_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
        return False

    pos = 8
    total_len = len(png_bytes)
    width = height = bit_depth = color_type = interlace = None
    plte = None
    idat_chunks = []

    while pos + 8 <= total_len:
        length = struct.unpack(">I", png_bytes[pos : pos + 4])[0]
        ctype = png_bytes[pos + 4 : pos + 8]
        data_start = pos + 8
        data_end = data_start + length
        next_pos = data_end + 4
        if next_pos > total_len:
            return False
        cdata = png_bytes[data_start:data_end]
        pos = next_pos

        if ctype == b"IHDR":
            if length < 13:
                return False
            width, height, bit_depth, color_type, _comp, _filt, interlace = struct.unpack(">IIBBBBB", cdata[:13])
        elif ctype == b"PLTE":
            plte = cdata
        elif ctype == b"IDAT":
            idat_chunks.append(cdata)
        elif ctype == b"IEND":
            break

    if not width or not height or interlace != 0:
        return False
    if width * height > MAX_PNG_PIXELS:
        return False
    if bit_depth not in (8, 16):
        return False
    channels_by_type = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}
    if color_type not in channels_by_type:
        return False
    if color_type == 3 and (bit_depth != 8 or not plte or len(plte) % 3 != 0):
        return False

    bytes_per_channel = bit_depth // 8
    channels = channels_by_type[color_type]
    bpp = channels * bytes_per_channel
    row_len = width * bpp
    expected_len = height * (1 + row_len)
    max_decompress = expected_len + 1024

    try:
        decomp = zlib.decompressobj()
        raw = decomp.decompress(b"".join(idat_chunks), max_decompress)
        if decomp.unconsumed_tail:
            return False
    except Exception:
        return False

    if len(raw) < expected_len:
        return False

    if sample_stride is None:
        if max(width, height) <= 256:
            row_step = 1
            col_step = 1
        else:
            row_step = max(1, height // 64)
            col_step = max(1, width // 64)
    else:
        step = max(1, int(sample_stride))
        row_step = step
        col_step = step

    prev_row = bytearray(row_len)
    palette_len = len(plte) // 3 if plte else 0

    for y in range(height):
        offset = y * (1 + row_len)
        ftype = raw[offset]
        scan = raw[offset + 1 : offset + 1 + row_len]
        curr = bytearray(row_len)

        if ftype == 0:
            curr[:] = scan
        elif ftype == 1:
            for i in range(row_len):
                left = curr[i - bpp] if i >= bpp else 0
                curr[i] = (scan[i] + left) & 0xFF
        elif ftype == 2:
            for i in range(row_len):
                curr[i] = (scan[i] + prev_row[i]) & 0xFF
        elif ftype == 3:
            for i in range(row_len):
                left = curr[i - bpp] if i >= bpp else 0
                curr[i] = (scan[i] + ((left + prev_row[i]) >> 1)) & 0xFF
        elif ftype == 4:
            for i in range(row_len):
                a = curr[i - bpp] if i >= bpp else 0
                b = prev_row[i]
                c = prev_row[i - bpp] if i >= bpp else 0
                curr[i] = (scan[i] + _paeth_predictor(a, b, c)) & 0xFF
        else:
            return False

        if y % row_step == 0:
            for x in range(0, width, col_step):
                px = x * bpp
                if color_type == 3:
                    idx = curr[px]
                    if idx >= palette_len:
                        return False
                    p = idx * 3
                    if plte[p] != 0 or plte[p + 1] != 0 or plte[p + 2] != 0:
                        return False
                elif color_type in (0, 4):
                    if bytes_per_channel == 1:
                        if curr[px] != 0:
                            return False
                    else:
                        if curr[px] != 0 or curr[px + 1] != 0:
                            return False
                else:
                    # RGB (2) or RGBA (6)
                    if bytes_per_channel == 1:
                        if curr[px] != 0 or curr[px + 1] != 0 or curr[px + 2] != 0:
                            return False
                    else:
                        if any(curr[px : px + 6]):
                            return False
        prev_row = curr

    return True


def _ws_send_frame(sock, opcode, payload_bytes):
    if len(payload_bytes) > MAX_WS_PAYLOAD_BYTES:
        raise RuntimeError("WebSocket frame exceeds maximum allowed size")
    mask_key = os.urandom(4)
    header = bytearray([0x80 | (opcode & 0x0F)])
    length = len(payload_bytes)
    if length < 126:
        header.append(0x80 | length)
    elif length < 65536:
        header.append(0x80 | 126)
        header.extend(struct.pack(">H", length))
    else:
        header.append(0x80 | 127)
        header.extend(struct.pack(">Q", length))
    header.extend(mask_key)
    masked = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload_bytes))
    sock.sendall(bytes(header) + masked)


def _ws_send_text(sock, message):
    _ws_send_frame(sock, 0x1, message.encode("utf-8"))


def _ws_recv_exact(sock, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise EOFError("WebSocket closed unexpectedly")
        buf.extend(chunk)
    return bytes(buf)


def _ws_recv_text(sock):
    chunks = []
    total_size = 0
    while True:
        b1, b2 = _ws_recv_exact(sock, 2)
        fin = (b1 & 0x80) != 0
        opcode = b1 & 0x0F
        masked = (b2 & 0x80) != 0
        length = b2 & 0x7F
        if length == 126:
            length = struct.unpack(">H", _ws_recv_exact(sock, 2))[0]
        elif length == 127:
            length = struct.unpack(">Q", _ws_recv_exact(sock, 8))[0]
        if length > MAX_WS_PAYLOAD_BYTES or total_size + length > MAX_WS_PAYLOAD_BYTES:
            raise RuntimeError(f"WebSocket payload exceeded {MAX_WS_PAYLOAD_BYTES} bytes cap")
        mask_key = _ws_recv_exact(sock, 4) if masked else None
        data = _ws_recv_exact(sock, length)
        if mask_key:
            data = bytes(b ^ mask_key[i % 4] for i, b in enumerate(data))
        if opcode == 0x8:
            raise EOFError("WebSocket closed by server")
        if opcode == 0x9:
            # Echo ping payload per RFC 6455
            _ws_send_frame(sock, 0xA, data)
            continue
        if opcode == 0xA:
            continue
        chunks.append(data)
        total_size += len(data)
        if fin and opcode in (0x1, 0x0):
            return b"".join(chunks).decode("utf-8", errors="replace")


def _select_candidate_isolates(isolates):
    preferred = []
    others = []
    for iso in isolates:
        name = str(iso.get("name", "")).lower()
        if "main" in name or "flutter" in name or "ui" in name:
            preferred.append(iso)
        else:
            others.append(iso)
    return preferred + others


def vm_service_screenshot(vm_url):
    parsed = urllib.parse.urlparse(vm_url)
    scheme = parsed.scheme.lower()
    if scheme not in ("ws", "wss", "http", "https"):
        raise RuntimeError(f"Unsupported VM Service URL scheme: {parsed.scheme}")
    host = parsed.hostname or "127.0.0.1"
    use_tls = scheme in ("wss", "https")
    port = parsed.port or (443 if use_tls else 80)
    ws_path = parsed.path or "/ws"
    if parsed.query:
        ws_path = f"{ws_path}?{parsed.query}"

    key = base64.b64encode(os.urandom(16)).decode("ascii")
    req = (
        f"GET {ws_path} HTTP/1.1\r\n"
        f"Host: {host}:{port}\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n"
    )

    raw_sock = socket.create_connection((host, port), timeout=8)
    sock = ssl.create_default_context().wrap_socket(raw_sock, server_hostname=host) if use_tls else raw_sock
    with sock:
        sock.sendall(req.encode("ascii"))
        resp = b""
        while b"\r\n\r\n" not in resp:
            chunk = sock.recv(4096)
            if not chunk:
                raise RuntimeError("VM Service handshake failed")
            resp += chunk
            if len(resp) > 65536:
                raise RuntimeError("VM Service handshake header too large")
        status_line = resp.split(b"\r\n", 1)[0]
        if not WS_101_RE.match(status_line):
            raise RuntimeError("VM Service did not upgrade with HTTP 101")

        expected_accept = base64.b64encode(
            hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()
        ).decode("ascii")
        if expected_accept.encode("ascii") not in resp:
            raise RuntimeError("Invalid VM Service WebSocket accept header")

        _ws_send_text(sock, json.dumps({"jsonrpc": "2.0", "id": "1", "method": "getVM", "params": {}}))
        vm_resp = json.loads(_ws_recv_text(sock))
        isolates = vm_resp.get("result", {}).get("isolates", [])
        if not isolates:
            raise RuntimeError("No active Dart isolate returned by getVM")

        last_err = None
        for idx, iso in enumerate(_select_candidate_isolates(isolates)):
            req_id = f"shot-{idx}"
            _ws_send_text(
                sock,
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "method": "ext.flutter.inspector.screenshot",
                        "params": {"isolateId": iso["id"]},
                    }
                ),
            )
            while True:
                msg = json.loads(_ws_recv_text(sock))
                if msg.get("id") == req_id:
                    b64 = msg.get("result", {}).get("result")
                    if b64:
                        return base64.b64decode(b64)
                    last_err = msg.get("error", {}).get("message") or "empty screenshot payload"
                    break
        raise RuntimeError(f"ext.flutter.inspector.screenshot failed across isolates: {last_err}")


def save_screenshot(serial, artifact_dir, name, vm_service_url=None):
    os.makedirs(artifact_dir, exist_ok=True)
    slug = re.sub(r"[^a-z0-9._-]+", "_", str(name or "shot").lower()).strip("_")[:48] or "shot"
    stamp = time.strftime("%Y%m%d-%H%M%S")
    png_path = os.path.join(artifact_dir, f"{stamp}_{slug}.png")
    webp_path = os.path.join(artifact_dir, f"{stamp}_{slug}.webp")

    png_bytes = run_adb(serial, ["exec-out", "screencap", "-p"], timeout=15, binary=True)
    used_vm_fallback = False
    if vm_service_url and is_png_black_frame(png_bytes):
        try:
            png_bytes = vm_service_screenshot(vm_service_url)
            used_vm_fallback = True
        except Exception:
            pass

    with open(png_path, "wb") as f:
        f.write(png_bytes)

    cwebp = shutil.which("cwebp")
    if cwebp:
        conv = subprocess.run(
            [cwebp, "-q", "85", png_path, "-o", webp_path],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        if conv.returncode == 0 and os.path.exists(webp_path):
            try:
                os.remove(png_path)
            except OSError:
                pass
            return webp_path, used_vm_fallback

    return png_path, used_vm_fallback


def analyze_logcat_lines(raw_text, preset):
    layout_overflows = []
    lo_seen = set()
    framework_errors = []
    fe_seen = set()
    http_errors = []
    http_seen = set()
    crash_lines = []
    cr_seen = set()

    for line in str(raw_text or "").splitlines():
        clean = truncate_text(line, 140)
        if not clean:
            continue
        if any(rx.search(line) for rx in preset["crash_patterns"]):
            if clean not in cr_seen:
                cr_seen.add(clean)
                crash_lines.append(clean)
        elif any(rx.search(line) for rx in preset["layout_overflow_patterns"]):
            if clean not in lo_seen:
                lo_seen.add(clean)
                layout_overflows.append(clean)
        elif any(rx.search(line) for rx in preset["framework_error_patterns"]):
            if clean not in fe_seen:
                fe_seen.add(clean)
                framework_errors.append(clean)
        elif any(rx.search(line) for rx in preset["http_error_patterns"]):
            if clean not in http_seen:
                http_seen.add(clean)
                http_errors.append(clean)

    return {
        "layout_overflows": layout_overflows[:10],
        "framework_errors": framework_errors[:10],
        "http_errors": http_errors[:15],
        "crash_lines": crash_lines[:10],
    }


def collect_logcat_sidecar(serial, preset):
    raw = run_adb(serial, ["logcat", "-d", "-v", "brief"], timeout=15)
    return analyze_logcat_lines(raw, preset)


def run_inspect(serial):
    xml_text = dump_ui_xml(serial)
    nodes = parse_ui_nodes(xml_text)
    compact_nodes = []
    for n in nodes:
        item = {"cx": n["cx"], "cy": n["cy"]}
        if n["text"]:
            item["text"] = truncate_text(n["text"], 48)
        if n["desc"]:
            item["desc"] = truncate_text(n["desc"], 48)
        if n["resource_id"]:
            item["resource_id"] = truncate_text(n["resource_id"], 48)
        compact_nodes.append(item)
        if len(compact_nodes) >= 40:
            break

    payload = {
        "ok": True,
        "device": serial,
        "node_count": len(nodes),
        "nodes": compact_nodes,
    }
    sys.stdout.write(fit_json_under_limit(payload, MAX_INSPECT_BYTES) + "\n")


def wait_for_text(serial, text, timeout_sec=10, exact=False, want_present=True):
    deadline = time.time() + float(timeout_sec)
    while True:
        xml_text = dump_ui_xml(serial)
        nodes = parse_ui_nodes(xml_text)
        found = match_any_text_or_desc(nodes, text, exact=exact) is not None
        if found == want_present:
            return nodes
        if time.time() >= deadline:
            state = "appear" if want_present else "disappear"
            raise RuntimeError(f'Timed out after {timeout_sec}s waiting for "{text}" to {state}')
        time.sleep(0.5)


def execute_step(serial, package, deep_link_scheme, step, cache, artifact_dir, vm_service_url):
    action = step.get("action")
    if not action:
        raise RuntimeError("Step missing 'action'")

    if action == "deep_link":
        if not package:
            raise RuntimeError("Step 'deep_link' requires --package, scenario.package, or QA_APP_PACKAGE")
        if not deep_link_scheme:
            raise RuntimeError(
                "Step 'deep_link' requires --deep-link-scheme, scenario.deepLinkScheme, or QA_DEEP_LINK_SCHEME"
            )
        route = str(step.get("route", "")).lstrip("/")
        prefix = str(deep_link_scheme).rstrip("/")
        uri = f"{prefix}/{route}" if route else prefix
        run_adb(
            serial,
            ["shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", shlex.quote(uri), shlex.quote(package)],
            timeout=15,
        )
        time.sleep(0.8)
        return {}

    if action == "wait_text":
        wait_for_text(
            serial,
            step["text"],
            timeout_sec=step.get("timeoutSec", 10),
            exact=bool(step.get("exact", False)),
            want_present=True,
        )
        return {}

    if action == "wait_absent":
        wait_for_text(
            serial,
            step["text"],
            timeout_sec=step.get("timeoutSec", 10),
            exact=bool(step.get("exact", False)),
            want_present=False,
        )
        return {}

    if action == "tap_text":
        nodes = parse_ui_nodes(dump_ui_xml(serial))
        exact = bool(step.get("exact", False))
        hit = match_node(nodes, step["text"], field="text", exact=exact) or match_node(
            nodes, step["text"], field="desc", exact=exact
        )
        if not hit:
            raise RuntimeError(f'Text "{step["text"]}" not found on screen')
        run_adb(serial, ["shell", "input", "tap", str(int(hit["cx"])), str(int(hit["cy"]))], timeout=10)
        return {"tapped": [hit["cx"], hit["cy"]]}

    if action == "tap_desc":
        nodes = parse_ui_nodes(dump_ui_xml(serial))
        exact = bool(step.get("exact", False))
        hit = match_node(nodes, step["desc"], field="desc", exact=exact)
        if not hit:
            raise RuntimeError(f'Content-desc "{step["desc"]}" not found on screen')
        run_adb(serial, ["shell", "input", "tap", str(int(hit["cx"])), str(int(hit["cy"]))], timeout=10)
        return {"tapped": [hit["cx"], hit["cy"]]}

    if action == "tap_coords":
        run_adb(serial, ["shell", "input", "tap", str(int(step["x"])), str(int(step["y"]))], timeout=10)
        return {}

    if action == "input_text":
        if step.get("tapText"):
            nodes = parse_ui_nodes(dump_ui_xml(serial))
            hit = match_any_text_or_desc(nodes, step["tapText"], exact=bool(step.get("exact", False)))
            if not hit:
                raise RuntimeError(f'Target field "{step["tapText"]}" not found before input_text')
            run_adb(serial, ["shell", "input", "tap", str(int(hit["cx"])), str(int(hit["cy"]))], timeout=10)
            time.sleep(0.35)
        escaped = escape_adb_input_text(step.get("text", ""))
        run_adb(serial, ["shell", "input", "text", escaped], timeout=12)
        if step.get("hideKeyboard"):
            hide_keyboard_if_shown(serial)
        return {}

    if action == "scroll_down":
        w, h = get_screen_size(serial, cache)
        run_adb(
            serial,
            ["shell", "input", "swipe", str(w // 2), str(int(h * 0.75)), str(w // 2), str(int(h * 0.30)), "350"],
            timeout=10,
        )
        return {}

    if action == "scroll_up":
        w, h = get_screen_size(serial, cache)
        run_adb(
            serial,
            ["shell", "input", "swipe", str(w // 2), str(int(h * 0.30)), str(w // 2), str(int(h * 0.75)), "350"],
            timeout=10,
        )
        return {}

    if action == "scroll_to_text":
        target = step["text"]
        max_swipes = int(step.get("maxSwipes", 6))
        exact = bool(step.get("exact", False))
        w, h = get_screen_size(serial, cache)
        for attempt in range(max_swipes + 1):
            nodes = parse_ui_nodes(dump_ui_xml(serial))
            if match_any_text_or_desc(nodes, target, exact=exact):
                return {"swipes": attempt}
            if attempt < max_swipes:
                run_adb(
                    serial,
                    ["shell", "input", "swipe", str(w // 2), str(int(h * 0.75)), str(w // 2), str(int(h * 0.30)), "350"],
                    timeout=10,
                )
                time.sleep(0.4)
        raise RuntimeError(f'Text "{target}" not found after {max_swipes} swipes')

    if action == "assert_text":
        nodes = parse_ui_nodes(dump_ui_xml(serial))
        if not match_any_text_or_desc(nodes, step["text"], exact=bool(step.get("exact", False))):
            raise RuntimeError(f'Expected text "{step["text"]}" not visible')
        return {}

    if action == "assert_absent":
        nodes = parse_ui_nodes(dump_ui_xml(serial))
        if match_any_text_or_desc(nodes, step["text"], exact=bool(step.get("exact", False))):
            raise RuntimeError(f'Forbidden text "{step["text"]}" is visible')
        return {}

    if action == "assert_notification":
        needle = str(step["contains"])
        want_present = bool(step.get("present", True))
        try:
            out = run_adb(serial, ["shell", "dumpsys", "notification", "--noredact"], timeout=12)
        except Exception:
            out = run_adb(serial, ["shell", "dumpsys", "notification"], timeout=12)
        found = needle.lower() in out.lower()
        if found != want_present:
            raise RuntimeError(
                f'Notification containing "{needle}" expected present={want_present}, got {found}'
            )
        return {}

    if action == "assert_service":
        if not package:
            raise RuntimeError("Step 'assert_service' requires --package, scenario.package, or QA_APP_PACKAGE")
        needle = str(step["contains"])
        out = run_adb(serial, ["shell", "dumpsys", "activity", "services", shlex.quote(package)], timeout=12)
        blocks = out.split("* ServiceRecord{")
        matching = [b for b in blocks if needle.lower() in b.lower()]
        if not matching:
            raise RuntimeError(f'Service matching "{needle}" not active')
        if "foreground" in step:
            want_fg = bool(step["foreground"])
            is_fg = any("isForeground=true" in b for b in matching)
            if is_fg != want_fg:
                raise RuntimeError(
                    f'Service "{needle}" expected foreground={want_fg}, got {is_fg}'
                )
        return {}

    if action == "back":
        run_adb(serial, ["shell", "input", "keyevent", "4"], timeout=8)
        return {}

    if action == "sleep_ms":
        ms = int(step.get("ms", 500))
        time.sleep(max(0, ms) / 1000.0)
        return {}

    if action == "checkpoint":
        shot_path, vm_fb = save_screenshot(
            serial, artifact_dir, step.get("name", "checkpoint"), vm_service_url=vm_service_url
        )
        return {"screenshot": shot_path, **({"vm_service_fallback": True} if vm_fb else {})}

    raise RuntimeError(f'Unsupported step action: "{action}"')


def run_scenario(serial, package, deep_link_scheme, preset_name, scenario_path, artifact_dir, vm_service_url):
    with open(scenario_path, "r", encoding="utf-8") as f:
        scenario = json.load(f)
    steps = scenario.get("steps") or []
    if not steps:
        raise RuntimeError("Scenario JSON contains no steps")

    effective_pkg = package or scenario.get("package") or os.environ.get("QA_APP_PACKAGE", "")
    effective_scheme = deep_link_scheme or scenario.get("deepLinkScheme") or os.environ.get("QA_DEEP_LINK_SCHEME", "")
    effective_preset_name = preset_name or scenario.get("preset") or DEFAULT_PRESET
    preset = load_mobile_preset(effective_preset_name)

    # Clear the device logcat ring buffer before running steps so only errors from this run are captured
    run_adb(serial, ["logcat", "-c"], timeout=10)

    started = time.time()
    cache = {}
    step_results = []
    failures = []
    warnings = []
    passed = 0
    failed = 0

    for idx, step in enumerate(steps):
        t0 = time.time()
        action = step.get("action", "unknown")
        try:
            meta = execute_step(
                serial,
                effective_pkg,
                effective_scheme,
                step,
                cache,
                artifact_dir,
                vm_service_url,
            )
            passed += 1
            entry = {"index": idx, "action": action, "ok": True, "ms": int((time.time() - t0) * 1000)}
            if meta.get("screenshot"):
                entry["screenshot"] = meta["screenshot"]
            if meta.get("vm_service_fallback"):
                entry["vm_service_fallback"] = True
            step_results.append(entry)
        except Exception as exc:
            failed += 1
            shot_path = None
            visible_texts = []
            try:
                shot_path, _ = save_screenshot(
                    serial, artifact_dir, f"fail_step_{idx}_{action}", vm_service_url=vm_service_url
                )
            except Exception:
                pass
            try:
                visible_texts = collect_visible_texts(parse_ui_nodes(dump_ui_xml(serial)), limit=35)
            except Exception:
                pass
            step_results.append({"index": idx, "action": action, "ok": False, "ms": int((time.time() - t0) * 1000)})
            fail_entry = {
                "index": idx,
                "action": action,
                "error": truncate_text(str(exc), 200),
                "visible_texts": visible_texts,
            }
            if shot_path:
                fail_entry["screenshot"] = shot_path
            failures.append(fail_entry)

    logcat = collect_logcat_sidecar(serial, preset)
    ok = (
        failed == 0
        and len(logcat["layout_overflows"]) == 0
        and len(logcat["framework_errors"]) == 0
        and len(logcat["crash_lines"]) == 0
    )

    report = {
        "ok": ok,
        **({"name": scenario["name"]} if scenario.get("name") else {}),
        "device": serial,
        "package": effective_pkg,
        "preset": preset["name"],
        "bundle_path": os.path.abspath(os.path.join(artifact_dir, "bundle.json")),
        "total_steps": len(steps),
        "passed": passed,
        "failed": failed,
        "duration_ms": int((time.time() - started) * 1000),
        "logcat": logcat,
        "steps": step_results,
        "failures": failures,
        **({"warnings": warnings} if warnings else {}),
    }
    write_bundle(artifact_dir, report)
    sys.stdout.write(fit_json_under_limit(report, MAX_REPORT_BYTES) + "\n")
    return 0 if ok else 1


def build_parser():
    parser = argparse.ArgumentParser(
        prog="mobile_qa_runner.py",
        description="ADB and UIAutomator batch runner and inspector for lean-qa (Android).",
    )
    parser.add_argument("--scenario", help="Run full mobile scenario JSON in one CLI call")
    parser.add_argument("--inspect", action="store_true", help="Inspect current screen UI nodes (< 2 KB JSON)")
    parser.add_argument("--device", help="Target Android device serial (auto-detected if single online device)")
    parser.add_argument("--package", default="", help="Target package name (fallback: scenario.package or QA_APP_PACKAGE)")
    parser.add_argument(
        "--deep-link-scheme",
        default="",
        help="URI scheme prefix for deep_link steps (fallback: scenario.deepLinkScheme or QA_DEEP_LINK_SCHEME)",
    )
    parser.add_argument(
        "--preset",
        default="",
        choices=["", "generic", "flutter", "react-native"],
        help="Logcat matcher preset (default: scenario.preset or generic)",
    )
    parser.add_argument(
        "--artifact-dir",
        default="",
        help="Output directory for bundle.json and screenshots (default: ./qa-artifacts/<timestamp>-mobile)",
    )
    parser.add_argument("--vm-service-url", help="Optional Flutter VM Service ws:// URL for FLAG_SECURE fallback")
    return parser


def main():
    parser = build_parser()
    args = parser.parse_args()

    if not args.inspect and not args.scenario:
        parser.print_help()
        sys.exit(1)
    if args.inspect and args.scenario:
        raise RuntimeError("Cannot combine --inspect and --scenario")

    artifact_dir = args.artifact_dir or default_artifact_dir()
    serial = resolve_device_serial(args.device)
    if args.inspect:
        run_inspect(serial)
        sys.exit(0)

    rc = run_scenario(
        serial,
        args.package,
        args.deep_link_scheme,
        args.preset,
        args.scenario,
        artifact_dir,
        args.vm_service_url,
    )
    sys.exit(rc)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": truncate_text(str(exc), 280)}) + "\n")
        sys.exit(1)
